import { LLM_PRIMARY, LlmMessage, LlmProvider } from '../src/llm/types';
import { toApiMessages } from '../src/llm/anthropic.provider';
import { TurnService } from '../src/turns/turn.service';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

describe('턴이 끊긴 자리의 tool 기록', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  let turns: TurnService;

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '1', HOLD_SWEEP_INTERVAL_MS: '0' });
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

  it('tool 결과 메시지는 실행 기록·부수 효과와 같은 트랜잭션에서 쓴다', async () => {
    const conv = await store.create(base);
    await send(conv, '집이 너무 엉망이에요');
    const first = await send(conv, '9시로 할게요, 종로구 율곡로 6');
    const hold = first.events.find((e: SseEvent) => e.event === 'tool_result' && e.data.name === 'hold_booking')!;
    expect(hold).toBeDefined();
    // 같은 트랜잭션에서 쓴 행은 xmin(쓴 트랜잭션 ID)이 같다.
    // (예약 행은 tool 실행의 SAVEPOINT 안에서 쓰여 하위 트랜잭션 ID를 받으므로 xmin으로는 비교할 수 없다.)
    const rows = await ctx.db.query<{ name: string; same_tx: boolean }>(
      `SELECT te.name, te.xmin::text = m.xmin::text AS same_tx
       FROM tool_executions te
       JOIN messages m ON m.conversation_id = te.conversation_id AND m.role = 'tool' AND m.content->>'toolCallId' = te.tool_call_id
       WHERE te.conversation_id = $1`,
      [conv],
    );
    expect(rows.map((r) => r.name).sort()).toEqual(['hold_booking', 'list_slots', 'search_services']);
    expect(rows.every((r) => r.same_tx)).toBe(true);
  });

  it('끊긴 턴이 남긴 결과 없는 tool call은 다음 턴에서 실행 기록의 결과나 not_executed로 메운다', async () => {
    const conv = await store.create(base);
    // 끊긴 턴을 DB에 그대로 만든다: assistant가 tool 둘을 불렀고, 첫째는 실행·커밋됐지만 결과 메시지를 쓰기 전에 죽었다.
    const deadTurn = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO turns (conversation_id, idempotency_key, status, error_code) VALUES ($1, 'dead', 'failed', 'owner_lost') RETURNING id`,
        [conv],
      )
    )[0].id;
    const insertMsg = (role: string, content: unknown) =>
      ctx.db.query(`INSERT INTO messages (conversation_id, turn_id, role, content) VALUES ($1, $2, $3, $4)`, [
        conv,
        deadTurn,
        role,
        content,
      ]);
    await insertMsg('user', { text: '에어컨에서 냄새가 나요' });
    await insertMsg('assistant', {
      text: '찾아볼게요.',
      toolCalls: [
        { id: 'dead_search', name: 'search_services', args: { query: '에어컨' } },
        { id: 'dead_slots', name: 'list_slots', args: { serviceId: 'svc_aircon' } },
      ],
    });
    const executed = { services: [{ id: 'svc_aircon', name: '벽걸이 에어컨 분해 세척', basePrice: 70000, durationMin: 90, matched: ['에어컨'] }] };
    await ctx.db.query(
      `INSERT INTO tool_executions (conversation_id, tool_call_id, turn_id, name, args, status, result, finished_at)
       VALUES ($1, 'dead_search', $2, 'search_services', '{}', 'succeeded', $3, now())`,
      [conv, deadTurn, JSON.stringify(executed)],
    );

    const primary = ctx.app.get<LlmProvider>(LLM_PRIMARY);
    const seen: LlmMessage[][] = [];
    const orig = primary.stream.bind(primary);
    const spy = jest.spyOn(primary, 'stream').mockImplementation((req) => {
      seen.push(JSON.parse(JSON.stringify(req.messages)));
      return orig(req);
    });
    try {
      const r = await send(conv, '다시 알려 주세요');
      expect(r.events.at(-1)!.event).toBe('turn_completed');
      await turns.running.get(r.headers.get('x-turn-id')!);
    } finally {
      spy.mockRestore();
    }

    const history = seen[0];
    expect(history.slice(0, 5)).toEqual([
      { role: 'user', text: '에어컨에서 냄새가 나요' },
      expect.objectContaining({ role: 'assistant' }),
      { role: 'tool', toolCallId: 'dead_search', name: 'search_services', result: executed },
      {
        role: 'tool',
        toolCallId: 'dead_slots',
        name: 'list_slots',
        result: { error: 'not_executed', message: '응답이 끊겨 이 요청은 실행되지 않았습니다.' },
      },
      { role: 'user', text: '다시 알려 주세요' },
    ]);
    // 실제 모델로 보낼 형식에서도 tool_use 다음 메시지에 tool_result 둘이 있다.
    const api = toApiMessages(history);
    expect(api[2]).toMatchObject({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'dead_search' },
        { type: 'tool_result', tool_use_id: 'dead_slots' },
      ],
    });
    // DB의 기록은 바꾸지 않는다(메우는 것은 모델에 넘길 기록뿐).
    const stored = await ctx.db.query(`SELECT 1 FROM messages WHERE turn_id = $1 AND role = 'tool'`, [deadTurn]);
    expect(stored).toHaveLength(0);
  });
});
