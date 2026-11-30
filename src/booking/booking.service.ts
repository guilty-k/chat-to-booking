import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { DbService } from '../db/db.service';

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
}

/**
 * 고객이 직접 하는 예약 단계(확정·취소)와 만료된 홀드 회수.
 * 잠금 순서는 항상 bookings → slots다(홀드 tool은 새 예약 행만 만들고 slots만 잠근다).
 */
@Injectable()
export class BookingService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(BookingService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly db: DbService) {}

  onModuleInit(): void {
    const every = Number(process.env.HOLD_SWEEP_INTERVAL_MS ?? 5000);
    if (every > 0) {
      this.timer = setInterval(() => {
        this.expireHolds().catch((err) => this.log.warn(`sweep failed: ${err}`));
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
      const rows = await c.query<BookingRow>('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [id]);
      const b = rows.rows[0];
      if (!b) return { notFound: true as const };
      if (b.status === 'confirmed') return { booking: b };
      if (b.status === 'held' && b.hold_expires_at.getTime() > Date.now()) {
        const u = await c.query<BookingRow>(
          `UPDATE bookings SET status = 'confirmed', confirmed_at = now() WHERE id = $1 RETURNING *`,
          [id],
        );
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
    if ('notFound' in outcome) throw new NotFoundException('booking not found');
    if ('rejected' in outcome) {
      throw new ConflictException({ code: 'hold_expired_or_closed', status: outcome.rejected });
    }
    return outcome.booking;
  }

  async cancel(id: string): Promise<BookingRow> {
    return this.db.tx(async (c) => {
      const rows = await c.query<BookingRow>('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [id]);
      const b = rows.rows[0];
      if (!b) throw new NotFoundException('booking not found');
      if (b.status === 'cancelled' || b.status === 'expired') return b;
      await c.query('UPDATE slots SET reserved = reserved - 1 WHERE id = $1', [b.slot_id]);
      const u = await c.query<BookingRow>(
        `UPDATE bookings SET status = 'cancelled' WHERE id = $1 RETURNING *`,
        [id],
      );
      return u.rows[0];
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
    return rows[0].n;
  }
}
