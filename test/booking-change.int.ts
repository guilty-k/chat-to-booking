import { BookingService } from '../src/booking/booking.service';
import { ToolRegistry } from '../src/tools/tool-registry';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

describe('대화로 예약 취소·변경', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  let tools: ToolRegistry;
  let bookings: BookingService;

  beforeAll(async () => {
    ctx = await createTestApp({ FAKE_LLM_TOKEN_DELAY_MS: '1', HOLD_SWEEP_INTERVAL_MS: '0' });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
    tools = ctx.app.get(ToolRegistry);
    bookings = ctx.app.get(BookingService);
  });
  afterAll(async () => {
    await ctx.close();
  });

  const store = tokenStore();
  const auth = store.auth;
  const newConversation = () => store.create(base);
  const send = (conv: string, message: string) =>
    readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth(conv)));
  const ofType = (events: SseEvent[], t: string) => events.filter((e) => e.event === t);
  const toolResult = (events: SseEvent[], name: string) =>
    ofType(events, 'tool_result').find((e) => e.data.name === name)?.data;
  const kstHour = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600_000).getUTCHours();
  const customer = (conv: string, id: string, action: 'confirm' | 'cancel') =>
    fetch(`${base}/bookings/${id}/${action}`, { method: 'POST', headers: auth(conv) });

  /** 대화로 빈 시간을 보고 첫 시간에 홀드한다. 다른 시각의 빈 시간도 돌려준다(변경용). */
  async function holdOnce(conv: string) {
    const first = await send(conv, '집이 너무 엉망이에요');
    const slots = toolResult(first.events, 'list_slots').result.slots as Array<{ id: string; startsAt: string }>;
    const hour = kstHour(slots[0].startsAt);
    const second = await send(conv, `${hour}시로 할게요, 종로구 율곡로 6`);
    const hold = toolResult(second.events, 'hold_booking').result;
    const other = slots.find((s) => kstHour(s.startsAt) !== hour)!;
    return { bookingId: hold.bookingId as string, slotId: slots[0].id, other };
  }

  /** 모든 슬롯의 reserved가 살아 있는 예약(홀드·확정) 수와 같아야 한다. */
  async function expectSlotsConsistent() {
    const bad = await ctx.db.query(
      `SELECT s.id, s.reserved, count(b.id) FILTER (WHERE b.status IN ('held', 'confirmed'))::int AS live
       FROM slots s LEFT JOIN bookings b ON b.slot_id = s.id
       GROUP BY s.id HAVING s.reserved <> count(b.id) FILTER (WHERE b.status IN ('held', 'confirmed'))`,
    );
    expect(bad).toEqual([]);
  }

  async function turnFor(conv: string): Promise<string> {
    const rows = await ctx.db.query<{ id: string }>(
      `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, gen_random_uuid()::text, 'completed') RETURNING id`,
      [conv],
    );
    return rows[0].id;
  }
  let callSeq = 0;
  const run = async (conv: string, name: string, args: Record<string, unknown>) =>
    tools.execute({ id: `t-${++callSeq}`, name, args }, { conversationId: conv, turnId: await turnFor(conv) });

  it('홀드는 대화로 취소되고 자리가 돌아온다', async () => {
    const conv = await newConversation();
    const { bookingId } = await holdOnce(conv);
    const r = await send(conv, '예약 취소해 주세요');
    expect(ofType(r.events, 'tool_call').map((e) => e.data.name)).toEqual(['list_bookings', 'cancel_booking']);
    expect(toolResult(r.events, 'cancel_booking').result).toMatchObject({ status: 'cancelled', bookingId });
    expect((await bookings.get(bookingId)).status).toBe('cancelled');
    await expectSlotsConsistent();
  });

  it('확정된 예약은 대화로 취소하지 않고 고객이 직접 취소한다', async () => {
    const conv = await newConversation();
    const { bookingId } = await holdOnce(conv);
    expect((await customer(conv, bookingId, 'confirm')).status).toBe(200);

    const r = await send(conv, '예약 취소할게요');
    expect(toolResult(r.events, 'cancel_booking').result).toMatchObject({ status: 'requires_customer_action' });
    expect((await bookings.get(bookingId)).status).toBe('confirmed');

    expect((await customer(conv, bookingId, 'cancel')).status).toBe(200);
    expect((await bookings.get(bookingId)).status).toBe('cancelled');
    await expectSlotsConsistent();
  });

  it('변경은 새 시간에 홀드를 잡고, 고객이 확정할 때 원래 예약이 취소된다', async () => {
    const conv = await newConversation();
    const { bookingId, other } = await holdOnce(conv);
    expect((await customer(conv, bookingId, 'confirm')).status).toBe(200);

    const r = await send(conv, `${kstHour(other.startsAt)}시로 바꿔 주세요`);
    expect(ofType(r.events, 'tool_call').map((e) => e.data.name)).toEqual([
      'list_bookings',
      'list_slots',
      'reschedule_booking',
    ]);
    const change = toolResult(r.events, 'reschedule_booking').result;
    expect(change).toMatchObject({ status: 'held', replacesBookingId: bookingId });
    // 확정 전에는 원래 예약이 그대로다.
    expect((await bookings.get(bookingId)).status).toBe('confirmed');
    await expectSlotsConsistent();

    expect((await customer(conv, change.bookingId, 'confirm')).status).toBe(200);
    expect((await bookings.get(bookingId)).status).toBe('cancelled');
    expect((await bookings.get(change.bookingId)).status).toBe('confirmed');
    await expectSlotsConsistent();
  });

  it('변경 홀드가 만료되면 원래 예약은 그대로 남는다', async () => {
    const conv = await newConversation();
    const { bookingId, other } = await holdOnce(conv);
    await customer(conv, bookingId, 'confirm');
    const change = (await run(conv, 'reschedule_booking', { bookingId, slotId: other.id })).result as any;
    await ctx.db.query(`UPDATE bookings SET hold_expires_at = now() - interval '1 second' WHERE id = $1`, [change.bookingId]);
    expect((await customer(conv, change.bookingId, 'confirm')).status).toBe(409);
    expect((await bookings.get(bookingId)).status).toBe('confirmed');
    await expectSlotsConsistent();
  });

  it('변경을 다시 요청하면 앞의 변경 홀드를 취소하고 새로 잡는다. 진행 중인 변경은 하나뿐이다', async () => {
    const conv = await newConversation();
    const { bookingId, slotId, other } = await holdOnce(conv);
    const first = (await run(conv, 'reschedule_booking', { bookingId, slotId: other.id })).result as any;
    expect(first.status).toBe('held');
    // 변경 홀드의 ID로 다시 바꿔 달라고 해도 원래 예약의 변경으로 다룬다.
    const slots = ((await run(conv, 'list_slots', { serviceId: (await bookings.get(bookingId)).service_id })).result as any)
      .slots as Array<{ id: string }>;
    const third = slots.find((s) => s.id !== slotId && s.id !== other.id)!;
    const second = (await run(conv, 'reschedule_booking', { bookingId: first.bookingId, slotId: third.id })).result as any;
    expect(second).toMatchObject({ status: 'held', replacesBookingId: bookingId, replacedPendingChange: first.bookingId });
    expect((await bookings.get(first.bookingId)).status).toBe('cancelled');
    const pending = await ctx.db.query(`SELECT id FROM bookings WHERE replaces_booking_id = $1 AND status = 'held'`, [
      bookingId,
    ]);
    expect(pending).toHaveLength(1);
    await expectSlotsConsistent();
  });

  it('원래 예약을 고객이 취소하면 진행 중인 변경 홀드도 같이 취소된다', async () => {
    const conv = await newConversation();
    const { bookingId, other } = await holdOnce(conv);
    await customer(conv, bookingId, 'confirm');
    const change = (await run(conv, 'reschedule_booking', { bookingId, slotId: other.id })).result as any;
    expect((await customer(conv, bookingId, 'cancel')).status).toBe(200);
    expect((await bookings.get(change.bookingId)).status).toBe('cancelled');
    await expectSlotsConsistent();
  });

  it('다른 대화의 예약은 tool이 찾지 못한다', async () => {
    const mine = await newConversation();
    const { bookingId, other } = await holdOnce(mine);
    const stranger = await newConversation();
    expect(await run(stranger, 'cancel_booking', { bookingId })).toMatchObject({
      status: 'failed',
      result: { error: 'unknown_booking' },
    });
    expect(await run(stranger, 'reschedule_booking', { bookingId, slotId: other.id })).toMatchObject({
      status: 'failed',
      result: { error: 'unknown_booking' },
    });
    expect(((await run(stranger, 'list_bookings', {})).result as any).bookings).toEqual([]);
    expect(await run(stranger, 'cancel_booking', { bookingId: 'not-a-uuid' })).toMatchObject({
      result: { error: 'unknown_booking' },
    });
    expect((await bookings.get(bookingId)).status).toBe('held');
  });

  it('같은 예약에 변경 요청이 동시에 여러 개 와도 진행 중인 변경은 하나만 남는다', async () => {
    const conv = await newConversation();
    const { bookingId, slotId } = await holdOnce(conv);
    await customer(conv, bookingId, 'confirm');
    const slots = ((await run(conv, 'list_slots', { serviceId: (await bookings.get(bookingId)).service_id })).result as any)
      .slots as Array<{ id: string }>;
    const targets = slots.filter((s) => s.id !== slotId).slice(0, 4);
    const results = await Promise.all(targets.map((s) => run(conv, 'reschedule_booking', { bookingId, slotId: s.id })));
    expect(results.every((r) => r.status === 'succeeded')).toBe(true);
    const pending = await ctx.db.query(`SELECT id FROM bookings WHERE replaces_booking_id = $1 AND status = 'held'`, [
      bookingId,
    ]);
    expect(pending).toHaveLength(1);
    await expectSlotsConsistent();
  });

  it('변경 확정과 원래 예약 취소가 동시에 와도 교착 없이 한쪽 결과로 끝난다', async () => {
    const outcomes = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const conv = await newConversation();
      const { bookingId, other } = await holdOnce(conv);
      await customer(conv, bookingId, 'confirm');
      const change = (await run(conv, 'reschedule_booking', { bookingId, slotId: other.id })).result as any;
      expect(change.status).toBe('held');
      const [a, b] = await Promise.all([
        customer(conv, change.bookingId, 'confirm'),
        customer(conv, bookingId, 'cancel'),
      ]);
      expect([200, 409]).toContain(a.status);
      expect(b.status).toBe(200);
      const root = (await bookings.get(bookingId)).status;
      const next = (await bookings.get(change.bookingId)).status;
      // 확정이 먼저면 새 시간만 남고(원래 예약은 확정 때 취소), 취소가 먼저면 둘 다 취소다.
      expect(root).toBe('cancelled');
      expect(['confirmed', 'cancelled']).toContain(next);
      outcomes.add(next);
      // 쓴 슬롯을 비워 다음 반복이 같은 시간을 다시 쓸 수 있게 한다.
      if (next === 'confirmed') await customer(conv, change.bookingId, 'cancel');
    }
    await expectSlotsConsistent();
    expect(outcomes.size).toBeGreaterThan(0);
  });

  it('다른 서비스의 슬롯으로도 바꿀 수 있고, 새 홀드는 그 서비스·가격을 따르며 확정하면 원래 예약이 취소된다', async () => {
    const conv = await newConversation();
    const { bookingId } = await holdOnce(conv);
    expect((await customer(conv, bookingId, 'confirm')).status).toBe(200);
    const original = await bookings.get(bookingId);

    // 빈 시간은 list_slots가 만든다(모델이 다른 서비스의 빈 시간을 보는 흐름과 같다).
    await run(conv, 'list_slots', { serviceId: 'svc_move_clean' });
    const target = (
      await ctx.db.query<{ id: string; base_price: number; name: string }>(
        `SELECT sl.id, sv.base_price, sv.name FROM slots sl JOIN services sv ON sv.id = sl.service_id
         WHERE sl.service_id = 'svc_move_clean' AND sl.starts_at > now() AND sl.reserved < sl.capacity ORDER BY sl.starts_at LIMIT 1`,
      )
    )[0];
    const r = await run(conv, 'reschedule_booking', { bookingId, slotId: target.id });
    expect(r.result).toMatchObject({
      status: 'held',
      replacesBookingId: bookingId,
      serviceId: 'svc_move_clean',
      serviceName: target.name,
      serviceChanged: true,
      price: target.base_price,
      previousPrice: original.price,
    });
    const changeId = (r.result as any).bookingId;
    const held = await bookings.get(changeId);
    expect(held).toMatchObject({ service_id: 'svc_move_clean', price: target.base_price, address: original.address });
    await expectSlotsConsistent();

    expect((await customer(conv, changeId, 'confirm')).status).toBe(200);
    expect((await bookings.get(bookingId)).status).toBe('cancelled');
    expect((await bookings.get(changeId)).status).toBe('confirmed');
    await expectSlotsConsistent();
  });

  it('같은 서비스로 바꾸면 serviceChanged는 false이고 가격은 그대로다', async () => {
    const conv = await newConversation();
    const { bookingId, other } = await holdOnce(conv);
    const r = await run(conv, 'reschedule_booking', { bookingId, slotId: other.id });
    const original = await bookings.get(bookingId);
    expect(r.result).toMatchObject({ status: 'held', serviceChanged: false, price: original.price, previousPrice: original.price });
  });
});
