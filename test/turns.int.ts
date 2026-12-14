import { LLM_PRIMARY, LlmMessage, LlmProvider } from '../src/llm/types';
import { toLlmMessage, TurnService } from '../src/turns/turn.service';
import { createTestApp } from './helpers';
import { post, readSse, text, tokenStore } from './sse-client';

describe('턴 스트리밍', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  let turns: TurnService;

  beforeAll(async () => {
    ctx = await createTestApp({
      FAKE_LLM_TOKEN_DELAY_MS: '5',
      TURN_IDLE_ABORT_MS: '400',
      LLM_RETRY_BASE_MS: '5',
    });
    await ctx.app.listen(0);
    base = await ctx.app.getUrl();
    base = base.replace('[::1]', 'localhost');
    turns = ctx.app.get(TurnService);
  });
  afterAll(async () => {
    await ctx.close();
  });

  const store = tokenStore();
  const auth = store.auth;
  const newConversation = () => store.create(base);

  async function settle(turnId: string) {
    await turns.running.get(turnId);
  }

  it('응답을 순서대로 스트리밍하고 종료 이벤트로 끝낸다', async () => {
    const conv = await newConversation();
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth()));
    expect(r.status).toBe(200);
    const types = r.events.map((e) => e.event);
    expect(types[0]).toBe('turn_started');
    expect(types.at(-1)).toBe('turn_completed');
    expect(r.events.map((e) => e.id)).toEqual(r.events.map((_, i) => i + 1));
    expect(text(r.events).length).toBeGreaterThan(0);

    const turnId = r.headers.get('x-turn-id')!;
    const turn = (await (await fetch(`${base}/turns/${turnId}`, { headers: auth() })).json()) as any;
    expect(turn.status).toBe('completed');
  });

  it('같은 Idempotency-Key로 다시 보내면 모델을 다시 부르지 않고 같은 턴을 재생한다', async () => {
    const conv = await newConversation();
    const headers = { 'idempotency-key': 'k-1' };
    const first = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '첫 질문' }, { ...headers, ...auth() }));
    const second = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '첫 질문' }, { ...headers, ...auth() }));
    expect(second.headers.get('x-turn-id')).toBe(first.headers.get('x-turn-id'));
    expect(second.headers.get('x-idempotent-replay')).toBe('true');
    expect(second.events).toEqual(first.events);

    const msgs = (await (await fetch(`${base}/conversations/${conv}/messages`, { headers: auth() })).json()) as any;
    expect(msgs.filter((m: { role: string }) => m.role === 'user')).toHaveLength(1);
  });

  it('같은 Idempotency-Key에 다른 메시지가 오면 422이고, 새 턴도 재생도 하지 않는다', async () => {
    const conv = await newConversation();
    const headers = { 'idempotency-key': 'k-reuse' };
    const first = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '첫 질문' }, { ...headers, ...auth() }));
    expect(first.events.at(-1)!.event).toBe('turn_completed');
    const res = await fetch(`${base}/conversations/${conv}/turns`, post({ message: '다른 질문' }, { ...headers, ...auth() }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'idempotency_key_reused' });
    const msgs = (await (await fetch(`${base}/conversations/${conv}/messages`, { headers: auth() })).json()) as any[];
    expect(msgs.filter((m) => m.role === 'user').map((m) => m.content.text)).toEqual(['첫 질문']);
  });

  it('끊긴 스트림을 Last-Event-ID로 이어받으면 빠짐도 중복도 없다', async () => {
    const conv = await newConversation();
    const cut = await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '[[slow]] 긴 응답을 주세요' }, auth()),
      (ev) => ev.id === 3,
    );
    const turnId = cut.headers.get('x-turn-id')!;
    const rest = await readSse(`${base}/turns/${turnId}/events`, {
      headers: { 'last-event-id': '3', ...auth() },
    });
    const ids = [...cut.events, ...rest.events].map((e) => e.id);
    expect(ids).toEqual(ids.map((_, i) => i + 1));
    expect(rest.events.at(-1)!.event).toBe('turn_completed');
  });

  it('구독자가 모두 끊긴 채 시간이 지나면 모델 호출을 멈추고 cancelled(client_gone)로 닫는다', async () => {
    const conv = await newConversation();
    const cut = await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '[[hang]] 대답이 오래 걸리는 질문' }, auth()),
      (ev) => ev.event === 'turn_started',
    );
    const turnId = cut.headers.get('x-turn-id')!;
    await settle(turnId);
    const turn = (await (await fetch(`${base}/turns/${turnId}`, { headers: auth() })).json()) as any;
    expect(turn).toMatchObject({ status: 'cancelled', error_code: 'client_gone' });
  });

  it('잠깐 끊겼다가 idle 시간 안에 다시 붙으면 턴은 계속된다', async () => {
    const conv = await newConversation();
    const cut = await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '[[slow]] 잠깐 끊겼다 붙기' }, auth()),
      (ev) => ev.id === 2,
    );
    const turnId = cut.headers.get('x-turn-id')!;
    const rest = await readSse(`${base}/turns/${turnId}/events?after=2`, { headers: auth() });
    expect(rest.events.at(-1)!.event).toBe('turn_completed');
  });

  it('사용자가 취소하면 cancelled(user_cancel)로 닫고 본 만큼의 응답은 partial로 남긴다', async () => {
    const conv = await newConversation();
    const cut = await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '[[slow]] 취소할 질문' }, auth()),
      (_ev, all) => all.filter((e) => e.event === 'text_delta').length === 2,
    );
    const turnId = cut.headers.get('x-turn-id')!;
    const res = await fetch(`${base}/turns/${turnId}/cancel`, { method: 'POST', headers: auth() });
    expect(res.status).toBe(202);
    const rest = await readSse(`${base}/turns/${turnId}/events?after=${cut.events.at(-1)!.id}`, { headers: auth() });
    expect(rest.events.at(-1)).toMatchObject({ event: 'turn_cancelled', data: { code: 'user_cancel' } });

    const msgs = (await (await fetch(`${base}/conversations/${conv}/messages`, { headers: auth() })).json()) as any;
    const partial = msgs.find((m: { role: string }) => m.role === 'assistant');
    expect(partial.content.partial).toBe(true);
    expect(partial.content.text.length).toBeGreaterThan(0);
    // 기록에 남긴 글자와 스트림에 나간 글자가 같다.
    const whole = await readSse(`${base}/turns/${turnId}/events`, { headers: auth() });
    expect(text(whole.events)).toBe(partial.content.text);

    const again = await fetch(`${base}/turns/${turnId}/cancel`, { method: 'POST', headers: auth() });
    expect(again.status).toBe(409);
  });

  it('진행 중인 턴이 있으면 같은 대화의 새 턴은 409', async () => {
    const conv = await newConversation();
    const first = await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '[[slow]] 오래 걸리는 질문' }, auth()),
      (ev) => ev.event === 'turn_started',
    );
    const second = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '또 질문' }, auth()));
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('turn_in_progress');
    const turnId = first.headers.get('x-turn-id')!;
    await fetch(`${base}/turns/${turnId}/cancel`, { method: 'POST', headers: auth() });
    await settle(turnId);
  });

  it('기본 공급자가 출력 전에 계속 실패하면 재시도 후 보조 공급자로 응답을 끝낸다', async () => {
    const conv = await newConversation();
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '[[fail:503]] 안녕하세요' }, auth()));
    const failures = r.events.filter((e) => e.event === 'attempt_failed').map((e) => e.data.next);
    expect(failures).toEqual(['retry', 'fallback']);
    expect(r.events.at(-1)!.event).toBe('turn_completed');
    const turn = (await (await fetch(`${base}/turns/${r.headers.get('x-turn-id')}`, { headers: auth() })).json()) as any;
    expect(turn.provider).toBe('fake-fallback');
  });

  it('출력 뒤 실패는 재시도하지 않고 failed로 닫으며 본 만큼은 partial로 남긴다', async () => {
    const conv = await newConversation();
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '[[midfail]] 안녕하세요' }, auth()));
    expect(r.events.at(-1)).toMatchObject({ event: 'turn_failed', data: { code: 'unavailable' } });
    expect(r.events.filter((e) => e.event === 'attempt_failed').map((e) => e.data.next)).toEqual(['give_up']);
    const msgs = (await (await fetch(`${base}/conversations/${conv}/messages`, { headers: auth() })).json()) as any;
    expect(msgs.at(-1).content).toMatchObject({ partial: true });
  });

  it('빠르게 나오는 글자는 묶어서 저장하고, 이어 붙이면 기록된 응답과 같다', async () => {
    const conv = await newConversation();
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '집이 너무 엉망이에요' }, auth()));
    expect(r.events.at(-1)!.event).toBe('turn_completed');
    const msgs = (await (await fetch(`${base}/conversations/${conv}/messages`, { headers: auth() })).json()) as any[];
    const recorded = msgs.filter((m) => m.role === 'assistant').map((m) => m.content.text).join('');
    expect(text(r.events)).toBe(recorded);
    // 조각은 6글자씩, 간격 5ms, 창 40ms다. text_delta 행은 조각 수(글자 수/6)의 절반보다 적어야 한다.
    const deltas = r.events.filter((e) => e.event === 'text_delta');
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.length).toBeLessThan(recorded.length / 12);
    // 글자 묶음이 tool_call보다 뒤로 밀리지 않는다: tool_call 앞의 글자는 tool_call보다 seq가 작다.
    const firstTool = r.events.findIndex((e) => e.event === 'tool_call');
    const before = text(r.events.slice(0, firstTool));
    expect(recorded.startsWith(before)).toBe(true);
  });

  it('모델이 글자를 내다 멈춰도 이미 받은 글자는 창이 지나면 나간다', async () => {
    const conv = await newConversation();
    const t0 = Date.now();
    const cut = await readSse(
      `${base}/conversations/${conv}/turns`,
      post({ message: '[[stall]] 중간에 멈추는 응답' }, auth()),
      (ev) => ev.event === 'text_delta',
    );
    // 멈춘 모델의 다음 이벤트(60초 뒤)를 기다리지 않고 나와야 한다.
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(text(cut.events).length).toBeGreaterThan(0);
    const turnId = cut.headers.get('x-turn-id')!;
    await fetch(`${base}/turns/${turnId}/cancel`, { method: 'POST', headers: auth() });
    await settle(turnId);
  });
  it('한 턴에서 대화 기록은 한 번만 읽고, 모델 호출마다 넘기는 기록은 DB에 쌓인 기록과 같다', async () => {
    const conv = await newConversation();
    const primary = ctx.app.get<LlmProvider>(LLM_PRIMARY);
    const calls: LlmMessage[][] = [];
    const orig = primary.stream.bind(primary);
    const streamSpy = jest.spyOn(primary, 'stream').mockImplementation((req) => {
      calls.push(JSON.parse(JSON.stringify(req.messages)));
      return orig(req);
    });
    const querySpy = jest.spyOn(ctx.db, 'query');
    const historyReads = () =>
      querySpy.mock.calls.filter(([sql]) => /FROM messages m WHERE m.conversation_id/.test(String(sql))).length;
    const dbHistory = async () =>
      (
        await ctx.db.query<{ role: string; content: Record<string, any> }>(
          'SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY id',
          [conv],
        )
      ).map((r) => toLlmMessage(r.role, r.content));

    try {
      // 1턴: 서비스 검색 → 빈 시간 조회 → 안내(모델 호출 3번). 2턴: 자리 잡기 → 안내(2번).
      for (const [message, expectedCalls] of [
        ['집이 너무 엉망이에요', 3],
        ['내일 10시, 종로구 율곡로 1', 2],
      ] as const) {
        calls.length = 0;
        querySpy.mockClear();
        const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth()));
        expect(r.events.at(-1)!.event).toBe('turn_completed');
        await settle(r.headers.get('x-turn-id')!);

        expect(calls).toHaveLength(expectedCalls);
        expect(historyReads()).toBe(1);
        const stored = await dbHistory();
        for (const sent of calls) expect(sent).toEqual(stored.slice(0, sent.length));
        // 호출마다 직전 assistant·tool 메시지가 붙어 길어진다.
        for (let i = 1; i < calls.length; i++) expect(calls[i].length).toBeGreaterThan(calls[i - 1].length);
      }
      expect(calls.at(-1)!.some((m) => m.role === 'tool' && m.name === 'hold_booking')).toBe(true);
    } finally {
      streamSpy.mockRestore();
      querySpy.mockRestore();
    }
  });
});
