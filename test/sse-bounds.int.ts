import { createTestApp } from './helpers';
import { post, readSse, tokenStore } from './sse-client';

/** 이어받기(GET /turns/:id/events)의 경계. */
describe('SSE 구독 경계', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  const store = tokenStore();
  const auth = store.auth;

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '2', SSE_QUEUE_MAX: '4' });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    await ctx.close();
  });

  async function finishedTurn() {
    const conv = await store.create(base);
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth(conv)));
    return { conv, turnId: r.headers.get('x-turn-id')!, lastSeq: Math.max(...r.events.map((e) => Number(e.id))) };
  }
  /** 이어받기를 열고, 3초 안에 서버가 닫는지 본다. */
  async function resume(conv: string, turnId: string, lastEventId: string) {
    const started = Date.now();
    const r = await readSse(`${base}/turns/${turnId}/events`, { headers: { ...auth(conv), 'last-event-id': lastEventId }, signal: AbortSignal.timeout(3000) } as RequestInit);
    return { ...r, ms: Date.now() - started };
  }

  it.each(['abc', '-3', '1.5', ''])('잘못된 Last-Event-ID(%j)는 처음부터 보낸다', async (id) => {
    const t = await finishedTurn();
    const r = await resume(t.conv, t.turnId, id);
    expect(r.status).toBe(200);
    expect(Number(r.events[0].id)).toBe(1);
    expect(r.events.at(-1)!.event).toBe('turn_completed');
  });

  it.each([
    ['마지막 seq', (s: number) => String(s)],
    ['미래의 seq', (s: number) => String(s + 100)],
    ['integer 범위를 넘는 값', () => '99999999999999999999'],
  ])('끝난 턴에 %s로 붙으면 보낼 것이 없으므로 바로 닫는다', async (_n, id) => {
    const t = await finishedTurn();
    const r = await resume(t.conv, t.turnId, id(t.lastSeq));
    expect(r.status).toBe(200);
    expect(r.events).toEqual([]);
    expect(r.ms).toBeLessThan(2000);
  });

  it('정리된 턴(종료 이벤트만 남음)은 그 앞 seq로 붙으면 종료 이벤트만 받는다', async () => {
    const t = await finishedTurn();
    await ctx.db.query(`DELETE FROM turn_events WHERE turn_id = $1 AND type <> 'turn_completed'`, [t.turnId]);
    const r = await resume(t.conv, t.turnId, '3');
    expect(r.events.map((e) => e.event)).toEqual(['turn_completed']);
  });

  it('같은 턴의 구독자 여럿은 모두 빠짐·중복 없이 같은 이벤트를 받는다(구독 큐 상한을 넘어도 DB에서 채운다)', async () => {
    const conv = await store.create(base);
    const first = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '[[slow]] 길게 말해 주세요' }, auth(conv)), (_e, all) => all.length >= 1);
    const turnId = first.headers.get('x-turn-id')!;
    const subs = await Promise.all(
      [0, 1, 2].map(() => readSse(`${base}/turns/${turnId}/events`, { headers: { ...auth(conv), 'last-event-id': '0' } })),
    );
    const seqs = subs.map((s) => s.events.map((e) => Number(e.id)));
    for (const s of seqs) {
      expect(s).toEqual(Array.from({ length: s.length }, (_, i) => i + 1));
      expect(s.length).toBeGreaterThan(8); // 구독 큐 상한(4)보다 많다
    }
    expect(new Set(seqs.map((s) => s.length)).size).toBe(1);
  });
});
