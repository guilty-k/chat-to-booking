import { createTestApp } from './helpers';
import { post, readSse, tokenStore } from './sse-client';

describe('요청 한도(PostgreSQL 고정 창)', () => {
  let a: Awaited<ReturnType<typeof createTestApp>>;
  let b: Awaited<ReturnType<typeof createTestApp>>;
  let baseA: string;
  let baseB: string;

  beforeAll(async () => {
    const env = {
      FAKE_LLM_TOKEN_DELAY_MS: '1',
      HOLD_SWEEP_INTERVAL_MS: '0',
      RATE_TURNS_PER_CONVERSATION: '3',
      RATE_TURNS_PER_IP: '0',
      RATE_TURNS_WINDOW_SEC: '3600',
      RATE_CONVERSATIONS_PER_IP: '0',
    };
    a = await createTestApp(env);
    b = await createTestApp(env, { databaseUrl: a.databaseUrl });
    await a.app.listen(0);
    await b.app.listen(0);
    baseA = (await a.app.getUrl()).replace('[::1]', 'localhost');
    baseB = (await b.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    await b.close();
    await a.close();
  });

  const store = tokenStore();
  const auth = store.auth;

  it('대화별 턴 한도는 두 인스턴스가 나눠 쓰고, 넘으면 429와 Retry-After', async () => {
    const conv = await store.create(baseA);
    const send = (base: string) => readSse(`${base}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth(conv)));
    expect((await send(baseA)).events.at(-1)!.event).toBe('turn_completed');
    expect((await send(baseB)).events.at(-1)!.event).toBe('turn_completed');
    expect((await send(baseA)).events.at(-1)!.event).toBe('turn_completed');

    const over = await fetch(`${baseB}/conversations/${conv}/turns`, post({ message: '한 번 더' }, auth(conv)));
    expect(over.status).toBe(429);
    const retry = Number(over.headers.get('retry-after'));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(await over.json()).toMatchObject({ code: 'rate_limited' });
    // 거부된 요청은 턴도 고객 메시지도 남기지 않는다.
    const turns = await a.db.query('SELECT 1 FROM turns WHERE conversation_id = $1', [conv]);
    expect(turns).toHaveLength(3);

    // 다른 대화는 따로 센다.
    const other = await store.create(baseA);
    const ok = await readSse(`${baseB}/conversations/${other}/turns`, post({ message: '안녕하세요' }, auth(other)));
    expect(ok.events.at(-1)!.event).toBe('turn_completed');
  });

  it('남의 토큰으로 보낸 요청은 그 대화의 한도를 쓰지 않는다', async () => {
    const conv = await store.create(baseA);
    const stranger = await store.create(baseA);
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${baseA}/conversations/${conv}/turns`, post({ message: '남의 대화' }, auth(stranger)));
      expect(r.status).toBe(404);
    }
    const mine = await readSse(`${baseA}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth(conv)));
    expect(mine.events.at(-1)!.event).toBe('turn_completed');
  });

  it('한도를 다 쓴 뒤에도 같은 Idempotency-Key 재전송은 한도를 쓰지 않고 재생하고, 새 키는 429', async () => {
    const conv = await store.create(baseA);
    const send = (key: string) =>
      fetch(`${baseA}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, { ...auth(conv), 'idempotency-key': key }));
    for (const k of ['k1', 'k2', 'k3']) {
      const r = await send(k);
      expect(r.status).toBe(200);
      await r.text();
    }
    const again = await send('k1');
    expect(again.status).toBe(200);
    expect(again.headers.get('x-idempotent-replay')).toBe('true');
    await again.text();
    const fresh = await send('k4');
    expect(fresh.status).toBe(429);
    const row = await a.db.query<{ count: number }>(`SELECT count FROM rate_limits WHERE key = $1`, [`turn:conv:${conv}`]);
    expect(row[0].count).toBe(4); // k1~k3과 거절된 k4. 재전송은 세지 않는다.
  });
});

describe('IP별 대화 만들기 한도', () => {
  it('동시에 몰려도 정확히 한도만큼만 통과하고, IP 원문은 저장하지 않는다', async () => {
    const ctx = await createTestApp({ RATE_CONVERSATIONS_PER_IP: '5', RATE_CONVERSATIONS_WINDOW_SEC: '3600' });
    try {
      await ctx.app.listen(0);
      const base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
      const statuses = await Promise.all(
        Array.from({ length: 12 }, () => fetch(`${base}/conversations`, { method: 'POST' }).then((r) => r.status)),
      );
      expect(statuses.filter((s) => s === 201)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(7);
      const keys = await ctx.db.query<{ key: string; count: number }>('SELECT key, count FROM rate_limits');
      expect(keys).toHaveLength(1);
      expect(keys[0].count).toBe(12);
      expect(keys[0].key).toMatch(/^conv:ip:[A-Za-z0-9_-]{22}$/);
      expect(keys[0].key).not.toMatch(/127\.0\.0\.1|::1/);
    } finally {
      await ctx.close();
    }
  });
});
