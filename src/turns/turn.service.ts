import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { DbService, Queryable } from '../db/db.service';
import { ModelCaller } from '../llm/model-caller';
import { LlmMessage, ProviderError, ToolCall } from '../llm/types';
import { ToolRegistry } from '../tools/tool-registry';
import { AbortReason, TERMINAL_EVENTS, TurnEvent, TurnHub } from './turn-hub';

const MAX_MODEL_STEPS = 5;

export const SYSTEM_PROMPT = `당신은 홈서비스 예약 도우미입니다.
고객이 정리되지 않은 말로 상황을 설명하면 search_services로 맞는 서비스를 찾고, list_slots로 빈 시간을 보여 준 뒤,
고객이 시간과 주소를 말하면 hold_booking으로 자리를 잡아 둡니다.
예약 확정과 결제는 절대 직접 하지 않습니다. 홀드 뒤에는 고객이 화면에서 직접 확정해야 한다고 안내하세요.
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
export class TurnService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(TurnService.name);
  /** 테스트에서 백그라운드 실행이 끝나기를 기다리려고 둔다. */
  readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly db: DbService,
    private readonly hub: TurnHub,
    private readonly model: ModelCaller,
    private readonly tools: ToolRegistry,
  ) {}

  /**
   * 프로세스가 죽으면 그 안에서 돌던 턴은 이어서 돌릴 수 없다(모델 스트림이 사라진다).
   * 시작할 때 남아 있는 running 턴을 failed로 닫아, 구독자가 영원히 기다리지 않게 한다.
   * 인스턴스가 하나라는 가정이다(README "한계" 참고).
   */
  async onModuleInit(): Promise<void> {
    const exists = await this.db.query<{ t: string | null }>(`SELECT to_regclass('turns')::text AS t`);
    if (!exists[0]?.t) return;
    const stale = await this.db.query<{ id: string }>(`SELECT id FROM turns WHERE status = 'running'`);
    for (const { id } of stale) {
      await this.finish(id, 'failed', 'server_restart', '서버가 다시 시작되어 응답이 중단되었습니다.');
    }
  }

  onApplicationShutdown(): void {
    this.hub.cancelAll('shutdown');
  }

  async createConversation(tokenHash: Buffer): Promise<{ id: string }> {
    const rows = await this.db.query<{ id: string }>(
      'INSERT INTO conversations (token_hash) VALUES ($1) RETURNING id',
      [tokenHash],
    );
    return rows[0];
  }

  async getTurn(turnId: string): Promise<TurnRow> {
    const rows = await this.db.query<TurnRow>(
      'SELECT id, conversation_id, status, error_code, error_message, provider FROM turns WHERE id = $1',
      [turnId],
    );
    if (!rows[0]) throw new NotFoundException('turn not found');
    return rows[0];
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
          `INSERT INTO turns (conversation_id, idempotency_key) VALUES ($1, $2)
           ON CONFLICT (conversation_id, idempotency_key) DO NOTHING RETURNING id`,
          [conversationId, idempotencyKey],
        );
        if (inserted.rows[0]) {
          const turnId = inserted.rows[0].id;
          await c.query(
            `INSERT INTO messages (conversation_id, turn_id, role, content) VALUES ($1, $2, 'user', $3)`,
            [conversationId, turnId, { text }],
          );
          return { turnId, replayed: false };
        }
        const existing = await c.query<{ id: string }>(
          'SELECT id FROM turns WHERE conversation_id = $1 AND idempotency_key = $2',
          [conversationId, idempotencyKey],
        );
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

  cancel(turnId: string): boolean {
    return this.hub.cancel(turnId, 'user_cancel');
  }

  // ---------------------------------------------------------------- 실행

  private async run(turnId: string, conversationId: string, signal: AbortSignal): Promise<void> {
    let seq = 0;
    const write = async (type: string, data: Record<string, unknown>, client: Queryable) => {
      const ev: TurnEvent = { seq: ++seq, type, data };
      await client.query('INSERT INTO turn_events (turn_id, seq, type, data) VALUES ($1, $2, $3, $4)', [
        turnId,
        ev.seq,
        type,
        data,
      ]);
      return ev;
    };
    const emit = async (type: string, data: Record<string, unknown>) => {
      this.hub.publish(turnId, await write(type, data, this.db.pool));
    };
    /** 상태 변경과 종료 이벤트를 한 트랜잭션으로 쓰고, 커밋 뒤에 구독자에게 알린다. */
    const end = async (status: 'completed' | 'failed' | 'cancelled', code: string | null, message: string | null) => {
      const ev = await this.db.tx(async (c) => {
        await c.query(
          `UPDATE turns SET status = $2, error_code = $3, error_message = $4, finished_at = now() WHERE id = $1`,
          [turnId, status, code, message],
        );
        return write(`turn_${status}`, code ? { code, message } : {}, c);
      });
      this.hub.publish(turnId, ev);
    };

    await emit('turn_started', {});
    let partialText = '';
    let provider: string | undefined;
    try {
      for (let step = 0; step < MAX_MODEL_STEPS; step++) {
        const history = await this.loadHistory(conversationId);
        partialText = '';
        const toolCalls: ToolCall[] = [];

        for await (const ev of this.model.stream({
          system: SYSTEM_PROMPT,
          messages: history,
          tools: this.tools.specs(),
          signal,
        }, provider)) {
          if (ev.type === 'text') {
            partialText += ev.text;
            await emit('text_delta', { text: ev.text });
          } else if (ev.type === 'tool_call') {
            toolCalls.push(ev.call);
            await emit('tool_call', { ...ev.call });
          } else if (ev.type === 'provider') {
            provider = ev.name;
            await this.db.query('UPDATE turns SET provider = $2 WHERE id = $1', [turnId, ev.name]);
            await emit('provider', { name: ev.name });
          } else if (ev.type === 'attempt_failed') {
            const { type: _t, ...rest } = ev;
            await emit('attempt_failed', rest);
          }
        }

        await this.appendMessage(conversationId, turnId, 'assistant', { text: partialText, toolCalls });
        partialText = '';
        if (toolCalls.length === 0) break;

        // tool 실행에는 취소 신호를 넘기지 않는다. 시작한 tool은 끝까지 실행하고 결과를 남긴다.
        for (const call of toolCalls) {
          const outcome = await this.tools.execute(call, { conversationId, turnId });
          await this.appendMessage(conversationId, turnId, 'tool', {
            toolCallId: call.id,
            name: call.name,
            result: outcome.result,
          });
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
      if (partialText) {
        // 출력 도중 끊긴 응답도 고객이 본 만큼은 기록에 남긴다.
        await this.appendMessage(conversationId, turnId, 'assistant', {
          text: partialText,
          toolCalls: [],
          partial: true,
        });
      }
      if (signal.aborted) {
        const reason = String(signal.reason as AbortReason);
        await end('cancelled', reason, null);
      } else {
        const pe = err instanceof ProviderError ? err : undefined;
        await end('failed', pe?.code ?? 'internal', pe ? pe.message : '응답 생성 중 오류가 발생했습니다.');
        if (!pe) this.log.error(err);
      }
    }
  }

  /** 다른 곳에서 돌던 턴을 닫는다(시작 시 복구용). 다음 seq는 DB에서 구한다. */
  private async finish(
    turnId: string,
    status: 'completed' | 'failed' | 'cancelled',
    code: string | null,
    message: string | null,
  ): Promise<void> {
    await this.db.tx(async (c) => {
      const next = await c.query<{ seq: number }>(
        'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM turn_events WHERE turn_id = $1',
        [turnId],
      );
      await c.query(
        `UPDATE turns SET status = $2, error_code = $3, error_message = $4, finished_at = now() WHERE id = $1`,
        [turnId, status, code, message],
      );
      await c.query('INSERT INTO turn_events (turn_id, seq, type, data) VALUES ($1, $2, $3, $4)', [
        turnId,
        next.rows[0].seq,
        `turn_${status}`,
        code ? { code, message } : {},
      ]);
    });
  }

  private async appendMessage(
    conversationId: string,
    turnId: string,
    role: 'assistant' | 'tool',
    content: Record<string, unknown>,
  ): Promise<void> {
    await this.db.query(
      'INSERT INTO messages (conversation_id, turn_id, role, content) VALUES ($1, $2, $3, $4)',
      [conversationId, turnId, role, content],
    );
  }

  private async loadHistory(conversationId: string): Promise<LlmMessage[]> {
    const rows = await this.db.query<{ role: string; content: Record<string, any> }>(
      'SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY id',
      [conversationId],
    );
    return rows.map((r): LlmMessage => {
      if (r.role === 'user') return { role: 'user', text: r.content.text };
      if (r.role === 'assistant')
        return { role: 'assistant', text: r.content.text ?? '', toolCalls: r.content.toolCalls ?? [] };
      return { role: 'tool', toolCallId: r.content.toolCallId, name: r.content.name, result: r.content.result };
    });
  }

  // ---------------------------------------------------------------- 구독

  /**
   * afterSeq 다음 이벤트부터 종료 이벤트까지 차례로 돌려준다.
   * 실시간 구독을 먼저 걸고 DB를 읽어서, 그 사이에 나온 이벤트도 놓치지 않는다(seq로 중복 제거).
   * 이 프로세스에서 돌지 않는 턴(이미 끝났거나 다른 인스턴스)은 DB를 짧게 폴링한다.
   */
  async *events(turnId: string, afterSeq: number, signal: AbortSignal): AsyncIterable<TurnEvent> {
    await this.getTurn(turnId);
    const queue: TurnEvent[] = [];
    let wake: (() => void) | undefined;
    const unlisten = this.hub.listen(turnId, (ev) => {
      queue.push(ev);
      wake?.();
    });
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
          await new Promise((r) => setTimeout(r, 300));
          for (const ev of await replay()) {
            last = ev.seq;
            yield ev;
            if (TERMINAL_EVENTS.has(ev.type)) return;
          }
        }
      }
    } finally {
      unlisten?.();
      signal.removeEventListener('abort', onAbort);
    }
  }
}
