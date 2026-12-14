import { Pool } from 'pg';
import { CleanupService } from '../src/db/cleanup.service';
import { createTestApp } from './helpers';
import { post, readSse, tokenStore } from './sse-client';

describe('오래된 행 정리', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  let cleanup: CleanupService;
  const store = tokenStore();
  const auth = store.auth;

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '1', HOLD_SWEEP_INTERVAL_MS: '0', OUTBOX_POLL_MS: '0' });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
    cleanup = ctx.app.get(CleanupService);
  });
  afterAll(async () => {
    await ctx.close();
  });

  const turn = async (conv: string) => {
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '집이 너무 엉망이에요' }, auth(conv)));
    return r.headers.get('x-turn-id')!;
  };
  const events = (turnId: string) =>
    ctx.db.query<{ type: string }>('SELECT type FROM turn_events WHERE turn_id = $1 ORDER BY seq', [turnId]);

  it('보관 기간이 지난 턴의 이벤트는 종료 이벤트만 남기고, 그 턴을 이어받으면 종료 이벤트만 받고 끝난다', async () => {
    const conv = await store.create(base);
    const old = await turn(conv);
    const recent = await turn(conv);
    const before = (await events(recent)).length;
    expect(before).toBeGreaterThan(5);
    await ctx.db.query(`UPDATE turns SET finished_at = now() - interval '8 days' WHERE id = $1`, [old]);

    const deleted = await cleanup.run();
    expect(deleted!.turn_events).toBeGreaterThan(0);
    expect((await events(old)).map((e) => e.type)).toEqual(['turn_completed']);
    expect(await events(recent)).toHaveLength(before);

    const replay = await readSse(`${base}/turns/${old}/events`, { headers: auth(conv) });
    expect(replay.events.map((e) => e.event)).toEqual(['turn_completed']);
    // 대화 기록(messages)은 그대로다.
    const msgs = (await (await fetch(`${base}/conversations/${conv}/messages`, { headers: auth(conv) })).json()) as any[];
    expect(msgs.filter((m) => m.turn_id === old).length).toBeGreaterThan(1);
  });

  it('끝나고 오래된 아웃박스 행만 지우고, 그 행을 가리키던 알림은 남는다', async () => {
    const conv = await store.create(base);
    const ins = (status: string, age: string, key: string) =>
      ctx.db
        .query<{ id: string }>(
          `INSERT INTO outbox (kind, conversation_id, idempotency_key, payload, status, delivered_at, next_attempt_at)
           VALUES ('partner.estimate_request', $1, $2, '{}', $3,
                   CASE WHEN $3 = 'delivered' THEN now() - $4::interval END, now() - $4::interval) RETURNING id`,
          [conv, key, status, age],
        )
        .then((r) => r[0].id);
    const oldDelivered = await ins('delivered', '31 days', `${conv}:a`);
    const oldFailed = await ins('failed', '31 days', `${conv}:b`);
    const oldPending = await ins('pending', '31 days', `${conv}:c`);
    const recentDelivered = await ins('delivered', '1 day', `${conv}:d`);
    await ctx.db.query(
      `INSERT INTO notices (conversation_id, outbox_id, status, text) VALUES ($1, $2, 'delivered', '접수됐습니다')`,
      [conv, oldDelivered],
    );

    await cleanup.run();
    const left = (await ctx.db.query<{ id: string }>('SELECT id FROM outbox WHERE conversation_id = $1', [conv])).map((r) => r.id);
    expect(left.sort()).toEqual([oldPending, recentDelivered].sort());
    expect(left).not.toContain(oldFailed);
    const notice = await ctx.db.query<{ outbox_id: string | null; text: string }>(
      'SELECT outbox_id, text FROM notices WHERE conversation_id = $1',
      [conv],
    );
    expect(notice).toEqual([{ outbox_id: null, text: '접수됐습니다' }]);
  });

  it('창이 지난 요청 한도 카운터를 1,000행씩 나눠 모두 지운다', async () => {
    await ctx.db.query(
      `INSERT INTO rate_limits (key, window_start, count)
       SELECT 'old:' || g, now() - interval '2 days', 1 FROM generate_series(1, 2500) g`,
    );
    await ctx.db.query(`INSERT INTO rate_limits (key, window_start, count) VALUES ('now', now(), 1)`);
    const deleted = await cleanup.run();
    expect(deleted!.rate_limits).toBe(2500);
    expect(await ctx.db.query(`SELECT key FROM rate_limits`)).toEqual([{ key: 'now' }]);
  });

  it('다른 인스턴스가 정리 중이면(advisory lock) 건너뛰고, 지표에 지운 수가 나온다', async () => {
    const other = new Pool({ connectionString: ctx.databaseUrl });
    const c = await other.connect();
    try {
      await c.query('SELECT pg_advisory_lock(7310057)');
      expect(await cleanup.run()).toBeNull();
      await c.query('SELECT pg_advisory_unlock(7310057)');
      expect(await cleanup.run()).not.toBeNull();
    } finally {
      c.release();
      await other.end();
    }
    const body = await (await fetch(`${base}/metrics`)).text();
    expect(body).toMatch(/chat_cleanup_deleted_total\{table="rate_limits"\} 2500/);
  });
});
