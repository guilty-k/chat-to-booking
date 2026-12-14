import { customerMessage } from '../src/llm/customer-message';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

/** LLM 공급자 장애마다 턴이 어떻게 닫히고 고객이 무엇을 받는지(가짜 LLM 표식). */
describe('LLM 공급자 장애 경로', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  const store = tokenStore();
  const auth = store.auth;

  beforeAll(async () => {
    ctx = await createTestApp({
      FAKE_LLM_TOKEN_DELAY_MS: '5',
      LLM_RETRY_BASE_MS: '5',
      LLM_FIRST_TOKEN_TIMEOUT_MS: '300',
      LLM_IDLE_TIMEOUT_MS: '300',
    });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    await ctx.close();
  });

  async function run(message: string) {
    const conv = await store.create(base);
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth(conv)));
    const turnId = r.headers.get('x-turn-id')!;
    const attempts = r.events.filter((e) => e.event === 'attempt_failed');
    const turn = (await (await fetch(`${base}/turns/${turnId}`, { headers: auth(conv) })).json()) as any;
    return { conv, turnId, events: r.events, attempts, last: r.events.at(-1)!, turn };
  }

  /** 고객에게 가는 이벤트·조회 결과에 공급자 오류 원문이 없다. */
  function expectNoRawError(events: SseEvent[], turn: unknown) {
    const visible = JSON.stringify(events) + JSON.stringify(turn);
    expect(visible).not.toMatch(/HTTP \d{3}|request_id|timeout after/);
  }

  it.each([
    ['429 한도 초과', '[[fail:429x1]] 안녕하세요', 'rate_limited'],
    ['529 과부하', '[[fail:529x1]] 안녕하세요', 'unavailable'],
  ])('%s 한 번이면 같은 공급자로 재시도해 끝낸다', async (_n, message, code) => {
    const r = await run(message);
    // x1은 모델 호출마다 한 번이다(가짜 LLM이 tool을 부르면 같은 턴에 호출이 두 번 이상).
    expect(r.attempts.length).toBeGreaterThan(0);
    expect(r.attempts.every((e) => e.data.code === code && e.data.next === 'retry')).toBe(true);
    expect(r.last.event).toBe('turn_completed');
    expect(r.turn.provider).toBe('fake-primary');
    expectNoRawError(r.events, r.turn);
  });

  it('529가 계속되면 재시도 뒤 보조 공급자로 넘어가 끝낸다', async () => {
    const r = await run('[[fail:529]] 안녕하세요');
    expect(r.attempts.map((e) => e.data.next)).toEqual(['retry', 'fallback']);
    expect(r.last.event).toBe('turn_completed');
    expect(r.turn.provider).toBe('fake-fallback');
  });

  it('첫 토큰이 오지 않으면 시간 초과로 끊고 재시도·전환해 끝낸다', async () => {
    const r = await run('[[hang]] 안녕하세요');
    expect(r.attempts.map((e) => [e.data.code, e.data.next])).toEqual([
      ['timeout', 'retry'],
      ['timeout', 'fallback'],
    ]);
    expect(r.last.event).toBe('turn_completed');
    expectNoRawError(r.events, r.turn);
  });

  it('출력 도중 멈추면 재시도하지 않고 timeout으로 닫으며, 고객은 정한 문장과 본 만큼의 응답을 받는다', async () => {
    const r = await run('[[stall]] 안녕하세요');
    expect(r.attempts.map((e) => [e.data.code, e.data.next])).toEqual([['timeout', 'give_up']]);
    expect(r.last).toEqual(expect.objectContaining({ event: 'turn_failed', data: { code: 'timeout', message: customerMessage('timeout') } }));
    expect(r.turn).toMatchObject({ status: 'failed', error_code: 'timeout', error_message: customerMessage('timeout') });
    const msgs = (await (await fetch(`${base}/conversations/${r.conv}/messages`, { headers: auth(r.conv) })).json()) as any[];
    expect(msgs.at(-1).content).toMatchObject({ partial: true });
    expectNoRawError(r.events, r.turn);
  });

  it('400 같은 요청 오류는 재시도도 전환도 하지 않고 바로 닫는다', async () => {
    const r = await run('[[fail:400]] 안녕하세요');
    expect(r.attempts.map((e) => [e.data.code, e.data.next])).toEqual([['bad_request', 'give_up']]);
    expect(r.last).toMatchObject({ event: 'turn_failed', data: { code: 'bad_request', message: customerMessage('bad_request') } });
  });

  it('모든 공급자가 실패하면 failed로 닫고, 원문은 DB와 로그에만 남는다', async () => {
    const r = await run('[[fail-all:529]] 안녕하세요');
    expect(r.attempts.map((e) => e.data.next)).toEqual(['retry', 'fallback', 'retry', 'give_up']);
    expect(r.last).toMatchObject({ event: 'turn_failed', data: { code: 'unavailable', message: customerMessage('unavailable') } });
    expectNoRawError(r.events, r.turn);
    const raw = await ctx.db.query<{ error_message: string }>('SELECT error_message FROM turns WHERE id = $1', [r.turnId]);
    expect(raw[0].error_message).toMatch(/HTTP 529/);
  });

  it('tool을 실행한 뒤 모델 호출이 실패해 보조 공급자로 넘어가도 tool은 한 번씩만 실행된다', async () => {
    const r = await run('[[fail-after-tool:529]] 집이 너무 엉망이에요');
    expect(r.attempts.map((e) => e.data.next)).toEqual(expect.arrayContaining(['retry', 'fallback']));
    expect(r.last.event).toBe('turn_completed');
    const calls = r.events.filter((e) => e.event === 'tool_call').map((e) => e.data.id);
    const results = r.events.filter((e) => e.event === 'tool_result');
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls).size).toBe(calls.length);
    expect(results.map((e) => e.data.id).sort()).toEqual([...calls].sort());
    expect(results.every((e) => !e.data.replayed)).toBe(true);
    const runs = await ctx.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tool_executions WHERE conversation_id = $1 GROUP BY tool_call_id`,
      [r.conv],
    );
    expect(runs.map((x) => x.n)).toEqual(calls.map(() => 1));
  });
});
