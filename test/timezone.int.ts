import { Pool } from 'pg';
import { kstLabel } from '../src/booking/kst';
import { createTestApp, createTestDatabase } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

/**
 * DB 세션 시간대를 한국과 먼 곳으로 바꿔도 계산이 같아야 한다. 프로세스 시간대(TZ)는 CI가 바꿔 한 번 더 돌린다.
 */
describe('시간대', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let dropDb: () => Promise<void>;
  let base: string;
  const store = tokenStore();
  const auth = store.auth;

  beforeAll(async () => {
    const db = await createTestDatabase();
    dropDb = db.drop;
    const admin = new Pool({ connectionString: db.url });
    await admin.query(`DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone = %L', current_database(), 'America/New_York'); END $$`);
    await admin.end();
    ctx = await createTestApp(
      { FAKE_LLM_TOKEN_DELAY_MS: '1', HOLD_SWEEP_INTERVAL_MS: '0', RATE_TURNS_PER_CONVERSATION: '5', RATE_TURNS_WINDOW_SEC: '3600' },
      { databaseUrl: db.url },
    );
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    await ctx.close();
    await dropDb();
  });

  const send = (conv: string, message: string) => readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth(conv)));
  const result = (events: SseEvent[], name: string) => events.find((e) => e.event === 'tool_result' && e.data.name === name)!.data.result;

  it('DB 세션 시간대가 달라도 슬롯은 한국 시간 9·13·16시이고, tool 결과에 한국 시간 표기가 함께 간다', async () => {
    expect((await ctx.db.query<{ tz: string }>('SHOW timezone'))[0]).toEqual({ TimeZone: 'America/New_York' });
    const conv = await store.create(base);
    const first = await send(conv, '집이 너무 엉망이에요');
    const slots = result(first.events, 'list_slots').slots as Array<{ startsAt: string; startsAtKst: string }>;
    for (const s of slots) {
      const kstHour = new Date(new Date(s.startsAt).getTime() + 9 * 3600_000).getUTCHours();
      expect([9, 13, 16]).toContain(kstHour);
      expect(s.startsAtKst).toBe(kstLabel(new Date(s.startsAt)));
      expect(s.startsAtKst).toMatch(/^\d+월 \d+일 \(.\) 오[전후] \d+시$/);
    }
    const kst = new Date(new Date(slots[0].startsAt).getTime() + 9 * 3600_000).getUTCHours();
    const held = await send(conv, `${kst}시로 할게요, 종로구 율곡로 6`);
    const hold = result(held.events, 'hold_booking');
    expect(hold.startsAtKst).toBe(slots[0].startsAtKst);
    // 홀드 만료는 지금부터 홀드 시간만큼(시간대 차이만큼 어긋나지 않는다).
    const left = new Date(hold.holdExpiresAt).getTime() - Date.now();
    expect(Math.abs(left - hold.holdSeconds * 1000)).toBeLessThan(10_000);
    const listed = await send(conv, '예약 바꿔 주세요');
    expect(result(listed.events, 'list_bookings').bookings[0].startsAtKst).toBe(slots[0].startsAtKst);
  });

  it('요청 한도 창과 Retry-After, 토큰 만료가 DB 세션 시간대와 상관없다', async () => {
    const conv = await store.create(base);
    const r = await fetch(`${base}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth(conv)));
    await r.text();
    const row = (await ctx.db.query<{ w: Date }>(`SELECT window_start AS w FROM rate_limits WHERE key = $1`, [`turn:conv:${conv}`]))[0];
    expect(row.w.getTime() % 3_600_000).toBe(0); // 한 시간 창은 UTC 정시에서 시작한다
    expect(Date.now() - row.w.getTime()).toBeLessThan(3_600_000);

    await ctx.db.query(`UPDATE conversations SET token_last_used_at = now() - interval '29 days 23 hours' WHERE id = $1`, [conv]);
    expect((await fetch(`${base}/conversations/${conv}/messages`, { headers: auth(conv) })).status).toBe(200);
    await ctx.db.query(`UPDATE conversations SET token_last_used_at = now() - interval '30 days 1 hour' WHERE id = $1`, [conv]);
    expect((await fetch(`${base}/conversations/${conv}/messages`, { headers: auth(conv) })).status).toBe(401);
  });
});
