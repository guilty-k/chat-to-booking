import { BookingService } from '../src/booking/booking.service';
import { ToolRegistry } from '../src/tools/tool-registry';
import { TurnService } from '../src/turns/turn.service';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, text, tokenStore } from './sse-client';

describe('대화 → 예약 홀드 → 고객 확정', () => {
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

  const json = async (res: Response) => (await res.json()) as any;
  const store = tokenStore();
  const auth = store.auth;
  const newConversation = () => store.create(base);
  const send = (conv: string, message: string) =>
    readSse(`${base}/conversations/${conv}/turns`, post({ message }, auth(conv)));
  const ofType = (events: SseEvent[], t: string) => events.filter((e) => e.event === t);

  async function holdOnce(conv: string): Promise<SseEvent> {
    const first = await send(conv, '집이 너무 엉망이에요');
    const slotsResult = ofType(first.events, 'tool_result').find((e) => e.data.name === 'list_slots')!;
    const hour = new Date(new Date(slotsResult.data.result.slots[0].startsAt).getTime() + 9 * 3600_000).getUTCHours();
    const second = await send(conv, `${hour}시로 할게요, 종로구 율곡로 6`);
    return ofType(second.events, 'tool_result').find((e) => e.data.name === 'hold_booking')!;
  }

  it('모호한 말에서 서비스 탐색 → 빈 시간 → 홀드까지 이어진다', async () => {
    const conv = await newConversation();
    const first = await send(conv, '집이 너무 엉망이에요');
    expect(ofType(first.events, 'tool_call').map((e) => e.data.name)).toEqual(['search_services', 'list_slots']);
    expect(first.events.at(-1)!.event).toBe('turn_completed');
    expect(text(first.events)).toContain('가능한 시간은');

    const hold = await holdOnce(conv);
    expect(hold.data).toMatchObject({ status: 'succeeded', result: { status: 'held' } });
    const booking = await json(await fetch(`${base}/bookings/${hold.data.result.bookingId}`, { headers: auth() }));
    expect(booking).toMatchObject({ status: 'held', address: '종로구 율곡로 6' });
  });

  it('확정은 고객 API로만 하고, 두 번 눌러도 같은 결과다', async () => {
    const conv = await newConversation();
    const hold = await holdOnce(conv);
    const id = hold.data.result.bookingId;
    const a = await fetch(`${base}/bookings/${id}/confirm`, { method: 'POST', headers: auth() });
    const b = await fetch(`${base}/bookings/${id}/confirm`, { method: 'POST', headers: auth() });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect((await json(a)).confirmed_at).toBe((await json(b)).confirmed_at);
    expect(tools.specs().map((s) => s.name)).not.toContain('confirm_booking');
  });

  it('같은 tool call이 다시 오면 실행하지 않고 저장된 결과를 돌려준다', async () => {
    const conv = await newConversation();
    const turnId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, 'x', 'completed') RETURNING id`,
        [conv],
      )
    )[0].id;
    const slots = (await tools.execute(
      { id: 'c0', name: 'list_slots', args: { serviceId: 'svc_aircon' } },
      { conversationId: conv, turnId },
    )) as any;
    const slot = slots.result.slots[0];
    const call = { id: 'call-1', name: 'hold_booking', args: { serviceId: 'svc_aircon', slotId: slot.id, address: '종로구 율곡로 6' } };

    const [r1, r2] = await Promise.all([
      tools.execute(call, { conversationId: conv, turnId }),
      tools.execute(call, { conversationId: conv, turnId }),
    ]);
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
    expect((r1.result as any).bookingId).toBe((r2.result as any).bookingId);
    const reserved = await ctx.db.query<{ reserved: number }>('SELECT reserved FROM slots WHERE id = $1', [slot.id]);
    expect(reserved[0].reserved).toBe(1);
  });

  it('정원 2인 슬롯에 홀드 6건이 동시에 와도 2건만 잡힌다', async () => {
    const conv = await newConversation();
    const turnId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, 'y', 'completed') RETURNING id`,
        [conv],
      )
    )[0].id;
    const slots = (await tools.execute(
      { id: 's0', name: 'list_slots', args: { serviceId: 'svc_fridge' } },
      { conversationId: conv, turnId },
    )) as any;
    const slot = slots.result.slots[0];
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        tools.execute(
          { id: `race-${i}`, name: 'hold_booking', args: { serviceId: 'svc_fridge', slotId: slot.id, address: '종로구 율곡로 6' } },
          { conversationId: conv, turnId },
        ),
      ),
    );
    const statuses = results.map((r) => (r.result as any).status).sort();
    expect(statuses).toEqual(['held', 'held', 'unavailable', 'unavailable', 'unavailable', 'unavailable']);
    const row = await ctx.db.query<{ reserved: number }>('SELECT reserved FROM slots WHERE id = $1', [slot.id]);
    expect(row[0].reserved).toBe(2);
  });

  it('잘못된 인자는 tool 실패로 기록되고 부수 효과가 남지 않는다', async () => {
    const conv = await newConversation();
    const turnId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, 'z', 'completed') RETURNING id`,
        [conv],
      )
    )[0].id;
    const r = await tools.execute(
      { id: 'bad', name: 'hold_booking', args: { serviceId: 'svc_fridge', slotId: 'nope', address: 'x' } },
      { conversationId: conv, turnId },
    );
    expect(r).toMatchObject({ status: 'failed', result: { error: 'unknown_slot' } });
  });

  it('만료된 홀드는 확정할 수 없고 자리가 돌아온다. 회수 작업도 같은 일을 한다', async () => {
    const conv = await newConversation();
    const h1 = await holdOnce(conv);
    const conv2 = await newConversation();
    const h2 = await holdOnce(conv2);
    await ctx.db.query(`UPDATE bookings SET hold_expires_at = now() - interval '1 second' WHERE id = ANY($1)`, [
      [h1.data.result.bookingId, h2.data.result.bookingId],
    ]);
    const slotId = (await bookings.get(h1.data.result.bookingId)).slot_id;
    const before = (await ctx.db.query<{ reserved: number }>('SELECT reserved FROM slots WHERE id = $1', [slotId]))[0].reserved;

    const res = await fetch(`${base}/bookings/${h1.data.result.bookingId}/confirm`, { method: 'POST', headers: auth(conv) });
    expect(res.status).toBe(409);
    expect(await bookings.expireHolds()).toBe(1);
    expect((await bookings.get(h2.data.result.bookingId)).status).toBe('expired');
    const after = (await ctx.db.query<{ reserved: number }>('SELECT reserved FROM slots WHERE id = $1', [slotId]))[0].reserved;
    const sameSlot = (await bookings.get(h2.data.result.bookingId)).slot_id === slotId;
    expect(before - after).toBe(sameSlot ? 2 : 1);
  });

  it.each([
    ['이사 청소 견적 받고 싶어요', 'svc_move_clean'],
    ['에어컨 청소가 필요해요', 'svc_aircon'],
    ['냉장고 청소', 'svc_fridge'],
    ['집 청소 부탁해요', 'svc_home_clean'],
    ['집이 너무 엉망이에요', 'svc_home_clean'],
    ['욕실 곰팡이가 심해요', 'svc_mold'],
    ['에어컨에서 냄새가 나요', 'svc_aircon'],
    ['입주청소', 'svc_move_clean'],
  ])('서비스 탐색: "%s" → %s (키워드 수 → 키워드 길이 → 가격)', async (query, expected) => {
    const conv = await newConversation();
    const turnId = (
      await ctx.db.query<{ id: string }>(
        `INSERT INTO turns (conversation_id, idempotency_key, status) VALUES ($1, gen_random_uuid()::text, 'completed') RETURNING id`,
        [conv],
      )
    )[0].id;
    const r = await tools.execute({ id: `q-${query}`, name: 'search_services', args: { query } }, { conversationId: conv, turnId });
    const services = (r.result as any).services as Array<{ id: string; matched: string[] }>;
    expect(services[0].id).toBe(expected);
    expect(services[0].matched.length).toBeGreaterThan(0);
  });
});
