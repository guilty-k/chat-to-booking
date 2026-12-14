import { randomUUID } from 'node:crypto';
import { ToolRegistry } from '../src/tools/tool-registry';
import { createTestApp } from './helpers';
import { post, readSse, tokenStore } from './sse-client';

/**
 * 모델이 틀린 인자를 보내도 tool은 오류 결과(failed + error 코드)를 돌려주고, 예외로 턴을 죽이지 않으며,
 * 부수 효과(홀드·자리 수·아웃박스)를 남기지 않는다.
 */
describe('tool 입력 검증', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  let registry: ToolRegistry;
  const store = tokenStore();
  const auth = store.auth;
  let mine: { conv: string; turnId: string; slotId: string; pastSlotId: string; serviceId: string; bookingId: string };
  let otherBookingId: string;

  async function conversationWithHold() {
    const conv = await store.create(base);
    const first = await readSse(`${base}/conversations/${conv}/turns`, post({ message: '집이 너무 엉망이에요' }, auth(conv)));
    const slots = first.events.find((e) => e.event === 'tool_result' && e.data.name === 'list_slots')!.data.result;
    const hour = new Date(new Date(slots.slots[0].startsAt).getTime() + 9 * 3600_000).getUTCHours();
    const second = await readSse(`${base}/conversations/${conv}/turns`, post({ message: `${hour}시로 할게요, 종로구 율곡로 6` }, auth(conv)));
    const hold = second.events.find((e) => e.event === 'tool_result' && e.data.name === 'hold_booking')!.data.result;
    return { conv, turnId: second.headers.get('x-turn-id')!, serviceId: slots.serviceId as string, slotId: slots.slots[0].id as string, bookingId: hold.bookingId as string };
  }

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '1', HOLD_SWEEP_INTERVAL_MS: '0', OUTBOX_POLL_MS: '0' });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
    registry = ctx.app.get(ToolRegistry);
    const a = await conversationWithHold();
    otherBookingId = (await conversationWithHold()).bookingId;
    const past = await ctx.db.query<{ id: string }>(
      `INSERT INTO slots (id, service_id, starts_at, capacity) VALUES ($1, $2, now() - interval '1 day', 3) RETURNING id`,
      [`${a.serviceId}_past`, a.serviceId],
    );
    mine = { ...a, pastSlotId: past[0].id };
  });
  afterAll(async () => {
    await ctx.close();
  });

  const run = (name: string, args: unknown) =>
    registry.execute({ id: `call_${randomUUID()}`, name, args: args as Record<string, unknown> }, { conversationId: mine.conv, turnId: mine.turnId });
  const long = 'x'.repeat(5000);

  async function sideEffects() {
    const [b, s, o] = await Promise.all([
      ctx.db.query<{ n: number }>('SELECT count(*)::int AS n FROM bookings'),
      ctx.db.query<{ n: number }>('SELECT sum(reserved)::int AS n FROM slots'),
      ctx.db.query<{ n: number }>('SELECT count(*)::int AS n FROM outbox'),
    ]);
    return [b[0].n, s[0].n, o[0].n];
  }

  const cases: Array<[string, () => unknown, RegExp | string]> = [
    ['search_services', () => ({}), 'invalid_argument:query'],
    ['search_services', () => ({ query: 42 }), 'invalid_argument:query'],
    ['search_services', () => ({ query: long }), 'invalid_argument:query'],
    ['list_slots', () => ({ serviceId: 'nope' }), 'unknown_service'],
    ['list_slots', () => ({ serviceId: ['cleaning'] }), 'invalid_argument:serviceId'],
    ['hold_booking', () => ({ serviceId: mine.serviceId, slotId: 'nope', address: '종로구 율곡로 6' }), 'unknown_slot'],
    ['hold_booking', () => ({ serviceId: 'other', slotId: mine.slotId, address: '종로구 율곡로 6' }), 'unknown_slot'],
    ['hold_booking', () => ({ serviceId: mine.serviceId, slotId: mine.slotId, address: long }), 'invalid_argument:address'],
    ['hold_booking', () => ({ serviceId: mine.serviceId, slotId: mine.slotId }), 'invalid_argument:address'],
    ['hold_booking', () => ({ serviceId: mine.serviceId, slotId: mine.slotId, address: '종로구\u0000율곡로' }), 'invalid_argument:address'],
    ['hold_booking', () => null, 'invalid_argument:serviceId'],
    ['hold_booking', () => '문자열 인자', 'invalid_argument:serviceId'],
    ['cancel_booking', () => ({ bookingId: otherBookingId }), 'unknown_booking'],
    ['cancel_booking', () => ({ bookingId: 'not-a-uuid' }), 'unknown_booking'],
    ['cancel_booking', () => ({ bookingId: randomUUID() }), 'unknown_booking'],
    ['reschedule_booking', () => ({ bookingId: otherBookingId, slotId: mine.slotId }), 'unknown_booking'],
    ['reschedule_booking', () => ({ bookingId: mine.bookingId, slotId: 'nope' }), 'unknown_slot'],
    ['reschedule_booking', () => ({ bookingId: mine.bookingId, slotId: long }), 'invalid_argument:slotId'],
    ['request_onsite_estimate', () => ({ serviceId: 'nope', address: '종로구 율곡로 1' }), 'unknown_service'],
    ['request_onsite_estimate', () => ({ serviceId: mine.serviceId, address: '종로구 율곡로 1', note: long }), 'invalid_argument:note'],
    ['check_estimate_request', () => ({ requestId: 'nope' }), 'unknown_request'],
    ['check_estimate_request', () => ({ requestId: randomUUID() }), 'unknown_request'],
    ['no_such_tool', () => ({}), 'unknown_tool'],
  ];

  it.each(cases)('%s(%#)은 틀린 인자에 오류 결과를 돌려주고 부수 효과를 남기지 않는다', async (name, args, error) => {
    const before = await sideEffects();
    const out = await run(name, args());
    expect(out.status).toBe('failed');
    expect((out.result as { error: string }).error).toEqual(error);
    expect(await sideEffects()).toEqual(before);
  });

  it('지난 시각의 슬롯은 오류가 아니라 unavailable(past_slot)로 답하고 홀드를 잡지 않는다', async () => {
    const before = await sideEffects();
    const hold = await run('hold_booking', { serviceId: mine.serviceId, slotId: mine.pastSlotId, address: '종로구 율곡로 6' });
    expect(hold).toMatchObject({ status: 'succeeded', result: { status: 'unavailable', reason: 'past_slot' } });
    const change = await run('reschedule_booking', { bookingId: mine.bookingId, slotId: mine.pastSlotId });
    expect(change).toMatchObject({ status: 'succeeded', result: { status: 'unavailable', reason: 'past_slot' } });
    expect(await sideEffects()).toEqual(before);
  });

  it('고객 메시지에 NUL 문자가 있어도 500이 아니라 400이다', async () => {
    const res = await fetch(`${base}/conversations/${mine.conv}/turns`, post({ message: '안녕\u0000하세요' }, auth(mine.conv)));
    expect(res.status).toBe(400);
  });
});
