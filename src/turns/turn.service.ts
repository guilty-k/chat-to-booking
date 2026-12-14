import { BeforeApplicationShutdown, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DbService, Queryable } from '../db/db.service';
import { PgBus } from '../db/pg-bus';
import { ModelCaller } from '../llm/model-caller';
import { MetricsService } from '../observability/metrics.service';
import { customerMessage } from '../llm/customer-message';
import { LlmMessage, ProviderError, ToolCall } from '../llm/types';
import { ToolRegistry } from '../tools/tool-registry';
import { AbortReason, TERMINAL_EVENTS, TurnEvent, TurnHub } from './turn-hub';

const MAX_MODEL_STEPS = 5;

export const SYSTEM_PROMPT = `당신은 홈서비스 예약 도우미입니다.
고객이 정리되지 않은 말로 상황을 설명하면 search_services로 맞는 서비스를 찾고, list_slots로 빈 시간을 보여 준 뒤,
고객이 시간과 주소를 말하면 hold_booking으로 자리를 잡아 둡니다.
예약 확정과 결제는 절대 직접 하지 않습니다. 홀드 뒤에는 고객이 화면에서 직접 확정해야 한다고 안내하세요.
고객이 예약 취소나 시간 변경을 원하면 먼저 list_bookings로 이 대화의 예약을 확인합니다.
취소는 cancel_booking을 씁니다. 확정된 예약은 취소되지 않으니, 그때는 고객이 화면에서 직접 취소해야 한다고 안내하세요.
시간 변경은 list_slots로 빈 시간을 본 뒤 reschedule_booking으로 새 시간에 홀드를 잡습니다.
새 홀드를 고객이 확정해야 변경이 끝나고, 그때 원래 예약이 취소된다고 안내하세요.
다른 서비스로 바꾸려면 search_services와 list_slots로 그 서비스의 빈 시간을 찾아 같은 reschedule_booking을 씁니다. 결과의 serviceChanged가 true면 바뀐 서비스와 가격(previousPrice → price)을 꼭 알리세요.
가격이 현장 상태에 따라 달라 고객이 현장 견적을 원하면 request_onsite_estimate로 업체에 요청합니다.
요청은 접수만 되고 업체 전달은 뒤에서 이뤄지니, 접수됐다고만 안내하고 결과는 check_estimate_request로 확인합니다.
tool 결과의 시각(startsAt 등)은 UTC입니다. 고객에게는 함께 오는 한국 시간 표기(startsAtKst 등)를 그대로 써서 안내하세요.
답변은 한국어로 짧게 합니다.`;

export interface TurnRow {
  id: string;
  conversation_id: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  error_code: string | null;
  error_message: string | null;
  provider: string | null;
}

@Injectable()
export class TurnService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly log = new Logger(TurnService.name);
  /** 테스트에서 백그라운드 실행이 끝나기를 기다리려고 둔다. */
  readonly running = new Map<string, Promise<void>>();
  /** 이 프로세스의 이름. 턴의 owner로 적는다. 재시작하면 새 이름이 된다. */
  readonly instanceId = randomUUID();
  private readonly heartbeatMs = Number(process.env.TURN_HEARTBEAT_MS ?? 5000);
  private readonly leaseTtlMs = Number(process.env.TURN_LEASE_TTL_MS ?? 20_000);
  private readonly reapIntervalMs = Number(process.env.TURN_REAP_INTERVAL_MS ?? 5000);
  private readonly sseQueueMax = Number(process.env.SSE_QUEUE_MAX ?? 1000);
  private readonly textFlushMs = Number(process.env.TEXT_FLUSH_MS ?? 40);
  private readonly pollFallbackMs = Number(process.env.TURN_POLL_FALLBACK_MS ?? 2000);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly db: DbService,
    private readonly bus: PgBus,
    private readonly hub: TurnHub,
    private readonly model: ModelCaller,
    private readonly tools: ToolRegistry,
    private readonly metrics: MetricsService,
  ) {
    metrics.watchRunningTurns(() => this.running.size);
  }

  /**
   * 인스턴스 사이 신호를 받고, 임대 갱신과 회수 작업을 건다.
   *
   * 프로세스가 죽으면 그 안에서 돌던 턴은 이어서 돌릴 수 없다(모델 스트림이 사라진다).
   * 그래서 도는 동안 heartbeat를 갱신하고, heartbeat가 멈춘 running 턴은 어느 인스턴스든 failed로 닫는다.
   * 시작할 때 running 턴을 전부 닫으면 안 된다. 다른 인스턴스에서 멀쩡히 도는 턴까지 닫게 된다.
   */
  onModuleInit(): void {
    this.bus.on('turn_ev', (turnId) => this.hub.wakeRemote(turnId));
    this.bus.on('turn_ctl', (payload) => {
      const [op, turnId] = payload.split(':');
      if (op === 'cancel') this.hub.cancel(turnId, 'user_cancel');
      else if (op === 'seen') this.hub.touch(turnId);
    });
    this.bus.onReconnect(() => this.hub.wakeAllRemote());

    const every = (ms: number, what: string, fn: () => Promise<unknown>) => {
      if (ms <= 0) return;
      const t = setInterval(() => {
        fn().catch((err) => this.log.warn(`${what} failed: ${err}`));
      }, ms);
      t.unref();
      this.timers.push(t);
    };
    every(this.heartbeatMs, 'heartbeat', () => this.heartbeat());
    every(this.reapIntervalMs, 'reap', () => this.reapStale());
  }

  /**
   * 종료 신호를 받으면 도는 턴의 모델 호출을 멈추고, 종료 기록(cancelled(shutdown)과 본 만큼의 partial)을
   * 다 쓸 때까지 기다린다. DB 풀은 이 다음 단계(onApplicationShutdown)에서 닫힌다.
   * 기다림에는 상한을 둔다. 넘기면 남은 턴은 임대 회수가 닫는다.
   */
  async beforeApplicationShutdown(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.hub.cancelAll('shutdown');
    const all = Promise.allSettled([...this.running.values()]);
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((r) => {
      timer = setTimeout(r, Number(process.env.SHUTDOWN_DRAIN_MS ?? 5000));
    });
    await Promise.race([all, limit]);
    clearTimeout(timer);
  }

  /** 이 인스턴스가 돌리는 턴의 임대를 갱신한다. */
  async heartbeat(): Promise<void> {
    if (this.running.size === 0) return;
    await this.db.query(`UPDATE turns SET heartbeat_at = now() WHERE owner = $1 AND status = 'running'`, [
      this.instanceId,
    ]);
  }

  /**
   * 임대가 끊긴(소유 인스턴스가 죽은) running 턴을 failed(owner_lost)로 닫는다.
   * 여러 인스턴스가 동시에 돌려도 SKIP LOCKED로 같은 턴을 두 번 닫지 않는다.
   */
  async reapStale(): Promise<number> {
    const reaped = await this.db.tx(async (c) => {
      const stale = await c.query<{ id: string }>(
        `SELECT id FROM turns
         WHERE status = 'running' AND heartbeat_at < now() - make_interval(secs => $1)
         ORDER BY heartbeat_at LIMIT 50
         FOR UPDATE SKIP LOCKED`,
        [this.leaseTtlMs / 1000],
      );
      for (const { id } of stale.rows) {
        const next = await c.query<{ seq: number }>(
          'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM turn_events WHERE turn_id = $1',
          [id],
        );
        const message = customerMessage('owner_lost');
        await c.query(
          `UPDATE turns SET status = 'failed', error_code = 'owner_lost', error_message = $2, finished_at = now()
           WHERE id = $1`,
          [id, message],
        );
        await this.insertEvent(c, id, { seq: next.rows[0].seq, type: 'turn_failed', data: { code: 'owner_lost', message } });
      }
      return stale.rows.map((r) => r.id);
    });
    if (reaped.length > 0) {
      this.metrics.turnsReaped.inc(reaped.length);
      this.log.warn({ event: 'turns_reaped', instance: this.instanceId, turnIds: reaped });
    }
    return reaped.length;
  }

  /** 이벤트 저장과 다른 인스턴스로 가는 신호를 한 문장으로 보낸다. 트랜잭션 안이면 신호는 커밋 때 나간다. */
  private async insertEvent(client: Queryable, turnId: string, ev: TurnEvent): Promise<void> {
    await client.query(
      `WITH i AS (
         INSERT INTO turn_events (turn_id, seq, type, data) VALUES ($1, $2, $3, $4) RETURNING turn_id
       )
       SELECT pg_notify('turn_ev', turn_id::text) FROM i`,
      [turnId, ev.seq, ev.type, ev.data],
    );
  }

  async createConversation(tokenHash: Buffer): Promise<{ id: string }> {
    const rows = await this.db.query<{ id: string }>(
      'INSERT INTO conversations (token_hash) VALUES ($1) RETURNING id',
      [tokenHash],
    );
    return rows[0];
  }

  async hasTurn(conversationId: string, idempotencyKey: string): Promise<boolean> {
    const rows = await this.db.query('SELECT 1 FROM turns WHERE conversation_id = $1 AND idempotency_key = $2', [
      conversationId,
      idempotencyKey,
    ]);
    return rows.length > 0;
  }

  async getTurn(turnId: string): Promise<TurnRow> {
    const rows = await this.db.query<TurnRow>(
      'SELECT id, conversation_id, status, error_code, error_message, provider FROM turns WHERE id = $1',
      [turnId],
    );
    if (!rows[0]) throw new NotFoundException('turn not found');
    const t = rows[0];
    return t.status === 'failed' ? { ...t, error_message: customerMessage(t.error_code) } : t;
  }

  async listMessages(conversationId: string) {
    return this.db.query(
      'SELECT id, turn_id, role, content, created_at FROM messages WHERE conversation_id = $1 ORDER BY id',
      [conversationId],
    );
  }

  /**
   * 턴을 시작한다. 같은 Idempotency-Key로 다시 오면 새로 만들지 않고 기존 턴을 돌려준다
   * (모델을 다시 부르지 않는다. 호출자는 이벤트를 처음부터 재생받는다).
   */
  async startTurn(
    conversationId: string,
    text: string,
    idempotencyKey: string,
  ): Promise<{ turnId: string; replayed: boolean }> {
    const result = await this.db
      .tx(async (c) => {
        const conv = await c.query('SELECT 1 FROM conversations WHERE id = $1', [conversationId]);
        if (conv.rowCount === 0) throw new NotFoundException('conversation not found');

        const inserted = await c.query<{ id: string }>(
          `INSERT INTO turns (conversation_id, idempotency_key, owner, heartbeat_at) VALUES ($1, $2, $3, now())
           ON CONFLICT (conversation_id, idempotency_key) DO NOTHING RETURNING id`,
          [conversationId, idempotencyKey, this.instanceId],
        );
        if (inserted.rows[0]) {
          const turnId = inserted.rows[0].id;
          const msg = await c.query<{ id: string }>(
            `INSERT INTO messages (conversation_id, turn_id, role, content) VALUES ($1, $2, 'user', $3) RETURNING id`,
            [conversationId, turnId, { text }],
          );
          // 아직 대화에 붙지 않은 알림(뒤에서 끝난 견적 요청 등)을 이 고객 메시지에 붙인다. 한 번 붙으면 바뀌지 않는다.
          await c.query(
            `UPDATE notices SET attached_message_id = $2 WHERE conversation_id = $1 AND attached_message_id IS NULL`,
            [conversationId, msg.rows[0].id],
          );
          return { turnId, replayed: false };
        }
        const existing = await c.query<{ id: string; text: string | null }>(
          `SELECT t.id,
                  (SELECT m.content->>'text' FROM messages m WHERE m.turn_id = t.id AND m.role = 'user' ORDER BY m.id LIMIT 1) AS text
           FROM turns t WHERE t.conversation_id = $1 AND t.idempotency_key = $2`,
          [conversationId, idempotencyKey],
        );
        // 같은 키인데 메시지가 다르면 재전송이 아니라 키를 잘못 재사용한 것이다. 예전 턴을 재생하면 새 메시지가 말없이 사라진다.
        if (existing.rows[0].text !== text) {
          throw new UnprocessableEntityException({
            code: 'idempotency_key_reused',
            message: '이 Idempotency-Key는 다른 메시지에 이미 쓰였습니다. 새 메시지에는 새 키를 쓰세요.',
          });
        }
        return { turnId: existing.rows[0].id, replayed: true };
      })
      .catch((err: { code?: string; constraint?: string }) => {
        if (err.code === '23505' && err.constraint === 'turns_one_running_per_conversation') {
          throw new ConflictException({
            code: 'turn_in_progress',
            message: '이 대화에서 이전 응답이 아직 진행 중입니다.',
          });
        }
        throw err;
      });

    if (!result.replayed) {
      this.metrics.turnsStarted.inc();
      const abort = this.hub.open(result.turnId);
      const p = this.run(result.turnId, conversationId, abort.signal)
        .catch((err) => this.log.error(`turn ${result.turnId} crashed: ${err}`))
        .finally(() => {
          this.hub.close(result.turnId);
          this.running.delete(result.turnId);
        });
      this.running.set(result.turnId, p);
    }
    return result;
  }

  /**
   * 이 인스턴스에서 도는 턴이면 바로 멈추고, 아니면 소유 인스턴스에 신호를 보낸다.
   * 신호를 보낸 경우 실제로 멈췄는지는 턴의 종료 이벤트로 확인한다.
   */
  async cancel(turnId: string): Promise<boolean> {
    if (this.hub.isLocal(turnId)) return this.hub.cancel(turnId, 'user_cancel');
    await this.bus.notify('turn_ctl', `cancel:${turnId}`);
    return true;
  }

  // ---------------------------------------------------------------- 실행

  private async run(turnId: string, conversationId: string, signal: AbortSignal): Promise<void> {
    let seq = 0;
    // 턴이 끝날 때 남기는 한 줄 로그와 지표의 재료.
    const startedAt = Date.now();
    let firstTextMs: number | undefined;
    let modelCalls = 0;
    let toolCount = 0;
    const write = async (type: string, data: Record<string, unknown>, client: Queryable) => {
      const ev: TurnEvent = { seq: ++seq, type, data };
      await this.insertEvent(client, turnId, ev);
      this.metrics.turnEvents.inc({ type });
      return ev;
    };
    const emit = async (type: string, data: Record<string, unknown>) => {
      this.hub.publish(turnId, await write(type, data, this.db.pool));
    };
    /**
     * 상태 변경과 종료 이벤트(끊긴 응답이면 본 만큼의 partial 기록까지)를 한 트랜잭션으로 쓰고, 커밋 뒤에 구독자에게 알린다.
     * 턴이 이미 닫혀 있으면(임대가 끊겨 다른 인스턴스가 회수함) 아무것도 쓰지 않는다.
     */
    const end = async (
      status: 'completed' | 'failed' | 'cancelled',
      code: string | null,
      message: string | null,
      partial = '',
    ) => {
      const ev = await this.db.tx(async (c) => {
        const u = await c.query(
          `UPDATE turns SET status = $2, error_code = $3, error_message = $4, finished_at = now()
           WHERE id = $1 AND status = 'running'`,
          [turnId, status, code, message],
        );
        if (u.rowCount === 0) return undefined;
        if (partial) {
          // 출력 도중 끊긴 응답도 고객이 본 만큼은 기록에 남긴다.
          await this.appendMessage(conversationId, turnId, 'assistant', { text: partial, toolCalls: [], partial: true }, c);
        }
        // 원문(message)은 turns.error_message와 로그에만 두고, 고객에게는 코드별 문장을 보낸다.
        return write(`turn_${status}`, code ? { code, message: status === 'failed' ? customerMessage(code) : message } : {}, c);
      });
      if (!ev) {
        this.log.warn({ event: 'turn_end_skipped', turnId, instance: this.instanceId, status, reason: 'already_closed' });
        return;
      }
      this.hub.publish(turnId, ev);
      const durationMs = Date.now() - startedAt;
      this.metrics.turnsFinished.inc({ status, code: code ?? '' });
      this.metrics.turnDuration.observe({ status }, durationMs / 1000);
      this.log.log({
        event: 'turn_finished',
        turnId,
        conversationId,
        instance: this.instanceId,
        status,
        code,
        provider: provider ?? null,
        durationMs,
        firstTextMs: firstTextMs ?? null,
        modelCalls,
        toolCalls: toolCount,
        events: seq,
        partialChars: partial.length,
      });
    };

    /**
     * text_delta 묶어 쓰기. 토큰마다 한 행을 쓰면 DB 쓰기 횟수가 처리량의 한계가 된다(docs/load-test.md).
     * - 글자는 buf에 쌓고, 첫 글자가 들어온 뒤 textFlushMs가 지나면 한 행으로 쓴다.
     * - 쓰기는 한 줄로 세운다(chain). 앞선 쓰기가 끝나지 않았으면 그동안 쌓인 글자가 다음 한 번에 나간다.
     * - 타이머로 내보내므로 모델이 멈춰도 이미 받은 글자는 창 안에 나간다.
     * - 쓰기가 실패하면 다음 글자를 받을 때나 다음 flush()에서 예외로 드러난다.
     */
    let buf = '';
    let flushTimer: NodeJS.Timeout | undefined;
    let chain: Promise<void> = Promise.resolve();
    let writeError: unknown;
    const flush = (): Promise<void> => {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      chain = chain.then(async () => {
        if (!buf) return;
        const text = buf;
        buf = '';
        await emit('text_delta', { text });
        if (firstTextMs === undefined) {
          firstTextMs = Date.now() - startedAt;
          this.metrics.firstText.observe(firstTextMs / 1000);
        }
      });
      chain.catch((err) => {
        writeError = err;
      });
      return chain;
    };
    const pushText = async (text: string) => {
      // 앞선 쓰기가 실패했으면(예: 임대를 잃음) 모델 출력을 더 받지 않고 바로 멈춘다.
      if (writeError) throw writeError;
      buf += text;
      if (this.textFlushMs <= 0) return flush();
      flushTimer ??= setTimeout(() => void flush(), this.textFlushMs);
    };

    await emit('turn_started', {});
    let partialText = '';
    let provider: string | undefined;
    try {
      // 한 대화에는 도는 턴이 하나뿐이라(turns_one_running_per_conversation) 턴이 도는 동안 기록을 바꾸는 쪽은 이 턴뿐이다.
      // 그래서 기록은 처음 한 번만 읽고, 이 턴이 쓰는 메시지는 쓰는 자리에서 메모리 기록에도 붙인다.
      const history = await this.loadHistory(conversationId);
      for (let step = 0; step < MAX_MODEL_STEPS; step++) {
        partialText = '';
        modelCalls++;
        const toolCalls: ToolCall[] = [];

        for await (const ev of this.model.stream({
          system: SYSTEM_PROMPT,
          messages: [...history],
          tools: this.tools.specs(),
          signal,
        }, provider)) {
          if (ev.type === 'text') {
            partialText += ev.text;
            await pushText(ev.text);
            continue;
          }
          // 글자가 아닌 이벤트는 쌓인 글자를 먼저 내보낸 뒤에 쓴다. 순서가 바뀌지 않는다.
          await flush();
          if (ev.type === 'tool_call') {
            toolCalls.push(ev.call);
            await emit('tool_call', { ...ev.call });
          } else if (ev.type === 'provider') {
            provider = ev.name;
            await this.db.query('UPDATE turns SET provider = $2 WHERE id = $1', [turnId, ev.name]);
            await emit('provider', { name: ev.name });
          } else if (ev.type === 'attempt_failed') {
            this.metrics.attemptFailures.inc({ provider: ev.provider, code: ev.code, next: ev.next });
            const { type: _t, message: raw, ...rest } = ev;
            this.log.warn({ event: 'llm_attempt_failed', turnId, provider: ev.provider, code: ev.code, next: ev.next, message: raw });
            await emit('attempt_failed', rest);
          }
        }

        await flush();
        history.push(await this.appendMessage(conversationId, turnId, 'assistant', { text: partialText, toolCalls }));
        partialText = '';
        if (toolCalls.length === 0) break;

        // tool 실행에는 취소 신호를 넘기지 않는다. 시작한 tool은 끝까지 실행하고 결과를 남긴다.
        for (const call of toolCalls) {
          toolCount++;
          let recorded: LlmMessage | undefined;
          const outcome = await this.tools.execute(call, { conversationId, turnId }, async (c, o) => {
            // tool 결과 메시지는 실행 기록·부수 효과와 같은 트랜잭션으로 쓴다.
            recorded = await this.appendMessage(
              conversationId,
              turnId,
              'tool',
              { toolCallId: call.id, name: call.name, result: o.result },
              c,
            );
          });
          // 재생(이미 실행된 tool call)이면 결과 메시지는 처음 실행할 때 이미 썼다. 모델에 넘길 기록에만 붙인다.
          history.push(recorded ?? toLlmMessage('tool', { toolCallId: call.id, name: call.name, result: outcome.result }));
          await emit('tool_result', {
            id: call.id,
            name: call.name,
            status: outcome.status,
            replayed: outcome.replayed,
            result: outcome.result,
          });
        }
        if (signal.aborted) throw new ProviderError('aborted', 'aborted', false);
      }
      await end('completed', null, null);
    } catch (err) {
      // 끊긴 응답도 받은 글자는 스트림에 내보내, partial 기록과 스트림이 같은 글자를 갖게 한다.
      await flush().catch(() => undefined);
      if (signal.aborted) {
        const reason = String(signal.reason as AbortReason);
        await end('cancelled', reason, null, partialText);
      } else {
        const pe = err instanceof ProviderError ? err : undefined;
        // 회수된 턴에 이어 쓰려 하면 종료 이벤트와 seq가 겹쳐 PK 위반이 난다. 그게 "임대를 잃었다"는 신호다.
        const fenced = (err as { code?: string; constraint?: string }).constraint === 'turn_events_pkey';
        await end('failed', pe?.code ?? 'internal', pe ? pe.message : '응답 생성 중 오류가 발생했습니다.', partialText);
        if (!pe && !fenced) this.log.error({ event: 'turn_crashed', turnId, instance: this.instanceId, error: String((err as Error)?.stack ?? err) });
      }
    }
  }

  private async appendMessage(
    conversationId: string,
    turnId: string,
    role: 'assistant' | 'tool',
    content: Record<string, unknown>,
    client: Queryable = this.db.pool,
  ): Promise<LlmMessage> {
    // 메모리 기록이 DB에서 다시 읽은 기록과 같도록 JSONB가 돌려줄 모양(undefined 제거, Date→문자열)으로 맞춘다.
    const stored = JSON.parse(JSON.stringify(content)) as Record<string, any>;
    await client.query(
      'INSERT INTO messages (conversation_id, turn_id, role, content) VALUES ($1, $2, $3, $4)',
      [conversationId, turnId, role, stored],
    );
    return toLlmMessage(role, stored);
  }

  private async loadHistory(conversationId: string): Promise<LlmMessage[]> {
    const rows = await this.db.query<{ role: string; content: Record<string, any>; notices: string[] | null }>(
      `SELECT m.role, m.content,
              (SELECT array_agg(n.text ORDER BY n.id) FROM notices n WHERE n.attached_message_id = m.id) AS notices
       FROM messages m WHERE m.conversation_id = $1 ORDER BY m.id`,
      [conversationId],
    );
    const messages = rows.map((r) => withNotices(toLlmMessage(r.role, r.content), r.notices));
    const dangling = findDanglingToolCalls(messages);
    if (dangling.length === 0) return messages;
    // 끊긴 턴이 남긴 결과 없는 tool call. 실행 기록이 있으면 그 결과를, 없으면 실행되지 않았다고 메운다.
    const executed = await this.db.query<{ tool_call_id: string; result: unknown }>(
      `SELECT tool_call_id, result FROM tool_executions
       WHERE conversation_id = $1 AND tool_call_id = ANY($2) AND status IN ('succeeded', 'failed')`,
      [conversationId, dangling.map((d) => d.id)],
    );
    const results = new Map(executed.map((e) => [e.tool_call_id, e.result]));
    this.log.warn({ event: 'history_repaired', conversationId, toolCallIds: dangling.map((d) => d.id), recovered: results.size });
    return repairHistory(messages, (call) =>
      results.has(call.id) ? results.get(call.id) : { error: 'not_executed', message: '응답이 끊겨 이 요청은 실행되지 않았습니다.' },
    );
  }

  // ---------------------------------------------------------------- 구독

  /**
   * afterSeq 다음 이벤트부터 종료 이벤트까지 차례로 돌려준다.
   * 실시간 구독을 먼저 걸고 DB를 읽어서, 그 사이에 나온 이벤트도 놓치지 않는다(seq로 중복 제거).
   * 다른 인스턴스에서 도는 턴은 NOTIFY 신호가 올 때마다 DB를 읽는다. 폴링은 신호를 놓쳤을 때의 안전망이다.
   */
  async *events(turnId: string, afterSeq: number, signal: AbortSignal): AsyncIterable<TurnEvent> {
    await this.getTurn(turnId);
    const queue: TurnEvent[] = [];
    let wake: (() => void) | undefined;
    const unlisten = this.hub.listen(turnId, (ev) => {
      // 구독자가 따라오지 못해 큐가 상한을 넘으면 비운다. 이벤트는 DB에 있으므로 다음 이벤트에서 빈 구간을 DB로 채운다.
      if (queue.length >= this.sseQueueMax) queue.length = 0;
      queue.push(ev);
      wake?.();
    });
    // 다른 인스턴스의 턴: 신호가 replay 도중에 와도 놓치지 않게 dirty로 표시해 둔다.
    let dirty = false;
    const unwait = unlisten
      ? undefined
      : this.hub.waitRemote(turnId, () => {
          dirty = true;
          wake?.();
        });
    let presence: NodeJS.Timeout | undefined;
    const onAbort = () => wake?.();
    signal.addEventListener('abort', onAbort);
    let last = afterSeq;
    try {
      const replay = async () => {
        const rows = await this.db.query<TurnEvent>(
          'SELECT seq, type, data FROM turn_events WHERE turn_id = $1 AND seq > $2 ORDER BY seq',
          [turnId, last],
        );
        return rows;
      };
      for (const ev of await replay()) {
        last = ev.seq;
        yield ev;
        if (TERMINAL_EVENTS.has(ev.type)) return;
      }
      while (!signal.aborted) {
        if (unlisten) {
          while (queue.length) {
            const ev = queue.shift()!;
            if (ev.seq <= last) continue;
            if (ev.seq > last + 1) {
              // 놓친 구간이 있으면 DB에서 채운다(정상 경로에서는 일어나지 않는다).
              for (const missed of await replay()) {
                if (missed.seq >= ev.seq) break;
                last = missed.seq;
                yield missed;
              }
            }
            last = ev.seq;
            yield ev;
            if (TERMINAL_EVENTS.has(ev.type)) return;
          }
          if (!this.hub.isLocal(turnId)) {
            // 실행이 끝나 hub에서 빠졌다. 남은 것은 DB에 있다.
            for (const ev of await replay()) {
              last = ev.seq;
              yield ev;
              if (TERMINAL_EVENTS.has(ev.type)) return;
            }
            return;
          }
          await new Promise<void>((r) => {
            wake = r;
            if (queue.length || signal.aborted) r();
          });
          wake = undefined;
        } else {
          if (!presence) {
            // 소유 인스턴스에 "보는 사람이 있다"고 알린다. 안 그러면 거기서는 구독자가 없어 보여 턴을 끊는다.
            const seen = () => void this.bus.notify('turn_ctl', `seen:${turnId}`).catch(() => undefined);
            seen();
            presence = setInterval(seen, Math.max(100, Math.floor(this.hub.idleAbortMs / 3)));
          }
          if (!dirty) {
            // 끝난 턴인데 보낼 것이 없으면(종료 이벤트까지 이미 받은 Last-Event-ID) 기다리지 않고 닫는다.
            // 종료 이벤트와 상태는 같은 트랜잭션으로 쓰이므로, 여기서 끝났다고 보이면 남은 이벤트는 아래 replay가 모두 읽는다.
            const st = await this.db.query<{ status: string }>('SELECT status FROM turns WHERE id = $1', [turnId]);
            if (st[0]?.status !== 'running') {
              for (const ev of await replay()) {
                last = ev.seq;
                yield ev;
              }
              return;
            }
            let timer: NodeJS.Timeout | undefined;
            await new Promise<void>((r) => {
              wake = r;
              timer = setTimeout(r, this.bus.connected ? this.pollFallbackMs : 300);
              if (dirty || signal.aborted) r();
            });
            clearTimeout(timer);
            wake = undefined;
          }
          dirty = false;
          for (const ev of await replay()) {
            last = ev.seq;
            yield ev;
            if (TERMINAL_EVENTS.has(ev.type)) return;
          }
        }
      }
    } finally {
      unlisten?.();
      unwait?.();
      clearInterval(presence);
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * 고객 메시지에 붙은 알림을 그 메시지 앞에 둔다(모델이 보는 기록에서만).
 * 알림은 붙은 뒤 바뀌지 않으므로 같은 대화의 기록 앞부분은 턴마다 같다.
 */
export function withNotices(m: LlmMessage, notices: string[] | null): LlmMessage {
  if (m.role !== 'user' || !notices?.length) return m;
  return { role: 'user', text: `${notices.map((t) => `[알림] ${t}`).join('\n')}\n\n${m.text}` };
}

/** 결과 메시지가 바로 뒤따르지 않는 assistant의 tool call. */
export function findDanglingToolCalls(messages: LlmMessage[]): ToolCall[] {
  const out: ToolCall[] = [];
  messages.forEach((m, i) => {
    if (m.role !== 'assistant' || m.toolCalls.length === 0) return;
    const answered = new Set<string>();
    for (let j = i + 1; j < messages.length; j++) {
      const n = messages[j];
      if (n.role !== 'tool') break;
      answered.add(n.toolCallId);
    }
    for (const c of m.toolCalls) if (!answered.has(c.id)) out.push(c);
  });
  return out;
}

/**
 * 결과 없는 tool call 바로 뒤에 결과 메시지를 끼워 넣는다(DB는 건드리지 않고 모델에 넘길 기록만).
 * Messages API는 tool_use 다음 메시지에 그 tool_result가 있어야 하므로, 메우지 않으면 그 대화는 계속 실패한다.
 */
export function repairHistory(messages: LlmMessage[], resultFor: (call: ToolCall) => unknown): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (m.role !== 'assistant' || m.toolCalls.length === 0) continue;
    let j = i + 1;
    const answered = new Set<string>();
    for (; j < messages.length && messages[j].role === 'tool'; j++) {
      const t = messages[j] as Extract<LlmMessage, { role: 'tool' }>;
      answered.add(t.toolCallId);
      out.push(t);
    }
    for (const c of m.toolCalls) {
      if (!answered.has(c.id)) out.push({ role: 'tool', toolCallId: c.id, name: c.name, result: resultFor(c) });
    }
    i = j - 1;
  }
  return out;
}

/** messages 행(role, content)을 모델에 넘기는 메시지로 바꾼다. DB에서 읽을 때와 이 턴이 쓸 때 같은 변환을 쓴다. */
export function toLlmMessage(role: string, content: Record<string, any>): LlmMessage {
  if (role === 'user') return { role: 'user', text: content.text };
  if (role === 'assistant') return { role: 'assistant', text: content.text ?? '', toolCalls: content.toolCalls ?? [] };
  return { role: 'tool', toolCallId: content.toolCallId, name: content.name, result: content.result };
}
