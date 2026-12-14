import { Injectable, Logger, Optional } from '@nestjs/common';
import { PoolClient } from 'pg';
import { DbService } from '../db/db.service';
import { ToolCall, ToolSpec } from '../llm/types';
import { MetricsService } from '../observability/metrics.service';

export interface ToolContext {
  conversationId: string;
  turnId: string;
  /** 이 tool call의 ID. 외부로 나가는 요청의 멱등성 키를 만들 때 쓴다. */
  toolCallId?: string;
}

export interface Tool {
  spec: ToolSpec;
  /** client는 실행 기록과 같은 트랜잭션이다. 부수 효과는 반드시 이 client로 쓴다. */
  run(args: Record<string, unknown>, ctx: ToolContext, client: PoolClient): Promise<unknown>;
}

export interface ToolOutcome {
  status: 'succeeded' | 'failed';
  result: unknown;
  /** 같은 tool call을 이미 실행한 기록을 돌려준 경우 true */
  replayed: boolean;
}

/** tool이 고객에게 보여 줄 수 있는 실패. 그 밖의 예외는 내부 오류로 감춘다. */
export class ToolInputError extends Error {}

/**
 * LLM이 부를 수 있는 tool 목록과 실행.
 *
 * 같은 tool call(대화 ID + tool call ID)은 한 번만 실행한다. 모델 재시도·턴 재생으로 같은 tool call이
 * 다시 와도 저장된 결과를 돌려준다. 실행 기록과 부수 효과를 한 트랜잭션으로 쓰므로
 * "예약은 됐는데 기록이 없다"거나 그 반대인 상태가 생기지 않는다.
 *
 * 예약 확정·결제 tool은 일부러 두지 않는다. 그 단계는 고객이 직접 API를 호출해야 한다.
 */
@Injectable()
export class ToolRegistry {
  protected readonly tools = new Map<string, Tool>();
  private readonly log = new Logger(ToolRegistry.name);

  constructor(
    private readonly db: DbService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  register(tool: Tool): void {
    this.tools.set(tool.spec.name, tool);
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec);
  }

  /**
   * 실행하고, 커밋된 뒤에 지표와 한 줄 로그를 남긴다(롤백된 실행은 세지 않는다).
   * record는 새로 실행한 경우에 같은 트랜잭션 안에서 불린다. 턴은 여기서 tool 결과 메시지를 써서,
   * "부수 효과는 커밋됐는데 대화 기록에는 결과가 없다"는 상태가 생기지 않게 한다.
   */
  async execute(
    call: ToolCall,
    ctx: ToolContext,
    record?: (client: PoolClient, outcome: ToolOutcome) => Promise<void>,
  ): Promise<ToolOutcome> {
    const started = Date.now();
    const outcome = await this.executeInTx(call, ctx, record);
    const durationMs = Date.now() - started;
    this.metrics?.toolExecutions.inc({ tool: call.name, status: outcome.status, replayed: String(outcome.replayed) });
    this.metrics?.toolDuration.observe({ tool: call.name }, durationMs / 1000);
    const error = (outcome.result as { error?: unknown } | null)?.error;
    this.log.log({
      event: 'tool_executed',
      tool: call.name,
      toolCallId: call.id,
      turnId: ctx.turnId,
      conversationId: ctx.conversationId,
      status: outcome.status,
      replayed: outcome.replayed,
      durationMs,
      ...(error ? { error } : {}),
    });
    return outcome;
  }

  private async executeInTx(
    call: ToolCall,
    ctx: ToolContext,
    record?: (client: PoolClient, outcome: ToolOutcome) => Promise<void>,
  ): Promise<ToolOutcome> {
    // 모델이 객체가 아닌 인자를 보내면 빈 객체로 본다(필수 인자 검사에서 invalid_argument가 된다).
    // jsonb는 NUL(\u0000)을 받지 않으므로, NUL이 든 인자는 기록에서 빼고 실행하지 않는다.
    const raw = call.args;
    const objectArgs = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const nulKey = Object.keys(objectArgs).find((k) => JSON.stringify(objectArgs[k] ?? null).includes('\\u0000') || k.includes('\u0000'));
    const args = nulKey === undefined ? objectArgs : (JSON.parse(JSON.stringify(objectArgs).replace(/\\u0000/g, '')) as Record<string, unknown>);
    return this.db.tx(async (c) => {
      // 같은 키로 동시에 들어오면 뒤쪽 INSERT는 앞 트랜잭션이 끝날 때까지 기다린 뒤 충돌로 끝난다.
      const inserted = await c.query(
        `INSERT INTO tool_executions (conversation_id, tool_call_id, turn_id, name, args, status)
         VALUES ($1, $2, $3, $4, $5, 'running')
         ON CONFLICT (conversation_id, tool_call_id) DO NOTHING`,
        [ctx.conversationId, call.id, ctx.turnId, call.name, args],
      );
      if (inserted.rowCount === 0) {
        const prev = await c.query<{ name: string; status: 'succeeded' | 'failed'; result: unknown }>(
          'SELECT name, status, result FROM tool_executions WHERE conversation_id = $1 AND tool_call_id = $2',
          [ctx.conversationId, call.id],
        );
        const row = prev.rows[0];
        if (row.name !== call.name) {
          return { status: 'failed', result: { error: 'tool_call_id_reused' }, replayed: true };
        }
        return { status: row.status, result: row.result, replayed: true };
      }

      const tool = this.tools.get(call.name);
      let status: 'succeeded' | 'failed';
      let result: unknown;
      if (!tool) {
        status = 'failed';
        result = { error: 'unknown_tool', name: call.name };
      } else if (nulKey !== undefined) {
        status = 'failed';
        result = { error: `invalid_argument:${nulKey.replace(/\u0000/g, '')}` };
      } else {
        await c.query('SAVEPOINT tool_run');
        try {
          result = await tool.run(args, { ...ctx, toolCallId: call.id }, c);
          status = 'succeeded';
          await c.query('RELEASE SAVEPOINT tool_run');
        } catch (err) {
          // 부수 효과는 되돌리고 실패 기록만 남긴다.
          await c.query('ROLLBACK TO SAVEPOINT tool_run');
          status = 'failed';
          result = {
            error: err instanceof ToolInputError ? err.message : 'tool_internal_error',
          };
        }
      }
      await c.query(
        `UPDATE tool_executions SET status = $3, result = $4, finished_at = now()
         WHERE conversation_id = $1 AND tool_call_id = $2`,
        [ctx.conversationId, call.id, status, JSON.stringify(result)],
      );
      const outcome: ToolOutcome = { status, result, replayed: false };
      await record?.(c, outcome);
      return outcome;
    });
  }
}
