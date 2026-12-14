import { Logger } from '@nestjs/common';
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

describe('HTTP 접근 로그', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  let spy: jest.SpyInstance;
  const lines = () =>
    [...spy.mock.calls, ...(errSpy?.mock.calls ?? [])]
      .map(([m]) => m as Record<string, any>)
      .filter((m) => m && typeof m === 'object' && m.event === 'http_request');
  let errSpy: jest.SpyInstance | undefined;

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '5', HOLD_SWEEP_INTERVAL_MS: '0' });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
    spy = jest.spyOn(Logger.prototype, 'log');
    errSpy = jest.spyOn(Logger.prototype, 'error');
  });
  afterAll(async () => {
    spy.mockRestore();
    errSpy?.mockRestore();
    await ctx.close();
  });
  async function lineFor(requestId: string) {
    for (let i = 0; i < 100; i++) {
      const l = lines().find((m) => m.requestId === requestId);
      if (l) return l;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no access log for ${requestId}`);
  }

  it('요청마다 요청 ID·라우트 패턴·상태·시간을 한 줄로 남기고, ID·토큰·고객 말은 남기지 않는다', async () => {
    const created = await fetch(`${base}/conversations`, { method: 'POST', headers: { 'x-request-id': 'req-create-1' } });
    expect(created.headers.get('x-request-id')).toBe('req-create-1');
    const { id: conv, token } = (await created.json()) as { id: string; token: string };
    expect(await lineFor('req-create-1')).toMatchObject({ method: 'POST', route: '/conversations', status: 201, aborted: false });

    const r = await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '집이 너무 엉망이에요' }, { authorization: `Bearer ${token}`, 'x-request-id': 'req-turn-1' }),
    );
    const turnLine = await lineFor('req-turn-1');
    expect(turnLine).toMatchObject({
      route: '/conversations/:id/turns',
      status: 200,
      aborted: false,
      turnId: r.headers.get('x-turn-id'),
    });
    expect(turnLine.durationMs).toBeGreaterThanOrEqual(0);
    const text = JSON.stringify(lines());
    expect(text).not.toContain(conv);
    expect(text).not.toContain(token);
    expect(text).not.toContain('엉망');

    const missing = await fetch(`${base}/bookings/00000000-0000-4000-8000-000000000000/confirm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-request-id': 'req-404' },
    });
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(await lineFor('req-404')).toMatchObject({ route: '/bookings/:id/confirm', status: missing.status });

    const body = await (await fetch(`${base}/metrics`)).text();
    expect(body).toMatch(/chat_http_request_duration_seconds_count\{[^}]*route="\/conversations\/:id\/turns"[^}]*\} \d+/);
  });

  it('안전하지 않은 X-Request-Id는 버리고 새로 만든다. /health는 남기지 않는다', async () => {
    const res = await fetch(`${base}/conversations`, { method: 'POST', headers: { 'x-request-id': 'bad id<script>' } });
    const id = res.headers.get('x-request-id')!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await lineFor(id);
    const before = lines().length;
    await fetch(`${base}/health`, { headers: { 'x-request-id': 'req-health' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(lines().slice(before).find((m) => m.requestId === 'req-health')).toBeUndefined();
  });

  it('고객이 스트림 도중 끊으면 aborted로 남는다', async () => {
    const { id: conv, token } = (await (await fetch(`${base}/conversations`, { method: 'POST' })).json()) as any;
    await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '[[slow]] 길게 말해 주세요' }, { authorization: `Bearer ${token}`, 'x-request-id': 'req-cut' }),
      (ev) => ev.event === 'text_delta',
    );
    expect(await lineFor('req-cut')).toMatchObject({ route: '/conversations/:id/turns', aborted: true });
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
