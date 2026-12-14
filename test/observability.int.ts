import { TurnService } from '../src/turns/turn.service';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

/** Prometheus 텍스트에서 이름과 라벨이 정확히 맞는 줄의 값을 읽는다. 없으면 undefined. */
function metric(body: string, name: string, labels: Record<string, string> = {}): number | undefined {
  const want = Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .sort()
    .join(',');
  for (const line of body.split('\n')) {
    const m = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (!m || m[1] !== name) continue;
    const got = (m[2] ?? '').split(/,(?=\w+=")/).filter(Boolean).sort().join(',');
    if (got === want) return Number(m[3]);
  }
  return undefined;
}

describe('구조화 로그와 지표', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  let turns: TurnService;

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '1', LLM_RETRY_BASE_MS: '5', HOLD_SWEEP_INTERVAL_MS: '0' });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
    turns = ctx.app.get(TurnService);
  });
  afterAll(async () => {
    await ctx.close();
  });

  const store = tokenStore();
  const auth = store.auth;
  const send = (conv: string, message: string) =>
    readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth(conv)));
  const scrape = async () => {
    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    return res.text();
  };

  it('턴이 끝나면 한 줄 로그를 남긴다(상태, 걸린 시간, 첫 글자, 모델 호출·tool·이벤트 수)', async () => {
    const spy = jest.spyOn((turns as unknown as { log: { log: (m: unknown) => void } }).log, 'log');
    try {
      const conv = await store.create(base);
      const r = await send(conv, '집이 너무 엉망이에요');
      const turnId = r.headers.get('x-turn-id')!;
      await turns.running.get(turnId);
      const line = spy.mock.calls.map(([m]) => m as Record<string, unknown>).find((m) => m.event === 'turn_finished' && m.turnId === turnId);
      expect(line).toMatchObject({
        conversationId: conv,
        instance: turns.instanceId,
        status: 'completed',
        code: null,
        modelCalls: 3,
        toolCalls: 2,
        events: r.events.length,
      });
      expect(line!.durationMs).toBeGreaterThan(0);
      expect(line!.firstTextMs).toBeGreaterThanOrEqual(0);
      expect(line!.firstTextMs as number).toBeLessThanOrEqual(line!.durationMs as number);
      // 고객이 쓴 내용은 로그에 싣지 않는다.
      expect(JSON.stringify(line)).not.toContain('엉망');
    } finally {
      spy.mockRestore();
    }
  });

  it('/metrics에 턴·이벤트·tool·공급자 실패·예약 지표가 쌓인다', async () => {
    const before = await scrape();
    const conv = await store.create(base);
    const ok = await send(conv, '집이 너무 엉망이에요');
    const slots = ok.events.find((e: SseEvent) => e.event === 'tool_result' && e.data.name === 'list_slots')!.data.result.slots;
    const hour = new Date(new Date(slots[0].startsAt).getTime() + 9 * 3600_000).getUTCHours();
    const hold = (await send(conv, `${hour}시로 할게요, 종로구 율곡로 6`)).events.find(
      (e: SseEvent) => e.event === 'tool_result' && e.data.name === 'hold_booking',
    )!.data.result;
    await fetch(`${base}/bookings/${hold.bookingId}/confirm`, { method: 'POST', headers: auth(conv) });
    const failing = await send(await store.create(base), '[[fail:503]] 욕실 곰팡이가 심해요');
    expect(failing.events.at(-1)!.event).toBe('turn_completed');
    await Promise.all([...turns.running.values()]);
    const after = await scrape();

    const delta = (name: string, labels: Record<string, string> = {}) =>
      (metric(after, name, labels) ?? 0) - (metric(before, name, labels) ?? 0);
    expect(delta('chat_turns_started_total')).toBe(3);
    expect(delta('chat_turns_finished_total', { status: 'completed', code: '' })).toBe(3);
    expect(delta('chat_turn_duration_seconds_count', { status: 'completed' })).toBe(3);
    expect(delta('chat_turn_first_text_seconds_count')).toBe(3);
    expect(delta('chat_turn_events_total', { type: 'turn_completed' })).toBe(3);
    expect(delta('chat_turn_events_total', { type: 'text_delta' })).toBeGreaterThan(0);
    expect(delta('chat_tool_executions_total', { tool: 'search_services', status: 'succeeded', replayed: 'false' })).toBe(2);
    expect(delta('chat_tool_executions_total', { tool: 'hold_booking', status: 'succeeded', replayed: 'false' })).toBe(1);
    expect(delta('chat_tool_duration_seconds_count', { tool: 'hold_booking' })).toBe(1);
    expect(delta('chat_llm_attempt_failures_total', { provider: 'fake-primary', code: 'unavailable', next: 'retry' })).toBeGreaterThan(0);
    expect(delta('chat_llm_attempt_failures_total', { provider: 'fake-primary', code: 'unavailable', next: 'fallback' })).toBe(1);
    expect(delta('chat_booking_actions_total', { action: 'confirm', result: 'confirmed' })).toBe(1);

    expect(metric(after, 'chat_turns_running')).toBe(0);
    expect(metric(after, 'chat_pg_listen_connected')).toBe(1);
    expect(metric(after, 'chat_db_pool_connections', { state: 'total' })).toBeGreaterThan(0);
    expect(metric(after, 'process_cpu_user_seconds_total')).toBeGreaterThan(0);
  });
});

describe('/metrics 토큰', () => {
  it('METRICS_TOKEN을 주면 토큰 없이는 401, 맞는 토큰이면 200', async () => {
    const ctx = await createTestApp({ METRICS_TOKEN: 'metrics-test-token-0123456789' });
    try {
      await ctx.app.listen(0);
      const base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
      expect((await fetch(`${base}/metrics`)).status).toBe(401);
      expect((await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
      const ok = await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer metrics-test-token-0123456789' } });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain('chat_turns_started_total');
    } finally {
      await ctx.close();
    }
  });
});
