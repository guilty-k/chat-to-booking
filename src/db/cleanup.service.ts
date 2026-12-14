import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { MetricsService } from '../observability/metrics.service';
import { DbService } from './db.service';

/** 여러 인스턴스 중 한 곳만 돌게 하는 advisory lock 번호(임의로 정한 상수). */
const CLEANUP_LOCK = 7_310_057;

/**
 * 쌓이기만 하는 행을 치운다. 예약·메시지·알림은 기록이라 지우지 않는다.
 * - rate_limits: 창이 끝나고 1시간 지난 카운터
 * - outbox: 끝나고(delivered·failed) 보관 기간이 지난 행(알림은 참조만 NULL이 된다)
 * - turn_events: 끝나고 보관 기간이 지난 턴의 이벤트. 종료 이벤트 하나는 남겨, 그 턴을 이어받으면 바로 끝난다.
 * 1,000행씩 나눠 지워 긴 잠금과 큰 트랜잭션을 피한다.
 */
@Injectable()
export class CleanupService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(CleanupService.name);
  private readonly intervalMs = Number(process.env.CLEANUP_INTERVAL_MS ?? 600_000);
  private readonly outboxDays = Number(process.env.OUTBOX_RETENTION_DAYS ?? 30);
  private readonly eventsDays = Number(process.env.TURN_EVENTS_RETENTION_DAYS ?? 7);
  private readonly batch = 1000;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: DbService,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    if (this.intervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.run().catch((err) => this.log.warn(`cleanup failed: ${err}`));
    }, this.intervalMs);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  /** 한 번 정리한다. 다른 인스턴스가 정리 중이면 건너뛰고 null. */
  async run(): Promise<Record<string, number> | null> {
    const client = await this.db.pool.connect();
    try {
      const got = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [CLEANUP_LOCK]);
      if (!got.rows[0].ok) return null;
      try {
        const deleted = {
          rate_limits: await this.drain(
            client,
            `DELETE FROM rate_limits WHERE ctid IN (
               SELECT ctid FROM rate_limits WHERE window_start < now() - interval '1 day' LIMIT $1)`,
            [],
          ),
          outbox: await this.drain(
            client,
            `DELETE FROM outbox WHERE id IN (
               SELECT id FROM outbox WHERE status <> 'pending'
                 AND coalesce(delivered_at, next_attempt_at) < now() - make_interval(days => $2) LIMIT $1)`,
            [this.outboxDays],
          ),
          turn_events: await this.drain(
            client,
            `DELETE FROM turn_events WHERE (turn_id, seq) IN (
               SELECT e.turn_id, e.seq FROM turns t JOIN turn_events e ON e.turn_id = t.id
               WHERE t.finished_at < now() - make_interval(days => $2)
                 AND e.type NOT IN ('turn_completed', 'turn_failed', 'turn_cancelled')
               LIMIT $1)`,
            [this.eventsDays],
          ),
        };
        for (const [table, n] of Object.entries(deleted)) if (n) this.metrics.cleanupDeleted.inc({ table }, n);
        if (Object.values(deleted).some(Boolean)) this.log.log({ event: 'cleanup', deleted });
        return deleted;
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [CLEANUP_LOCK]);
      }
    } finally {
      client.release();
    }
  }

  private async drain(client: import('pg').PoolClient, sql: string, extra: unknown[]): Promise<number> {
    let total = 0;
    for (;;) {
      const r = await client.query(sql, [this.batch, ...extra]);
      total += r.rowCount ?? 0;
      if ((r.rowCount ?? 0) < this.batch) return total;
    }
  }
}
