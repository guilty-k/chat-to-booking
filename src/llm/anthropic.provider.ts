import Anthropic from '@anthropic-ai/sdk';
import { LlmEvent, LlmMessage, LlmProvider, LlmRequest, ProviderError } from './types';

/**
 * Claude Messages API 공급자. ANTHROPIC_API_KEY가 있을 때만 쓴다.
 * 재시도는 바깥(ModelCaller)이 정하므로 SDK 자체 재시도는 끈다(maxRetries: 0).
 *
 * 실제 API로 호출해 본 적은 없다(README "확인하지 못한 것").
 */
export class AnthropicProvider implements LlmProvider {
  private readonly client: Anthropic;

  constructor(
    readonly name = 'anthropic',
    private readonly model = process.env.ANTHROPIC_MODEL ?? 'claude-opus-5-5',
  ) {
    this.client = new Anthropic({ maxRetries: 0 });
  }

  async *stream(req: LlmRequest): AsyncIterable<LlmEvent> {
    try {
      const stream = this.client.beta.messages.stream(
        {
          model: this.model,
          max_tokens: 4096,
          system: req.system,
          // 정책상 거절되면 서버가 기본 대체 모델로 같은 요청을 다시 돌린다.
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
          })),
          messages: toApiMessages(req.messages),
        },
        { signal: req.signal },
      );
      for await (const ev of stream) {
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          yield { type: 'text', text: ev.delta.text };
        }
      }
      const final = await stream.finalMessage();
      if (final.stop_reason === 'refusal') {
        throw new ProviderError('bad_request', 'model refused', false);
      }
      const hasToolUse = final.content.some((b) => b.type === 'tool_use');
      if (final.stop_reason === 'max_tokens' && hasToolUse) {
        // 잘린 tool 입력은 실행하지 않는다.
        throw new ProviderError('bad_request', 'tool input truncated (max_tokens)', false);
      }
      for (const block of final.content) {
        if (block.type === 'tool_use') {
          yield {
            type: 'tool_call',
            call: { id: block.id, name: block.name, args: (block.input ?? {}) as Record<string, unknown> },
          };
        }
      }
      yield { type: 'end' };
    } catch (err) {
      throw mapError(err);
    }
  }
}

export function mapError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.APIUserAbortError) return new ProviderError('aborted', 'aborted', false);
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError('timeout', err.message, true);
  if (err instanceof Anthropic.RateLimitError) return new ProviderError('rate_limited', err.message, true);
  if (err instanceof Anthropic.APIConnectionError) return new ProviderError('unavailable', err.message, true);
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? 0;
    // 408·409·5xx(529 과부하 포함)는 다시 보내도 되는 오류, 나머지 4xx는 요청 자체의 문제다.
    const retryable = status === 408 || status === 409 || status >= 500;
    return new ProviderError(retryable ? 'unavailable' : 'bad_request', `HTTP ${status}: ${err.message}`, retryable);
  }
  return new ProviderError('unavailable', String(err), true);
}

/** 저장된 대화 기록을 Messages API 형식으로. tool 결과는 user 턴의 tool_result 블록이 된다. */
export function toApiMessages(messages: LlmMessage[]): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      const content: Anthropic.Beta.BetaContentBlockParam[] = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
      if (content.length) out.push({ role: 'assistant', content });
    } else {
      const block: Anthropic.Beta.BetaToolResultBlockParam = {
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: JSON.stringify(m.result),
      };
      // 병렬 tool 결과는 한 user 메시지에 모은다.
      const prev = out[out.length - 1];
      if (prev?.role === 'user' && Array.isArray(prev.content) && prev.content.every((b) => b.type === 'tool_result')) {
        (prev.content as Anthropic.Beta.BetaContentBlockParam[]).push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
    }
  }
  return out;
}
