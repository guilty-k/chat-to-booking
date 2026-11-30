/** 공급자에 넘기는 대화 기록. DB의 messages 행을 그대로 옮긴 모양이다. */
export type LlmMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; result: unknown };

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema */
  inputSchema: Record<string, unknown>;
}

/** 공급자가 내보내는 이벤트. text는 조각(delta)이고 tool_call은 인자가 다 모인 뒤 한 번 나온다. */
export type LlmEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'end' };

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
}

export interface LlmProvider {
  readonly name: string;
  stream(req: LlmRequest): AsyncIterable<LlmEvent>;
}

/**
 * 공급자 오류. retryable은 "같은 요청을 다시 보내도 되는 일시 오류"(429, 5xx, timeout)일 때만 true.
 */
export class ProviderError extends Error {
  constructor(
    readonly code: 'rate_limited' | 'unavailable' | 'timeout' | 'bad_request' | 'aborted',
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export const LLM_PRIMARY = Symbol('LLM_PRIMARY');
export const LLM_FALLBACK = Symbol('LLM_FALLBACK');
