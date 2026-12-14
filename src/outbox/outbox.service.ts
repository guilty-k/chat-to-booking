import { BeforeApplicationShutdown, Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DbService, Queryable } from '../db/db.service';
import { PgBus } from '../db/pg-bus';
import { MetricsService } from '../observability/metrics.service';
import { EstimateRequest, PARTNER_CLIENT, PartnerClient, PartnerError } from './partner.client';

export const ESTIMATE_REQUEST = 'partner.estimate_request';

/**
 * 끝난 아웃박스 행(u: id, conversation_id, status, payload, result)에서 고객 알림을 만든다.
 * 다시 시도할 행(pending)은 알리지 않는다. 같은 행의 알림은 하나뿐이다(outbox_id 유니크).
 */
const NOTICE_INSERT = `
  INSERT INTO notices (conversation_id, outbox_id, request_id, reference, status, text)
  SELECT u.conversation_id, u.id, u.id, u.result->>'reference', u.status,
         CASE u.status
           WHEN 'delivered' THEN format('현장 견적 요청(%s)이 업체에 접수됐습니다. 접수 번호 %s. 업체가 방문 일정을 연락드립니다.',
                                        coalesce(s.name, u.payload->>'serviceId'), u.result->>'reference')
           ELSE format('현장 견적 요청(%s)을 업체에 전달하지 못했습니다. 다시 요청해 주시면 새로 접수합니다.',
                       coalesce(s.name, u.payload->>'serviceId'))
         END
  FROM u LEFT JOIN services s ON s.id = u.payload->>'serviceId'
  WHERE u.status IN ('delivered', 'failed')
  ON CONFLICT (outbox_id) DO NOTHING`;

interface Claimed {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  attempts: number;
}

/**
 * 외부 API 호출을 DB 트랜잭션 밖으로 빼는 아웃박스.
 *
 * - tool은 enqueue()로 행만 쓴다. tool 실행 기록과 같은 트랜잭션이라, 롤백되면 요청도 없고 커밋되면 반드시 보낸다.
 * - 전달은 짧은 트랜잭션으로 행을 "임대"한 뒤(FOR UPDATE SKIP LOCKED) 트랜잭션 밖에서 호출한다.
 *   외부 호출 동안 DB 잠금·연결을 잡고 있지 않는다.
 * - 호출 중에 프로세스가 죽으면 임대가 끝난 뒤 다른 인스턴스가 같은 멱등성 키로 다시 보낸다.
 *   그래서 "최소 한 번" 보내고, 상대가 키로 중복을 걸러 한 건이 된다.
 * - 새 행이 생기면 NOTIFY로 바로 깨우고, 폴링은 신호를 놓쳤을 때와 재시도 시각을 위한 안전망이다.
 */
@Injectable()
export class OutboxService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly log = new Logger(OutboxService.name);
  readonly instanceId = randomUUID();
  private readonly pollMs = Number(process.env.OUTBOX_POLL_MS ?? 1000);
  private readonly callTimeoutMs = Number(process.env.OUTBOX_CALL_TIMEOUT_MS ?? 10_000);
  /** 임대는 호출 시간 초과보다 길어야 한다. 아니면 멀쩡히 호출 중인 행을 다른 인스턴스가 가져간다. */
  private readonly leaseMs = Number(process.env.OUTBOX_LEASE_MS ?? this.callTimeoutMs + 5_000);
  private readonly maxAttempts = Number(process.env.OUTBOX_MAX_ATTEMPTS ?? 6);
  private readonly retryBaseMs = Number(process.env.OUTBOX_RETRY_BASE_MS ?? 2_000);
  private readonly retryMaxMs = Number(process.env.OUTBOX_RETRY_MAX_MS ?? 300_000);
  private readonly batch = 10;

  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private again = false;
  private stopped = false;
  private readonly inflight = new Set<AbortController>();

  constructor(
    private readonly db: DbService,
    private readonly bus: PgBus,
    private readonly metrics: MetricsService,
    @Inject(PARTNER_CLIENT) private readonly partner: PartnerClient,
  ) {
    metrics.watchOutbox(() => this.backlog());
  }

  onModuleInit(): void {
    this.bus.on('outbox', () => this.kick());
    this.bus.onReconnect(() => this.kick());
    if (this.pollMs > 0) {
      this.timer = setInterval(() => this.kick(), this.pollMs);
      this.timer.unref();
    }
  }

  /** 종료 때는 새 임대를 받지 않고, 호출 중인 것은 끊는다. 끊긴 호출은 재시도 대상으로 돌려놓는다. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    for (const ac of this.inflight) ac.abort('shutdown');
    await this.running;
  }

  /** tool 트랜잭션 안에서 부른다. 같은 멱등성 키면 새로 만들지 않고 기존 행의 ID를 돌려준다. */
  async enqueue(
    c: Queryable,
    kind: string,
    conversationId: string,
    idempotencyKey: string,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const ins = await c.query<{ id: string }>(
      `INSERT INTO outbox (kind, conversation_id, idempotency_key, payload) VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [kind, conversationId, idempotencyKey, payload],
    );
    if (ins.rows[0]) {
      // 트랜잭션 안의 NOTIFY는 커밋할 때 나간다. 롤백되면 신호도 없다.
      await this.bus.notify('outbox', '', c);
      return ins.rows[0].id;
    }
    const prev = await c.query<{ id: string }>('SELECT id FROM outbox WHERE idempotency_key = $1', [idempotencyKey]);
    return prev.rows[0].id;
  }

  /** 전달을 한 바퀴 돌린다. 이미 도는 중이면 끝난 뒤 한 번 더 돈다. 테스트는 이 프라미스를 기다린다. */
  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          while (!this.stopped && (await this.deliverBatch()) === this.batch);
        } while (this.again && !this.stopped);
      } catch (err) {
        this.log.warn({ event: 'outbox_round_failed', error: String(err) });
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /** 기한이 된 행을 임대하고 보낸다. 임대한 행 수를 돌려준다. */
  async deliverBatch(): Promise<number> {
    const claimed = await this.db.query<Claimed>(
      `UPDATE outbox o SET locked_by = $1, locked_until = now() + make_interval(secs => $2), attempts = attempts + 1
       FROM (
         SELECT id FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= now() AND (locked_until IS NULL OR locked_until < now())
         ORDER BY next_attempt_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       ) due
       WHERE o.id = due.id
       RETURNING o.id, o.kind, o.payload, o.idempotency_key, o.attempts`,
      [this.instanceId, this.leaseMs / 1000, this.batch],
    );
    await Promise.all(claimed.map((row) => this.deliver(row)));
    return claimed.length;
  }

  private async deliver(row: Claimed): Promise<void> {
    const ac = new AbortController();
    this.inflight.add(ac);
    const timer = setTimeout(() => ac.abort('timeout'), this.callTimeoutMs);
    const started = Date.now();
    try {
      const result = await this.call(row, ac.signal);
      // 임대가 아직 내 것일 때만 쓴다. 임대가 끝나 다른 인스턴스가 가져갔으면 그쪽이 쓴다(같은 키라 결과도 같다).
      // 결과 기록과 고객 알림은 한 문장이다. 임대를 잃어 기록하지 못했으면 알림도 없다.
      const u = await this.db.query<{ updated: number }>(
        `WITH u AS (
           UPDATE outbox SET status = 'delivered', result = $3, delivered_at = now(), locked_by = NULL, locked_until = NULL, last_error = NULL
           WHERE id = $1 AND locked_by = $2 AND status = 'pending'
           RETURNING id, conversation_id, status, payload, result
         ), n AS (${NOTICE_INSERT})
         SELECT count(*)::int AS updated FROM u`,
        [row.id, this.instanceId, result],
      );
      this.record(row, 'delivered', Date.now() - started, u[0].updated === 1 ? undefined : 'lease_lost');
    } catch (raw) {
      const err = raw instanceof PartnerError ? raw : new PartnerError(String((raw as Error)?.message ?? raw), true);
      const giveUp = !err.retryable || row.attempts >= this.maxAttempts;
      const delayMs = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (row.attempts - 1));
      await this.db.query(
        `WITH u AS (
           UPDATE outbox SET status = $3, last_error = $4, locked_by = NULL, locked_until = NULL,
                  next_attempt_at = now() + make_interval(secs => $5)
           WHERE id = $1 AND locked_by = $2 AND status = 'pending'
           RETURNING id, conversation_id, status, payload, result
         ), n AS (${NOTICE_INSERT})
         SELECT count(*)::int AS updated FROM u`,
        [row.id, this.instanceId, giveUp ? 'failed' : 'pending', err.message.slice(0, 200), delayMs / 1000],
      );
      this.record(row, giveUp ? 'failed' : 'retry', Date.now() - started, err.message, giveUp ? undefined : delayMs);
    } finally {
      clearTimeout(timer);
      this.inflight.delete(ac);
    }
  }

  private async call(row: Claimed, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (row.kind === ESTIMATE_REQUEST) {
      const accepted = await this.partner.requestEstimate(row.payload as unknown as EstimateRequest, row.idempotency_key, signal);
      return { reference: accepted.reference, duplicate: accepted.duplicate };
    }
    throw new PartnerError(`unknown outbox kind: ${row.kind}`, false);
  }

  private record(row: Claimed, result: 'delivered' | 'retry' | 'failed', durationMs: number, error?: string, retryInMs?: number) {
    this.metrics.outboxDeliveries.inc({ kind: row.kind, result });
    this.log[result === 'delivered' ? 'log' : 'warn']({
      event: 'outbox_delivery',
      outboxId: row.id,
      kind: row.kind,
      attempt: row.attempts,
      result,
      durationMs,
      ...(error ? { error } : {}),
      ...(retryInMs !== undefined ? { retryInMs } : {}),
    });
  }

  /** 지표용: 보내지 못하고 남은 행 수와 가장 오래 기다린 행의 나이. */
  private async backlog(): Promise<{ pending: number; oldestSeconds: number; failed: number }> {
    const rows = await this.db.query<{ pending: number; oldest: number | null; failed: number }>(
      `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
              extract(epoch FROM now() - min(created_at) FILTER (WHERE status = 'pending'))::float8 AS oldest,
              count(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM outbox`,
    );
    return { pending: rows[0].pending, oldestSeconds: rows[0].oldest ?? 0, failed: rows[0].failed };
  }
}
