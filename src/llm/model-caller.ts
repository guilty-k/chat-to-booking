import { Inject, Injectable } from '@nestjs/common';
import { LLM_FALLBACK, LLM_PRIMARY, LlmEvent, LlmProvider, LlmRequest, ProviderError } from './types';

/** 턴 실행기가 보는 모델 호출 결과. 공급자 이벤트에 재시도·전환 알림이 섞인다. */
export type CallerEvent =
  | LlmEvent
  | { type: 'provider'; name: string }
  | {
      type: 'attempt_failed';
      provider: string;
      code: string;
      message: string;
      next: 'retry' | 'fallback' | 'give_up';
      delayMs?: number;
    };

export interface CallerPolicy {
  /** 공급자 하나에 대한 최대 시도 횟수(첫 시도 포함) */
  attemptsPerProvider: number;
  /** 첫 출력(텍스트 조각이나 tool call)까지 기다리는 시간 */
  firstTokenTimeoutMs: number;
  /** 출력 사이 최대 공백 */
  idleTimeoutMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

export function policyFromEnv(): CallerPolicy {
  return {
    attemptsPerProvider: Number(process.env.LLM_ATTEMPTS_PER_PROVIDER ?? 2),
    firstTokenTimeoutMs: Number(process.env.LLM_FIRST_TOKEN_TIMEOUT_MS ?? 10_000),
    idleTimeoutMs: Number(process.env.LLM_IDLE_TIMEOUT_MS ?? 15_000),
    retryBaseMs: Number(process.env.LLM_RETRY_BASE_MS ?? 300),
    retryMaxMs: Number(process.env.LLM_RETRY_MAX_MS ?? 3_000),
  };
}

/**
 * 모델 호출의 실패 처리.
 *
 * - **출력 전 실패만 재시도한다.** 고객에게 한 글자라도 나간 뒤 다시 부르면 같은 문장이 두 번 나가거나
 *   다른 답으로 이어 붙는다. 그래서 출력 뒤 실패는 그대로 올려 턴을 failed로 닫는다(본 만큼은 partial로 저장).
 * - 재시도 대상은 retryable 오류(429, 408/409/5xx, 연결 오류, timeout)뿐이다. 400 같은 요청 오류는 바로 포기한다.
 * - 대기는 지수 백오프 + full jitter, 상한이 있다. 공급자별 시도 횟수를 다 쓰면 보조 공급자로 넘긴다.
 * - 고객 취소(부모 signal)는 재시도하지 않는다.
 * - timeout은 시도마다 자식 AbortController로 공급자 호출을 끊는다.
 */
@Injectable()
export class ModelCaller {
  private readonly providers: LlmProvider[];
  policy: CallerPolicy = policyFromEnv();

  constructor(
    @Inject(LLM_PRIMARY) primary: LlmProvider,
    @Inject(LLM_FALLBACK) fallback: LlmProvider,
  ) {
    this.providers = primary === fallback ? [primary] : [primary, fallback];
  }

  /**
   * startWith: 이 턴에서 이미 보조 공급자로 넘어갔다면 그 이름. 같은 턴의 다음 모델 호출(tool 결과 뒤)은
   * 실패한 기본 공급자를 다시 두드리지 않고 거기서 시작한다.
   */
  async *stream(req: LlmRequest, startWith?: string): AsyncIterable<CallerEvent> {
    const p = this.policy;
    let lastError: ProviderError | undefined;
    const start = Math.max(0, this.providers.findIndex((x) => x.name === startWith));

    for (let pi = start; pi < this.providers.length; pi++) {
      const provider = this.providers[pi];
      for (let attempt = 1; attempt <= p.attemptsPerProvider; attempt++) {
        if (req.signal.aborted) throw new ProviderError('aborted', 'aborted', false);
        yield { type: 'provider', name: provider.name };

        let emitted = false;
        try {
          for await (const ev of this.withTimeouts(provider, req)) {
            if (ev.type !== 'end') emitted = true;
            yield ev;
          }
          return;
        } catch (raw) {
          const err = raw instanceof ProviderError ? raw : new ProviderError('unavailable', String(raw), true);
          if (req.signal.aborted || err.code === 'aborted') throw new ProviderError('aborted', 'aborted', false);
          lastError = err;

          const canRetry = err.retryable && !emitted;
          const moreAttempts = attempt < p.attemptsPerProvider;
          const moreProviders = pi < this.providers.length - 1;
          const next: 'retry' | 'fallback' | 'give_up' = !canRetry
            ? 'give_up'
            : moreAttempts
              ? 'retry'
              : moreProviders
                ? 'fallback'
                : 'give_up';
          const delayMs = next === 'retry' ? backoff(attempt, p.retryBaseMs, p.retryMaxMs) : undefined;
          yield { type: 'attempt_failed', provider: provider.name, code: err.code, message: err.message, next, delayMs };

          if (next === 'give_up') throw err;
          if (next === 'fallback') break;
          await sleepUnlessAborted(delayMs!, req.signal);
        }
      }
    }
    throw lastError ?? new ProviderError('unavailable', 'no provider', false);
  }

  /** 공급자 스트림에 첫 토큰 timeout과 idle timeout을 씌운다. */
  private async *withTimeouts(provider: LlmProvider, req: LlmRequest): AsyncIterable<LlmEvent> {
    const child = new AbortController();
    const onParentAbort = () => child.abort(req.signal.reason);
    req.signal.addEventListener('abort', onParentAbort, { once: true });
    const it = provider.stream({ ...req, signal: child.signal })[Symbol.asyncIterator]();
    let first = true;
    try {
      for (;;) {
        const limit = first ? this.policy.firstTokenTimeoutMs : this.policy.idleTimeoutMs;
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            child.abort('timeout');
            reject(
              new ProviderError(
                'timeout',
                `${provider.name}: ${first ? 'first token' : 'idle'} timeout after ${limit}ms`,
                true,
              ),
            );
          }, limit);
        });
        let res: IteratorResult<LlmEvent>;
        try {
          res = await Promise.race([it.next(), timeout]);
        } finally {
          clearTimeout(timer);
        }
        if (res.done) return;
        first = false;
        yield res.value;
      }
    } finally {
      req.signal.removeEventListener('abort', onParentAbort);
      if (!child.signal.aborted) child.abort('done');
      // 끊긴 공급자 스트림이 남긴 거절을 삼킨다.
      void it.return?.(undefined)?.catch?.(() => undefined);
    }
  }
}

export function backoff(attempt: number, baseMs: number, maxMs: number, rand = Math.random): number {
  const cap = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.floor(rand() * cap);
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ProviderError('aborted', 'aborted', false));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ProviderError('aborted', 'aborted', false));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
