import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { DbService } from '../db/db.service';
import { MetricsService } from '../observability/metrics.service';

export interface BookingRow {
  id: string;
  conversation_id: string;
  service_id: string;
  slot_id: string;
  address: string;
  price: number;
  status: 'held' | 'confirmed' | 'expired' | 'cancelled';
  hold_expires_at: Date;
  confirmed_at: Date | null;
  replaces_booking_id: string | null;
}

/**
 * 고객이 직접 하는 예약 단계(확정·취소)와 만료된 홀드 회수.
 * 잠금 순서는 항상 원래 예약 → 변경 홀드 → slots다(홀드 tool은 새 예약 행만 만들고 slots만 잠근다).
 * 예약 변경(reschedule_booking)도 같은 순서로 잠그므로, 변경과 확정·취소가 엇갈려도 교착되지 않는다.
 */
@Injectable()
export class BookingService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(BookingService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: DbService,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    const every = Number(process.env.HOLD_SWEEP_INTERVAL_MS ?? 5000);
    if (every > 0) {
      this.timer = setInterval(() => {
        this.expireHolds().catch((err) => this.log.warn({ event: 'hold_sweep_failed', error: String(err) }));
      }, every);
      this.timer.unref();
    }
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  async get(id: string): Promise<BookingRow> {
    const rows = await this.db.query<BookingRow>('SELECT * FROM bookings WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundException('booking not found');
    return rows[0];
  }

  /** 확정은 상태 기반으로 멱등이다. 이미 확정된 예약을 다시 확정하면 같은 결과를 돌려준다. */
  async confirm(id: string): Promise<BookingRow> {
    // 거절 사유는 트랜잭션 밖에서 던진다. 안에서 던지면 만료 회수까지 롤백된다.
    const outcome = await this.db.tx(async (c) => {
      // 변경 홀드면 원래 예약을 먼저 잠근다(잠금 순서). replaces_booking_id는 바뀌지 않는 값이라 잠그지 않고 읽어도 된다.
      const pre = await c.query<{ replaces_booking_id: string | null }>(
        'SELECT replaces_booking_id FROM bookings WHERE id = $1',
        [id],
      );
      const rootId = pre.rows[0]?.replaces_booking_id;
      const root = rootId
        ? (await c.query<BookingRow>('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [rootId])).rows[0]
        : undefined;
      const rows = await c.query<BookingRow>('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [id]);
      const b = rows.rows[0];
      if (!b) return { notFound: true as const };
      if (b.status === 'confirmed') return { booking: b };
      if (b.status === 'held' && b.hold_expires_at.getTime() > Date.now()) {
        const u = await c.query<BookingRow>(
          `UPDATE bookings SET status = 'confirmed', confirmed_at = now() WHERE id = $1 RETURNING *`,
          [id],
        );
        // 변경 확정: 원래 예약을 같은 트랜잭션에서 취소한다. 원래 예약이 이미 닫혔으면(고객이 먼저 취소, 홀드 만료) 새 시간만 남는다.
        if (root && (root.status === 'confirmed' || root.status === 'held')) {
          await c.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [root.id]);
          await c.query('UPDATE slots SET reserved = reserved - 1 WHERE id = $1', [root.slot_id]);
        }
        return { booking: u.rows[0] };
      }
      if (b.status === 'held') {
        // 만료됐지만 회수 작업이 아직 못 지나간 홀드. 여기서 회수한다.
        await c.query(`UPDATE bookings SET status = 'expired' WHERE id = $1`, [id]);
        await c.query('UPDATE slots SET reserved = reserved - 1 WHERE id = $1', [b.slot_id]);
        return { rejected: 'expired' as const };
      }
      return { rejected: b.status };
    });
    const result = 'notFound' in outcome ? 'not_found' : 'rejected' in outcome ? `rejected_${outcome.rejected}` : 'confirmed';
    this.metrics.bookingActions.inc({ action: 'confirm', result });
    if ('notFound' in outcome) throw new NotFoundException('booking not found');
    if ('rejected' in outcome) {
      throw new ConflictException({ code: 'hold_expired_or_closed', status: outcome.rejected });
    }
    return outcome.booking;
  }

  async cancel(id: string): Promise<BookingRow> {
    const before = await this.cancelInTx(id).catch((err) => {
      if (err instanceof NotFoundException) this.metrics.bookingActions.inc({ action: 'cancel', result: 'not_found' });
      throw err;
    });
    this.metrics.bookingActions.inc({ action: 'cancel', result: before.wasOpen ? 'cancelled' : `already_${before.row.status}` });
    return before.row;
  }

  private async cancelInTx(id: string): Promise<{ row: BookingRow; wasOpen: boolean }> {
    return this.db.tx(async (c) => {
      const rows = await c.query<BookingRow>('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [id]);
      const b = rows.rows[0];
      if (!b) throw new NotFoundException('booking not found');
      if (b.status === 'cancelled' || b.status === 'expired') return { row: b, wasOpen: false };
      // 원래 예약을 취소하면 진행 중인 변경 홀드도 같이 취소한다. 남겨 두면 나중에 그 홀드를 확정할 때 취소한 예약이 되살아난 것처럼 보인다.
      const pending = await c.query<{ id: string; slot_id: string }>(
        `SELECT id, slot_id FROM bookings WHERE replaces_booking_id = $1 AND status = 'held' FOR UPDATE`,
        [id],
      );
      const slotIds = [b.slot_id, ...pending.rows.map((r) => r.slot_id)].sort();
      for (const slotId of slotIds) await c.query('UPDATE slots SET reserved = reserved - 1 WHERE id = $1', [slotId]);
      await c.query(`UPDATE bookings SET status = 'cancelled' WHERE id = ANY($1)`, [pending.rows.map((r) => r.id)]);
      const u = await c.query<BookingRow>(
        `UPDATE bookings SET status = 'cancelled' WHERE id = $1 RETURNING *`,
        [id],
      );
      return { row: u.rows[0], wasOpen: true };
    });
  }

  /**
   * 만료된 홀드를 회수하고 자리를 돌려놓는다. 여러 인스턴스가 동시에 돌아도
   * SKIP LOCKED로 서로 다른 행을 가져가고, 확정 중인 행(잠긴 행)은 건너뛴다.
   */
  async expireHolds(limit = 100): Promise<number> {
    const rows = await this.db.query<{ n: number }>(
      `WITH e AS (
         SELECT id, slot_id FROM bookings
         WHERE status = 'held' AND hold_expires_at < now()
         ORDER BY hold_expires_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ), u AS (
         UPDATE bookings b SET status = 'expired' FROM e WHERE b.id = e.id RETURNING e.slot_id
       ), s AS (
         UPDATE slots SET reserved = reserved - c.n
         FROM (SELECT slot_id, count(*)::int AS n FROM u GROUP BY slot_id) c
         WHERE slots.id = c.slot_id
         RETURNING c.n
       )
       SELECT COALESCE(sum(n), 0)::int AS n FROM s`,
      [limit],
    );
    const n = rows[0].n;
    if (n > 0) {
      this.metrics.bookingActions.inc({ action: 'expire', result: 'expired' }, n);
      this.log.log({ event: 'holds_expired', count: n });
    }
    return n;
  }
}
