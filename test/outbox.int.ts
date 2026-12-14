import { Pool } from 'pg';
import { OutboxService } from '../src/outbox/outbox.service';
import { FakePartnerClient } from '../src/outbox/partner.client';
import { ToolInputError, ToolRegistry } from '../src/tools/tool-registry';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

describe('외부 API tool용 아웃박스', () => {
  let ctx: Ctx;
  let base: string;
  let tools: ToolRegistry;
  let outbox: OutboxService;

  beforeAll(async () => {
    ctx = await createTestApp({
      FAKE_LLM_TOKEN_DELAY_MS: '1',
      OUTBOX_POLL_MS: '50',
      OUTBOX_RETRY_BASE_MS: '20',
      OUTBOX_RETRY_MAX_MS: '100',
      OUTBOX_MAX_ATTEMPTS: '3',
    });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
    tools = ctx.app.get(ToolRegistry);
    outbox = ctx.app.get(OutboxService);
  });
  afterAll(async () => {
    await ctx.close();
  });

  const store = tokenStore();
  const auth = store.auth;
  const send = (conv: string, message: string) =>
    readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth(conv)));
  const toolResult = (events: SseEvent[], name: string) =>
    events.find((e) => e.event === 'tool_result' && e.data.name === name)?.data;

  async function turnFor(c: Ctx, conv: string): Promise<string> {
    const rows = await c.db.query<{ id: string }>(
      `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, gen_random_uuid()::text, 'completed') RETURNING id`,
      [conv],
    );
    return rows[0].id;
  }
  let seq = 0;
  async function request(c: Ctx, conv: string, note: string, callId = `est-${++seq}`) {
    const r = await c.app.get(ToolRegistry).execute(
      { id: callId, name: 'request_onsite_estimate', args: { serviceId: 'svc_move_clean', address: '종로구 율곡로 6', note } },
      { conversationId: conv, turnId: await turnFor(c, conv) },
    );
    return r;
  }
  async function row(id: string, c: Ctx = ctx) {
    return (await c.db.query<any>('SELECT * FROM outbox WHERE id = $1', [id]))[0];
  }
  /** 행이 pending을 벗어날 때까지 기다린다(전달 작업은 NOTIFY·폴링으로 알아서 돈다). */
  async function settled(id: string, c: Ctx = ctx, timeoutMs = 5000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const r = await row(id, c);
      if (r.status !== 'pending' || Date.now() > until) return r;
      await new Promise((res) => setTimeout(res, 20));
    }
  }
  const callsFor = (key: string) => FakePartnerClient.calls.filter((x) => x.idempotencyKey === key).map((x) => x.status);

  it('대화로 현장 견적을 요청하면 접수만 하고, 전달은 뒤에서 끝난다', async () => {
    const conv = await store.create(base);
    const r = await send(conv, '이사 청소 현장 견적 받고 싶어요, 종로구 율곡로 1');
    expect(r.events.filter((e) => e.event === 'tool_call').map((e) => e.data.name)).toEqual([
      'search_services',
      'request_onsite_estimate',
    ]);
    const queued = toolResult(r.events, 'request_onsite_estimate').result;
    expect(queued).toMatchObject({ status: 'queued' });

    const done = await settled(queued.requestId);
    expect(done).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(done.result.reference).toMatch(/^EST-/);

    const check = await send(conv, '견적 요청 어떻게 됐어요?');
    expect(toolResult(check.events, 'check_estimate_request').result).toMatchObject({
      status: 'delivered',
      reference: done.result.reference,
    });
  });

  it('같은 tool call이 다시 와도 아웃박스 행은 하나다', async () => {
    const conv = await store.create(base);
    const turnId = await turnFor(ctx, conv);
    const call = {
      id: 'same-call',
      name: 'request_onsite_estimate',
      args: { serviceId: 'svc_move_clean', address: '종로구 율곡로 6', note: '' },
    };
    const [a, b] = await Promise.all([
      tools.execute(call, { conversationId: conv, turnId }),
      tools.execute(call, { conversationId: conv, turnId }),
    ]);
    expect((a.result as any).requestId).toBe((b.result as any).requestId);
    const rows = await ctx.db.query('SELECT id FROM outbox WHERE conversation_id = $1', [conv]);
    expect(rows).toHaveLength(1);
  });

  it('tool이 실패로 끝나면(부수 효과 롤백) 아웃박스 행도 없고 업체 호출도 없다', async () => {
    tools.register({
      spec: { name: 'enqueue_then_fail', description: '시험용', inputSchema: { type: 'object', properties: {} } },
      run: async (_args, tctx, c) => {
        await outbox.enqueue(c, 'partner.estimate_request', tctx.conversationId, `rollback:${tctx.toolCallId}`, {
          serviceId: 'svc_move_clean',
          address: '종로구 율곡로 6',
          note: '',
        });
        throw new ToolInputError('boom_after_enqueue');
      },
    });
    const conv = await store.create(base);
    const r = await tools.execute(
      { id: 'rb-1', name: 'enqueue_then_fail', args: {} },
      { conversationId: conv, turnId: await turnFor(ctx, conv) },
    );
    expect(r).toMatchObject({ status: 'failed', result: { error: 'boom_after_enqueue' } });
    expect(await ctx.db.query('SELECT id FROM outbox WHERE conversation_id = $1', [conv])).toEqual([]);
    await outbox.kick();
    expect(callsFor(`rollback:rb-1`)).toEqual([]);

    const bad = await tools.execute(
      { id: 'rb-2', name: 'request_onsite_estimate', args: { serviceId: 'nope', address: '종로구 율곡로 6' } },
      { conversationId: conv, turnId: await turnFor(ctx, conv) },
    );
    expect(bad).toMatchObject({ status: 'failed', result: { error: 'unknown_service' } });
    expect(await ctx.db.query('SELECT id FROM outbox WHERE conversation_id = $1', [conv])).toEqual([]);
  });

  it('업체가 503을 내면 같은 멱등성 키로 다시 보내 한 건으로 접수된다', async () => {
    const conv = await store.create(base);
    const r = await request(ctx, conv, '[[partner_fail:503x2]] 곰팡이가 심함');
    const id = (r.result as any).requestId;
    const done = await settled(id);
    expect(done).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(callsFor(done.idempotency_key)).toEqual([503, 503, 201]);
  });

  it('업체가 400을 내면 다시 보내지 않고 실패로 닫는다. 최대 시도를 넘겨도 실패다', async () => {
    const conv = await store.create(base);
    const rejected = await settled(((await request(ctx, conv, '[[partner_reject]]')).result as any).requestId);
    expect(rejected).toMatchObject({ status: 'failed', attempts: 1, last_error: 'partner HTTP 400' });
    expect(callsFor(rejected.idempotency_key)).toEqual([400]);

    const exhausted = await settled(((await request(ctx, conv, '[[partner_fail:503x9]]')).result as any).requestId);
    expect(exhausted).toMatchObject({ status: 'failed', attempts: 3 });
    expect(callsFor(exhausted.idempotency_key)).toEqual([503, 503, 503]);

    const check = await tools.execute(
      { id: 'chk-1', name: 'check_estimate_request', args: { requestId: exhausted.id } },
      { conversationId: conv, turnId: await turnFor(ctx, conv) },
    );
    // 내부 오류 문구(last_error)는 모델에 넘기지 않는다.
    expect(check.result).toEqual({ requestId: exhausted.id, status: 'failed', attempts: 3 });
  });

  it('다른 대화의 견적 요청은 확인할 수 없다', async () => {
    const mine = await store.create(base);
    const id = ((await request(ctx, mine, '')).result as any).requestId;
    const other = await store.create(base);
    const r = await tools.execute(
      { id: 'chk-x', name: 'check_estimate_request', args: { requestId: id } },
      { conversationId: other, turnId: await turnFor(ctx, other) },
    );
    expect(r).toMatchObject({ status: 'failed', result: { error: 'unknown_request' } });
  });

  it('보내던 인스턴스가 죽으면 임대가 끝난 뒤 다른 인스턴스가 같은 키로 다시 보내고, 업체는 한 건으로 본다', async () => {
    const conv = await store.create(base);
    const key = `estimate:${conv}:crashed`;
    const id = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO outbox (kind, conversation_id, idempotency_key, payload, attempts, locked_by, locked_until)
         VALUES ('partner.estimate_request', $1, $2, $3, 1, 'dead-instance', now() + interval '300 milliseconds') RETURNING id`,
        [conv, key, { serviceId: 'svc_move_clean', address: '종로구 율곡로 6', note: '' }],
      )
    )[0].id;
    // 죽은 인스턴스의 호출이 업체에 닿은 뒤 응답을 받기 전에 죽었다고 친다.
    FakePartnerClient.accepted.set(key, 'EST-CRASHED');

    await outbox.kick();
    expect((await row(id)).status).toBe('pending'); // 임대 중에는 건드리지 않는다
    await new Promise((r) => setTimeout(r, 400));
    const done = await settled(id);
    expect(done).toMatchObject({ status: 'delivered', attempts: 2, result: { reference: 'EST-CRASHED', duplicate: true } });
  });

  it('두 인스턴스가 동시에 전달해도 요청마다 한 번씩만 보낸다', async () => {
    const second = await createTestApp({ OUTBOX_POLL_MS: '0' }, ctx);
    try {
      const conv = await store.create(base);
      // 전달 작업이 끼어들지 않게, 행을 먼저 미래 시각으로 넣고 한꺼번에 기한을 당긴다.
      const keys = Array.from({ length: 30 }, (_, i) => `estimate:${conv}:bulk-${i}`);
      await ctx.db.query(
        `INSERT INTO outbox (kind, conversation_id, idempotency_key, payload, next_attempt_at)
         SELECT 'partner.estimate_request', $1, k, '{"serviceId":"svc_move_clean","address":"x","note":""}', now() + interval '1 hour'
         FROM unnest($2::text[]) k`,
        [conv, keys],
      );
      await ctx.db.query(`UPDATE outbox SET next_attempt_at = now() WHERE conversation_id = $1`, [conv]);
      await Promise.all([outbox.kick(), second.app.get(OutboxService).kick(), outbox.kick()]);
      for (let i = 0; i < 50; i++) {
        const left = await ctx.db.query(`SELECT 1 FROM outbox WHERE conversation_id = $1 AND status = 'pending'`, [conv]);
        if (left.length === 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const rows = await ctx.db.query<{ status: string; attempts: number }>(
        'SELECT status, attempts FROM outbox WHERE conversation_id = $1',
        [conv],
      );
      expect(rows.every((r) => r.status === 'delivered' && r.attempts === 1)).toBe(true);
      for (const k of keys) expect(callsFor(k)).toEqual([201]);
    } finally {
      await second.close();
    }
  });

  it('지표에 전달 결과와 적체가 나온다', async () => {
    const body = await (await fetch(`${base}/metrics`)).text();
    expect(body).toMatch(/chat_outbox_deliveries_total\{kind="partner.estimate_request",result="delivered"\} \d+/);
    expect(body).toMatch(/chat_outbox_deliveries_total\{kind="partner.estimate_request",result="retry"\} \d+/);
    expect(body).toMatch(/chat_outbox_failed \d+/);
    expect(body).toMatch(/chat_outbox_pending \d+/);
  });
});

describe('아웃박스 정상 종료', () => {
  it('종료 때 호출 중인 요청을 끊고 재시도 대상으로 돌려놓는다', async () => {
    const ctx = await createTestApp({ OUTBOX_POLL_MS: '0', OUTBOX_CALL_TIMEOUT_MS: '60000' });
    let id = '';
    // 앱이 닫힌 뒤에도 행을 읽으려고 따로 연결한다. 앱으로 띄우면 그 앱의 전달 작업이 NOTIFY를 받고 행을 가져간다.
    const keep = new Pool({ connectionString: ctx.databaseUrl });
    try {
      const conv = (
        await ctx.db.query<{ id: string }>('INSERT INTO conversations DEFAULT VALUES RETURNING id')
      )[0].id;
      const turnId = (
        await ctx.db.query<{ id: string }>(
          `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, 'k', 'completed') RETURNING id`,
          [conv],
        )
      )[0].id;
      const r = await ctx.app.get(ToolRegistry).execute(
        { id: 'hang-1', name: 'request_onsite_estimate', args: { serviceId: 'svc_move_clean', address: '종로구 율곡로 6', note: '[[partner_hang]]' } },
        { conversationId: conv, turnId },
      );
      id = (r.result as any).requestId;
      void ctx.app.get(OutboxService).kick();
      await new Promise((res) => setTimeout(res, 100));
      expect((await keep.query('SELECT locked_by FROM outbox WHERE id = $1', [id])).rows[0].locked_by).not.toBeNull();

      const t0 = Date.now();
      await ctx.app.close();
      expect(Date.now() - t0).toBeLessThan(3000);
      const after = (await keep.query('SELECT status, locked_by, attempts FROM outbox WHERE id = $1', [id])).rows[0];
      expect(after).toMatchObject({ status: 'pending', locked_by: null, attempts: 1 });
    } finally {
      await keep.end();
      // ctx의 앱은 이미 닫았다. 데이터베이스만 지운다.
      await ctx.close().catch(() => undefined);
    }
  });
});
