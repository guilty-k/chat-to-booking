import { CleanupService } from '../src/db/cleanup.service';
import { toApiMessages } from '../src/llm/anthropic.provider';
import { LLM_PRIMARY, LlmMessage, LlmProvider } from '../src/llm/types';
import { ToolRegistry } from '../src/tools/tool-registry';
import { TurnService } from '../src/turns/turn.service';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

describe('견적 요청 결과 알림', () => {
  let ctx: Ctx;
  let base: string;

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
  });
  afterAll(async () => {
    await ctx.close();
  });

  const store = tokenStore();
  const auth = store.auth;
  const send = async (conv: string, message: string) => {
    const r = await readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth(conv)));
    await ctx.app.get(TurnService).running.get(r.headers.get('x-turn-id')!);
    return r;
  };
  const notices = async (conv: string, after = 0) =>
    (await (await fetch(`${base}/conversations/${conv}/notices?after=${after}`, { headers: auth(conv) })).json()) as any[];
  async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 5000): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (ok(v) || Date.now() > end) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  /** 모델이 받은 기록을 모은다. */
  function spyHistory() {
    const primary = ctx.app.get<LlmProvider>(LLM_PRIMARY);
    const seen: LlmMessage[][] = [];
    const orig = primary.stream.bind(primary);
    const spy = jest.spyOn(primary, 'stream').mockImplementation((req) => {
      seen.push(JSON.parse(JSON.stringify(req.messages)));
      return orig(req);
    });
    return { seen, restore: () => spy.mockRestore() };
  }
  async function request(conv: string, note: string) {
    const turnId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, gen_random_uuid()::text, 'completed') RETURNING id`,
        [conv],
      )
    )[0].id;
    const r = await ctx.app.get(ToolRegistry).execute(
      { id: `n-${note}-${conv}`, name: 'request_onsite_estimate', args: { serviceId: 'svc_move_clean', address: '종로구 율곡로 6', note } },
      { conversationId: conv, turnId },
    );
    return (r.result as any).requestId as string;
  }

  it('전달되면 알림이 하나 생기고, 다음 고객 메시지에 붙어 모델이 그 메시지 앞에서 본다', async () => {
    const conv = await store.create(base);
    const r = await send(conv, '이사 청소 현장 견적 받고 싶어요, 종로구 율곡로 1');
    const queued = r.events.find((e: SseEvent) => e.event === 'tool_result' && e.data.name === 'request_onsite_estimate')!;
    expect(queued.data.result).toMatchObject({ status: 'queued' });

    const list = await until(() => notices(conv), (l) => l.length > 0);
    expect(list).toHaveLength(1);
    const reference = (await ctx.db.query<any>('SELECT result FROM outbox WHERE conversation_id = $1', [conv]))[0].result.reference;
    expect(list[0]).toMatchObject({ status: 'delivered' });
    expect(list[0].text).toContain('이사·입주 청소');
    expect(list[0].text).toContain(reference);
    expect(await notices(conv, list[0].id)).toEqual([]);

    const h = spyHistory();
    try {
      const next = await send(conv, '고마워요');
      expect(next.events.at(-1)!.event).toBe('turn_completed');
      // 알림 문장의 '견적'을 고객 말로 보고 견적을 다시 요청하지 않는다.
      expect(next.events.filter((e) => e.event === 'tool_call' && e.data.name === 'request_onsite_estimate')).toEqual([]);
      await send(conv, '안녕히 계세요');
    } finally {
      h.restore();
    }
    const userTexts = (msgs: LlmMessage[]) => msgs.filter((m) => m.role === 'user').map((m) => (m as any).text as string);
    const second = userTexts(h.seen[0]);
    expect(second.at(-1)).toBe(`[알림] ${list[0].text}\n\n고마워요`);
    // 다음 턴에도 같은 자리에 같은 문장(기록 앞부분이 턴마다 같다).
    const third = userTexts(h.seen.at(-1)!);
    expect(third.at(-2)).toBe(second.at(-1));
    expect(third.at(-1)).toBe('안녕히 계세요');

    const attached = await ctx.db.query<{ role: string; content: any }>(
      `SELECT m.role, m.content FROM notices n JOIN messages m ON m.id = n.attached_message_id WHERE n.conversation_id = $1`,
      [conv],
    );
    expect(attached).toEqual([{ role: 'user', content: { text: '고마워요' } }]);
  });

  it('재시도 끝에 전달되어도 알림은 하나이고, 끝내 실패하면 실패 알림이 간다', async () => {
    const conv = await store.create(base);
    await request(conv, '[[partner_fail:503x2]] 곰팡이');
    await request(conv, '[[partner_reject]]');
    const list = await until(() => notices(conv), (l) => l.length >= 2);
    await new Promise((r) => setTimeout(r, 200));
    const final = await notices(conv);
    expect(final.map((n) => n.status).sort()).toEqual(['delivered', 'failed']);
    expect(final.find((n) => n.status === 'failed').text).toContain('전달하지 못했습니다');
    expect(list.length).toBe(2);
  });

  it('턴이 도는 중에 생긴 알림은 그 턴의 기록에 끼지 않고 다음 고객 메시지에 붙는다', async () => {
    const conv = await store.create(base);
    const h = spyHistory();
    let turnId = '';
    try {
      const r = await readSse(
        `${base}/conversations/${conv}/turns`,
        post({ message: '[[slow]] 집이 너무 엉망이에요' }, auth(conv)),
        (ev) => ev.event === 'tool_call',
      );
      turnId = r.headers.get('x-turn-id')!;
      // 턴이 tool을 부른 순간에 뒤에서 견적 요청 하나가 끝났다.
      const id = await request(conv, '도중');
      await until(() => ctx.db.query('SELECT 1 FROM notices WHERE outbox_id = $1', [id]), (x) => x.length === 1);
      await ctx.app.get(TurnService).running.get(turnId);
      const n = await ctx.db.query<any>('SELECT attached_message_id FROM notices WHERE conversation_id = $1', [conv]);
      expect(n).toEqual([{ attached_message_id: null }]);
      await send(conv, '9시로 할게요');
    } finally {
      h.restore();
    }
    for (const history of h.seen) {
      const api = toApiMessages(history);
      api.forEach((m, i) => {
        if (m.role !== 'assistant' || !Array.isArray(m.content) || !m.content.some((b) => b.type === 'tool_use')) return;
        expect(api[i + 1].role).toBe('user');
        expect((api[i + 1].content as any[])[0].type).toBe('tool_result');
      });
    }
    const last = h.seen.at(-1)!.filter((m) => m.role === 'user').at(-1) as any;
    expect(last.text).toMatch(/^\[알림\] .*\n\n9시로 할게요$/);
  });

  it('다른 대화의 토큰으로는 알림을 읽을 수 없고, after는 정수여야 한다', async () => {
    const mine = await store.create(base);
    const other = await store.create(base);
    const res = await fetch(`${base}/conversations/${mine}/notices`, { headers: auth(other) });
    expect([401, 403, 404]).toContain(res.status);
    const bad = await fetch(`${base}/conversations/${mine}/notices?after=abc`, { headers: auth(mine) });
    expect(bad.status).toBe(400);
  });

  it('정리 작업이 오래된 아웃박스 행을 지운 뒤에도 견적 확인은 알림으로 상태와 접수 번호를 답한다', async () => {
    const conv = await store.create(base);
    await send(conv, '이사 청소 현장 견적 받고 싶어요, 종로구 율곡로 1');
    const list = await until(() => notices(conv), (l) => l.length > 0);
    expect(list[0]).toMatchObject({ status: 'delivered' });
    const out = (await ctx.db.query<any>('SELECT id, result FROM outbox WHERE conversation_id = $1', [conv]))[0];
    await ctx.db.query(`UPDATE outbox SET delivered_at = now() - interval '31 days' WHERE id = $1`, [out.id]);
    await ctx.app.get(CleanupService).run();
    expect(await ctx.db.query('SELECT 1 FROM outbox WHERE id = $1', [out.id])).toEqual([]);

    const r = await send(conv, '견적 요청 어떻게 됐어요?');
    const checked = r.events.find((e: SseEvent) => e.event === 'tool_result' && e.data.name === 'check_estimate_request')!;
    expect(checked.data.status).toBe('succeeded');
    expect(checked.data.result).toMatchObject({
      requestId: out.id,
      status: 'delivered',
      reference: out.result.reference,
      archived: true,
    });
  });
});
