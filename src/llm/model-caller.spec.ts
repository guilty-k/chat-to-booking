import { toApiMessages } from './anthropic.provider';
import { FakeLlmProvider } from './fake.provider';
import { backoff, CallerEvent, ModelCaller } from './model-caller';
import { LlmEvent, LlmProvider, ProviderError } from './types';

function caller(primary?: LlmProvider, fallback?: LlmProvider) {
  const c = new ModelCaller(
    primary ?? new FakeLlmProvider('p', 1, true),
    fallback ?? new FakeLlmProvider('f', 1, false),
  );
  c.policy = { attemptsPerProvider: 2, firstTokenTimeoutMs: 80, idleTimeoutMs: 80, retryBaseMs: 1, retryMaxMs: 5 };
  return c;
}

const req = (text: string, signal = new AbortController().signal) => ({
  system: '',
  messages: [{ role: 'user' as const, text }],
  tools: [],
  signal,
});

async function run(c: ModelCaller, text: string, signal?: AbortSignal) {
  const events: CallerEvent[] = [];
  let error: ProviderError | undefined;
  try {
    for await (const ev of c.stream(req(text, signal))) events.push(ev);
  } catch (err) {
    error = err as ProviderError;
  }
  const failures = events.filter((e) => e.type === 'attempt_failed') as Array<Extract<CallerEvent, { type: 'attempt_failed' }>>;
  const providers = events.filter((e) => e.type === 'provider').map((e) => (e as { name: string }).name);
  return { events, error, failures, providers, ended: events.at(-1)?.type === 'end' };
}

describe('ModelCaller', () => {
  it('일시 오류 한 번이면 같은 공급자로 재시도해 끝낸다', async () => {
    const r = await run(caller(), '[[fail:503x1]] 안녕');
    expect(r.ended).toBe(true);
    expect(r.providers).toEqual(['p', 'p']);
    expect(r.failures.map((f) => f.next)).toEqual(['retry']);
  });

  it('기본 공급자가 계속 실패하면 시도 횟수를 다 쓴 뒤 보조 공급자로 넘긴다', async () => {
    const r = await run(caller(), '[[fail:503]] 안녕');
    expect(r.ended).toBe(true);
    expect(r.providers).toEqual(['p', 'p', 'f']);
    expect(r.failures.map((f) => f.next)).toEqual(['retry', 'fallback']);
  });

  it('모두 실패하면 마지막 오류로 포기한다', async () => {
    const r = await run(caller(), '[[fail-all:503]] 안녕');
    expect(r.error).toMatchObject({ code: 'unavailable' });
    expect(r.failures.map((f) => f.next)).toEqual(['retry', 'fallback', 'retry', 'give_up']);
  });

  it('첫 토큰이 오지 않으면 timeout으로 끊고 재시도·전환한다', async () => {
    const r = await run(caller(), '[[hang]] 안녕');
    expect(r.ended).toBe(true);
    expect(r.failures.map((f) => [f.code, f.next])).toEqual([
      ['timeout', 'retry'],
      ['timeout', 'fallback'],
    ]);
  });

  it('출력이 나간 뒤의 실패는 재시도하지 않는다(같은 말이 두 번 나가지 않게)', async () => {
    const stall = await run(caller(), '[[stall]] 길게 대답해 주세요');
    expect(stall.error).toMatchObject({ code: 'timeout' });
    expect(stall.failures.map((f) => f.next)).toEqual(['give_up']);
    expect(stall.events.filter((e) => e.type === 'text').length).toBe(3);

    const mid = await run(caller(), '[[midfail]] 길게 대답해 주세요');
    expect(mid.error).toMatchObject({ code: 'unavailable' });
    expect(mid.failures.map((f) => f.next)).toEqual(['give_up']);
  });

  it('재시도하면 안 되는 오류는 바로 포기한다', async () => {
    const bad: LlmProvider = {
      name: 'bad',
      // eslint-disable-next-line require-yield
      async *stream(): AsyncIterable<LlmEvent> {
        throw new ProviderError('bad_request', 'HTTP 400', false);
      },
    };
    const r = await run(caller(bad), '안녕');
    expect(r.error).toMatchObject({ code: 'bad_request' });
    expect(r.providers).toEqual(['bad']);
  });

  it('고객 취소는 재시도하지 않고 aborted로 끝난다', async () => {
    const ac = new AbortController();
    const c = caller();
    c.policy.firstTokenTimeoutMs = 5_000;
    setTimeout(() => ac.abort('user_cancel'), 20);
    const r = await run(c, '[[hang]] 안녕', ac.signal);
    expect(r.error).toMatchObject({ code: 'aborted' });
    expect(r.failures).toHaveLength(0);
  });

  it('백오프는 상한 안의 지수 + jitter', () => {
    expect(backoff(1, 100, 1000, () => 0.999)).toBe(99);
    expect(backoff(4, 100, 1000, () => 0.999)).toBe(799);
    expect(backoff(10, 100, 1000, () => 0.999)).toBe(999);
    expect(backoff(3, 100, 1000, () => 0)).toBe(0);
  });
});

describe('toApiMessages', () => {
  it('tool 호출과 결과를 tool_use / tool_result 블록으로 옮기고 병렬 결과는 한 메시지에 모은다', () => {
    const out = toApiMessages([
      { role: 'user', text: '집이 엉망이에요' },
      {
        role: 'assistant',
        text: '찾아볼게요',
        toolCalls: [
          { id: 'a', name: 'search_services', args: { query: 'x' } },
          { id: 'b', name: 'list_slots', args: { serviceId: 'y' } },
        ],
      },
      { role: 'tool', toolCallId: 'a', name: 'search_services', result: { services: [] } },
      { role: 'tool', toolCallId: 'b', name: 'list_slots', result: { slots: [] } },
    ]);
    expect(out).toHaveLength(3);
    expect(out[1].content).toHaveLength(3);
    expect((out[2].content as Array<{ type: string }>).map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
  });
});
