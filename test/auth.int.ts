import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

describe('대화 접근 토큰', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  const store = tokenStore();

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '1', HOLD_SWEEP_INTERVAL_MS: '0' });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    await ctx.close();
  });

  const send = (conv: string, message: string, headers = store.auth(conv)) =>
    readSse(`${base}/conversations/${conv}/turns`, post({ message }, headers));
  const ofType = (events: SseEvent[], t: string) => events.filter((e) => e.event === t);

  /** 대화 하나에서 홀드까지 만들고 턴 ID와 예약 ID를 돌려준다. */
  async function conversationWithHold() {
    const conv = await store.create(base);
    const first = await send(conv, '집이 너무 엉망이에요');
    const slots = ofType(first.events, 'tool_result').find((e) => e.data.name === 'list_slots')!;
    const hour = new Date(new Date(slots.data.result.slots[0].startsAt).getTime() + 9 * 3600_000).getUTCHours();
    const second = await send(conv, `${hour}시로 할게요, 종로구 율곡로 6`);
    const hold = ofType(second.events, 'tool_result').find((e) => e.data.name === 'hold_booking')!;
    return { conv, turnId: second.headers.get('x-turn-id')!, bookingId: hold.data.result.bookingId as string };
  }

  it('대화를 만들면 토큰을 한 번 돌려주고 DB에는 해시만 남긴다', async () => {
    const res = await fetch(`${base}/conversations`, { method: 'POST' });
    const { id, token } = (await res.json()) as { id: string; token: string };
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = await ctx.db.query<{ token_hash: Buffer }>('SELECT token_hash FROM conversations WHERE id = $1', [id]);
    expect(rows[0].token_hash).toHaveLength(32);
    expect(rows[0].token_hash.toString('base64url')).not.toBe(token);
  });

  it('토큰이 없거나 형식이 틀리면 모든 자원이 401이다', async () => {
    const { conv, turnId, bookingId } = await conversationWithHold();
    const calls: Array<[string, RequestInit]> = [
      [`/conversations/${conv}/messages`, {}],
      [`/conversations/${conv}/turns`, post({ message: '안녕하세요' })],
      [`/turns/${turnId}`, {}],
      [`/turns/${turnId}/events`, {}],
      [`/turns/${turnId}/cancel`, { method: 'POST' }],
      [`/bookings/${bookingId}`, {}],
      [`/bookings/${bookingId}/confirm`, { method: 'POST' }],
      [`/bookings/${bookingId}/cancel`, { method: 'POST' }],
    ];
    for (const [path, init] of calls) {
      const none = await fetch(base + path, init);
      expect([path, none.status]).toEqual([path, 401]);
      const bad = await fetch(base + path, { ...init, headers: { ...init.headers, authorization: 'Bearer short' } });
      expect([path, bad.status]).toEqual([path, 401]);
    }
  });

  it('다른 대화의 토큰으로는 대화·턴·예약이 모두 404이고 상태도 바뀌지 않는다', async () => {
    const mine = await conversationWithHold();
    const other = await store.create(base);
    const wrong = store.auth(other);
    const calls: Array<[string, RequestInit]> = [
      [`/conversations/${mine.conv}/messages`, {}],
      [`/conversations/${mine.conv}/turns`, post({ message: '안녕하세요' })],
      [`/turns/${mine.turnId}`, {}],
      [`/turns/${mine.turnId}/events`, {}],
      [`/turns/${mine.turnId}/cancel`, { method: 'POST' }],
      [`/bookings/${mine.bookingId}`, {}],
      [`/bookings/${mine.bookingId}/confirm`, { method: 'POST' }],
      [`/bookings/${mine.bookingId}/cancel`, { method: 'POST' }],
    ];
    for (const [path, init] of calls) {
      const res = await fetch(base + path, { ...init, headers: { ...init.headers, ...wrong } });
      expect([path, res.status]).toEqual([path, 404]);
    }
    const booking = await ctx.db.query<{ status: string }>('SELECT status FROM bookings WHERE id = $1', [mine.bookingId]);
    expect(booking[0].status).toBe('held');
    const turns = await ctx.db.query('SELECT 1 FROM turns WHERE conversation_id = $1', [mine.conv]);
    expect(turns).toHaveLength(2);
  });

  it('없는 자원과 남의 자원은 응답이 같다', async () => {
    const mine = await conversationWithHold();
    const other = await store.create(base);
    const missing = '00000000-0000-4000-8000-000000000000';
    const a = await fetch(`${base}/bookings/${mine.bookingId}`, { headers: store.auth(other) });
    const b = await fetch(`${base}/bookings/${missing}`, { headers: store.auth(other) });
    expect(a.status).toBe(404);
    expect(await a.json()).toEqual(await b.json());
  });

  it('자기 토큰으로는 확정까지 된다', async () => {
    const mine = await conversationWithHold();
    const res = await fetch(`${base}/bookings/${mine.bookingId}/confirm`, { method: 'POST', headers: store.auth(mine.conv) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('confirmed');
  });

  it('토큰 없이 만들어진 예전 대화는 어떤 토큰으로도 열 수 없다', async () => {
    const rows = await ctx.db.query<{ id: string }>('INSERT INTO conversations DEFAULT VALUES RETURNING id');
    const other = await store.create(base);
    const res = await fetch(`${base}/conversations/${rows[0].id}/messages`, { headers: store.auth(other) });
    expect(res.status).toBe(404);
  });

  it('폐기한 토큰은 대화·턴·예약 모두 401 token_revoked이고, 폐기는 다시 해도 204다', async () => {
    const { conv, turnId, bookingId } = await conversationWithHold();
    const del = () => fetch(`${base}/conversations/${conv}/token`, { method: 'DELETE', headers: store.auth(conv) });
    expect((await del()).status).toBe(204);
    expect((await del()).status).toBe(204);
    for (const [url, init] of [
      [`${base}/conversations/${conv}/messages`, {}],
      [`${base}/turns/${turnId}`, {}],
      [`${base}/bookings/${bookingId}/confirm`, { method: 'POST' }],
    ] as const) {
      const res = await fetch(url, { ...init, headers: store.auth(conv) });
      expect(res.status).toBe(401);
      expect(((await res.json()) as any).code).toBe('token_revoked');
    }
    const turn = await fetch(`${base}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, store.auth(conv)));
    expect(turn.status).toBe(401);
    const b = await ctx.db.query<{ status: string }>('SELECT status FROM bookings WHERE id = $1', [bookingId]);
    expect(b[0].status).toBe('held');
  });

  it('남의 토큰으로는 폐기할 수 없고(404), 그 대화는 그대로 쓸 수 있다', async () => {
    const conv = await store.create(base);
    const other = await store.create(base);
    const res = await fetch(`${base}/conversations/${conv}/token`, { method: 'DELETE', headers: store.auth(other) });
    expect(res.status).toBe(404);
    expect((await fetch(`${base}/conversations/${conv}/messages`, { headers: store.auth(conv) })).status).toBe(200);
  });

  it('마지막 사용 뒤 30일이 지나면 401 token_expired이고, 틀린 토큰에는 만료를 알리지 않는다', async () => {
    const conv = await store.create(base);
    const other = await store.create(base);
    await ctx.db.query(`UPDATE conversations SET token_last_used_at = now() - interval '31 days' WHERE id = $1`, [conv]);
    const res = await fetch(`${base}/conversations/${conv}/messages`, { headers: store.auth(conv) });
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).code).toBe('token_expired');
    expect((await fetch(`${base}/conversations/${conv}/messages`, { headers: store.auth(other) })).status).toBe(404);
  });

  it('쓸 때마다 만료가 밀리되, 사용 시각은 1분에 한 번만 쓴다', async () => {
    const conv = await store.create(base);
    const at = async () =>
      (await ctx.db.query<{ t: Date }>('SELECT token_last_used_at AS t FROM conversations WHERE id = $1', [conv]))[0].t.getTime();
    await ctx.db.query(`UPDATE conversations SET token_last_used_at = now() - interval '29 days' WHERE id = $1`, [conv]);
    const old = await at();
    expect((await fetch(`${base}/conversations/${conv}/messages`, { headers: store.auth(conv) })).status).toBe(200);
    const renewed = await at();
    expect(renewed - old).toBeGreaterThan(28 * 86400_000);
    expect((await fetch(`${base}/conversations/${conv}/messages`, { headers: store.auth(conv) })).status).toBe(200);
    expect(await at()).toBe(renewed);
  });
});
