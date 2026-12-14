import { Injectable, OnModuleInit } from '@nestjs/common';
import { Tool, ToolInputError, ToolRegistry } from '../tools/tool-registry';
import { ESTIMATE_REQUEST, OutboxService } from './outbox.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function str(args: Record<string, unknown>, key: string, max: number, optional = false): string {
  const v = args[key];
  if (optional && (v === undefined || v === '')) return '';
  if (typeof v !== 'string' || v.trim() === '' || v.length > max) throw new ToolInputError(`invalid_argument:${key}`);
  return v.trim();
}

/**
 * 외부 업체 API를 부르는 tool. 호출은 하지 않고 아웃박스에 요청을 남긴다.
 * tool 실행 기록과 아웃박스 행이 같은 트랜잭션이라, tool이 실패로 기록되면 요청도 없고
 * 같은 tool call이 다시 와도(모델 재시도·턴 재생) 요청은 하나다.
 */
@Injectable()
export class EstimateTools implements OnModuleInit {
  constructor(
    private readonly registry: ToolRegistry,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.requestEstimate);
    this.registry.register(this.checkEstimate);
  }

  readonly requestEstimate: Tool = {
    spec: {
      name: 'request_onsite_estimate',
      description:
        '협력 업체에 현장 방문 견적을 요청한다. 요청은 바로 접수되고 업체 전달은 뒤에서 이뤄진다. 결과는 check_estimate_request로 확인한다.',
      inputSchema: {
        type: 'object',
        properties: {
          serviceId: { type: 'string' },
          address: { type: 'string' },
          note: { type: 'string', description: '고객이 말한 상황 요약' },
        },
        required: ['serviceId', 'address'],
      },
    },
    run: async (args, ctx, c) => {
      const serviceId = str(args, 'serviceId', 200);
      const address = str(args, 'address', 200);
      const note = str(args, 'note', 1000, true);
      const svc = await c.query('SELECT 1 FROM services WHERE id = $1', [serviceId]);
      if (svc.rowCount === 0) throw new ToolInputError('unknown_service');
      const requestId = await this.outbox.enqueue(
        c,
        ESTIMATE_REQUEST,
        ctx.conversationId,
        `estimate:${ctx.conversationId}:${ctx.toolCallId}`,
        { serviceId, address, note },
      );
      return { status: 'queued', requestId };
    },
  };

  readonly checkEstimate: Tool = {
    spec: {
      name: 'check_estimate_request',
      description: '현장 견적 요청이 업체에 전달됐는지 확인한다.',
      inputSchema: {
        type: 'object',
        properties: { requestId: { type: 'string' } },
        required: ['requestId'],
      },
    },
    run: async (args, ctx, c) => {
      const requestId = str(args, 'requestId', 64);
      if (!UUID_RE.test(requestId)) throw new ToolInputError('unknown_request');
      const rows = await c.query<{ status: string; attempts: number; result: { reference?: string } | null }>(
        `SELECT status, attempts, result FROM outbox WHERE id = $1 AND conversation_id = $2 AND kind = $3`,
        [requestId, ctx.conversationId, ESTIMATE_REQUEST],
      );
      const r = rows.rows[0];
      if (!r) {
        // 끝나고 오래된 요청은 정리 작업이 아웃박스 행을 지웠을 수 있다. 결과 알림이 남아 있으면 그것으로 답한다.
        const n = await c.query<{ status: string; reference: string | null }>(
          `SELECT status, reference FROM notices WHERE request_id = $1 AND conversation_id = $2 ORDER BY id LIMIT 1`,
          [requestId, ctx.conversationId],
        );
        const notice = n.rows[0];
        if (!notice) throw new ToolInputError('unknown_request');
        return { requestId, status: notice.status, ...(notice.reference ? { reference: notice.reference } : {}), archived: true };
      }
      // 내부 오류 문구는 모델에 넘기지 않는다. 상태만 알려 준다.
      return {
        requestId,
        status: r.status,
        attempts: r.attempts,
        ...(r.result?.reference ? { reference: r.result.reference } : {}),
      };
    },
  };
}
