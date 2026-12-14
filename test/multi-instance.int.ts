import { PgBus } from '../src/db/pg-bus';
import { TurnService } from '../src/turns/turn.service';
import { createTestApp } from './helpers';
import { post, readSse, text, tokenStore } from './sse-client';

/**
 * 같은 데이터베이스를 쓰는 인스턴스 두 개(A, B)를 한 프로세스에 띄운다.
 * 폴링 안전망을 60초로 늘려 두었으므로, B가 A의 턴 이벤트를 제때 받는다면 그것은 NOTIFY 덕분이다.
 * 임대 회수와 heartbeat 타이머는 끄고 테스트에서 직접 부른다.
 */
describe('인스턴스 두 개', () => {
  type Ctx = Awaited<ReturnType<typeof createTestApp>>;
  let a: Ctx;
  let b: Ctx;
  let baseA: string;
  let baseB: string;
  let turnsA: TurnService;
  let turnsB: TurnService;
  const store = tokenStore();
  const auth = store.auth;

  beforeAll(async () => {
    const env = {
      FAKE_LLM_TOKEN_DELAY_MS: '5',
      TURN_IDLE_ABORT_MS: '400',
      TURN_POLL_FALLBACK_MS: '60000',
      TURN_HEARTBEAT_MS: '0',
      TURN_REAP_INTERVAL_MS: '0',
      TURN_LEASE_TTL_MS: '20000',
      HOLD_SWEEP_INTERVAL_MS: '0',
    };
    a = await createTestApp(env);
    b = await createTestApp(env, { databaseUrl: a.databaseUrl });
    await a.app.listen(0);
    await b.app.listen(0);
    baseA = (await a.app.getUrl()).replace('[::1]', 'localhost');
    baseB = (await b.app.getUrl()).replace('[::1]', 'localhost');
    turnsA = a.app.get(TurnService);
    turnsB = b.app.get(TurnService);
  });
  afterAll(async () => {
    await b.close();
    await a.close();
  });

  const start = (message: string, stop: Parameters<typeof readSse>[2]) =>
    store.create(baseA).then(async (conv) => {
      const cut = await readSse(`${baseA}/conversations/${conv}/turns`, post({ message }, auth(conv)), stop);
      return { conv, cut, turnId: cut.headers.get('x-turn-id')! };
    });

  it('A에서 도는 턴을 B에서 이어받아도 빠짐·중복 없이 끝까지 받는다', async () => {
    const { conv, cut, turnId } = await start('[[slow]] 긴 응답을 주세요', (ev) => ev.id === 3);
    expect(turnsB.running.has(turnId)).toBe(false);
    const t0 = Date.now();
    const rest = await readSse(`${baseB}/turns/${turnId}/events`, {
      headers: { 'last-event-id': '3', ...auth(conv) },
    });
    const ids = [...cut.events, ...rest.events].map((e) => e.id);
    expect(ids).toEqual(ids.map((_, i) => i + 1));
    expect(rest.events.at(-1)!.event).toBe('turn_completed');
    expect(text(rest.events).length).toBeGreaterThan(0);
    // 폴링(60초)을 기다렸다면 이 시간 안에 끝날 수 없다.
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('B에 붙은 구독자가 있으면 A는 구독자가 없다고 턴을 끊지 않는다', async () => {
    const { conv, turnId } = await start('[[slow]] 다른 인스턴스에서 지켜보는 응답', (ev) => ev.event === 'turn_started');
    const t0 = Date.now();
    const rest = await readSse(`${baseB}/turns/${turnId}/events?after=1`, { headers: auth(conv) });
    expect(rest.events.at(-1)!.event).toBe('turn_completed');
    // A의 idle 한도(400ms)보다 오래 걸린 턴이어야 이 검사가 의미가 있다.
    expect(Date.now() - t0).toBeGreaterThan(600);
  });

  it('B로 들어온 취소가 A에서 도는 턴을 멈춘다', async () => {
    const { conv, cut, turnId } = await start(
      '[[slow]] 취소할 질문',
      (_ev, all) => all.filter((e) => e.event === 'text_delta').length === 2,
    );
    const res = await fetch(`${baseB}/turns/${turnId}/cancel`, { method: 'POST', headers: auth(conv) });
    expect(res.status).toBe(202);
    const rest = await readSse(`${baseB}/turns/${turnId}/events?after=${cut.events.at(-1)!.id}`, {
      headers: auth(conv),
    });
    expect(rest.events.at(-1)).toMatchObject({ event: 'turn_cancelled', data: { code: 'user_cancel' } });
  });

  it('임대가 살아 있는 턴은 회수하지 않고, heartbeat가 끊긴 턴만 failed(owner_lost)로 닫는다', async () => {
    const { conv, turnId } = await start('[[slow]] 살아 있는 턴', (ev) => ev.event === 'turn_started');
    const orphanConv = await store.create(baseA);
    const orphan = (
      await a.db.query<{ id: string }>(
        `INSERT INTO turns (conversation_id, idempotency_key, owner, heartbeat_at)
         VALUES ($1, 'orphan', 'dead-instance', now() - interval '1 minute') RETURNING id`,
        [orphanConv],
      )
    )[0].id;

    // 구독자를 B에 붙여 둔 채로 회수한다. 종료 이벤트가 NOTIFY로 바로 와야 한다.
    const watching = readSse(`${baseB}/turns/${orphan}/events`, { headers: auth(orphanConv) });
    await new Promise((r) => setTimeout(r, 100));
    expect(await turnsB.reapStale()).toBe(1);
    const r = await watching;
    expect(r.events.at(-1)).toMatchObject({ event: 'turn_failed', data: { code: 'owner_lost' } });

    const live = await readSse(`${baseA}/turns/${turnId}/events`, { headers: auth(conv) });
    expect(live.events.at(-1)!.event).toBe('turn_completed');
  });

  it('heartbeat는 자기 턴의 임대만 갱신한다', async () => {
    const { conv, turnId } = await start('[[slow]] heartbeat 확인', (ev) => ev.event === 'turn_started');
    await a.db.query(`UPDATE turns SET heartbeat_at = now() - interval '1 minute' WHERE id = $1`, [turnId]);
    await turnsB.heartbeat();
    const stale = await a.db.query<{ old: boolean }>(
      `SELECT heartbeat_at < now() - interval '30 seconds' AS old FROM turns WHERE id = $1`,
      [turnId],
    );
    expect(stale[0].old).toBe(true);
    await turnsA.heartbeat();
    const fresh = await a.db.query<{ old: boolean }>(
      `SELECT heartbeat_at < now() - interval '30 seconds' AS old FROM turns WHERE id = $1`,
      [turnId],
    );
    expect(fresh[0].old).toBe(false);
    await fetch(`${baseA}/turns/${turnId}/cancel`, { method: 'POST', headers: auth(conv) });
    await turnsA.running.get(turnId);
  });

  it('회수된 뒤에는 원래 소유자가 이어 쓰거나 결과를 덮어쓰지 못한다', async () => {
    const { conv, turnId } = await start(
      '[[slow]] 멈춘 줄 알았던 소유자',
      (_ev, all) => all.filter((e) => e.event === 'text_delta').length === 2,
    );
    // 구독자를 붙여 둔다. 없으면 TURN_IDLE_ABORT_MS(400ms) 뒤 client_gone으로 먼저 닫혀, 느린 CI에서 회수할 턴이 없어진다.
    // (이 테스트는 폴링 안전망을 60초로 늘려 두어, 회수 뒤 원래 소유자 쪽 구독은 바로 닫히지 않는다. 붙여 두기만 하고 끊는다.)
    const keep = new AbortController();
    const watching = fetch(`${baseA}/turns/${turnId}/events`, { headers: auth(conv), signal: keep.signal }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    // A는 살아 있지만 heartbeat가 늦은 상황(긴 멈춤)을 흉내 낸다.
    await a.db.query(`UPDATE turns SET heartbeat_at = now() - interval '1 minute' WHERE id = $1`, [turnId]);
    expect(await turnsB.reapStale()).toBe(1);
    await turnsA.running.get(turnId);
    keep.abort();
    await watching;

    const turn = (await (await fetch(`${baseB}/turns/${turnId}`, { headers: auth(conv) })).json()) as any;
    expect(turn).toMatchObject({ status: 'failed', error_code: 'owner_lost' });
    const all = await readSse(`${baseB}/turns/${turnId}/events`, { headers: auth(conv) });
    const terminal = all.events.filter((e) => e.event.startsWith('turn_') && e.event !== 'turn_started');
    expect(terminal).toHaveLength(1);
    expect(all.events.at(-1)!.event).toBe('turn_failed');
    const rows = await a.db.query<{ n: string }>('SELECT count(*) AS n FROM turn_events WHERE turn_id = $1', [turnId]);
    expect(Number(rows[0].n)).toBe(all.events.length);
    // 닫힌 턴 뒤에 partial 기록이 끼어들지 않는다.
    const msgs = (await (await fetch(`${baseB}/conversations/${conv}/messages`, { headers: auth(conv) })).json()) as any[];
    // (회수 전에 원래 소유자가 tool call 메시지를 이미 썼을 수는 있다. 느린 환경에서 그렇다.)
    expect(msgs.filter((m) => m.role === 'assistant' && m.content.partial)).toEqual([]);
  });

  it('LISTEN 연결이 끊겼다 다시 붙으면 기다리던 구독자가 DB에서 따라잡는다', async () => {
    const busB = b.app.get(PgBus);
    const { conv, turnId } = await start('[[slow]] 연결이 끊기는 동안의 응답', (ev) => ev.event === 'turn_started');
    const watching = readSse(`${baseB}/turns/${turnId}/events?after=1`, { headers: auth(conv) });
    await new Promise((r) => setTimeout(r, 100));
    busB.dropConnectionForTest();
    for (let i = 0; i < 50 && busB.connected; i++) await new Promise((r) => setTimeout(r, 10));
    expect(busB.connected).toBe(false);
    const rest = await watching;
    expect(busB.connected).toBe(true);
    const ids = rest.events.map((e) => e.id);
    expect(ids).toEqual(ids.map((_, i) => i + 2));
    expect(rest.events.at(-1)!.event).toMatch(/^turn_(completed|cancelled)$/);
  });

  it('도는 턴이 있는 인스턴스를 정상 종료하면 cancelled(shutdown)과 본 만큼의 기록을 남기고 닫는다', async () => {
    const c = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '5' }, { databaseUrl: a.databaseUrl });
    await c.app.listen(0);
    const baseC = (await c.app.getUrl()).replace('[::1]', 'localhost');
    const conv = await store.create(baseC);
    const cut = await readSse(
      `${baseC}/conversations/${conv}/turns`,
      post({ message: '[[slow]] 종료 중에 도는 응답' }, auth(conv)),
      (_ev, all) => all.filter((e) => e.event === 'text_delta').length === 2,
    );
    const turnId = cut.headers.get('x-turn-id')!;
    await c.close();

    // 임대 회수를 기다리지 않고도 이미 닫혀 있어야 한다.
    const turn = (await (await fetch(`${baseA}/turns/${turnId}`, { headers: auth(conv) })).json()) as any;
    expect(turn).toMatchObject({ status: 'cancelled', error_code: 'shutdown' });
    const msgs = (await (await fetch(`${baseA}/conversations/${conv}/messages`, { headers: auth(conv) })).json()) as any[];
    expect(msgs.at(-1).content).toMatchObject({ partial: true });
    // 같은 대화에서 다른 인스턴스로 바로 새 턴을 시작할 수 있다.
    const next = await readSse(`${baseA}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth(conv)));
    expect(next.events.at(-1)!.event).toBe('turn_completed');
  });
});
