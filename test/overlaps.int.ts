import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

/** 여러 기능이 겹친 경로. 각 기능의 테스트 파일은 한 기능씩만 본다. */
describe('겹친 경로', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  const store = tokenStore();
  const auth = store.auth;

  beforeAll(async () => {
    ctx = await createTestApp({
      FAKE_LLM_TOKEN_DELAY_MS: '2',
      HOLD_SWEEP_INTERVAL_MS: '0',
      RATE_TURNS_PER_CONVERSATION: '2',
      RATE_TURNS_WINDOW_SEC: '3600',
    });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    await ctx.close();
  });

  const turnUrl = (conv: string) => `${base}/conversations/${conv}/turns`;
  const send = (conv: string, message: string, key?: string) =>
    readSse(turnUrl(conv), post({ message }, { ...auth(conv), ...(key ? { 'idempotency-key': key } : {}) }));
  const kstHour = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600_000).getUTCHours();
  const result = (events: SseEvent[], name: string) => events.find((e) => e.event === 'tool_result' && e.data.name === name)?.data.result;

  it('알림 + 같은 키 재생: 재생은 그 사이 생긴 알림을 붙이지 않고, 다음 새 메시지가 붙인다', async () => {
    const conv = await store.create(base);
    await send(conv, '안녕하세요', 'first');
    await ctx.db.query(`INSERT INTO notices (conversation_id, status, text) VALUES ($1, 'delivered', '접수됐습니다')`, [conv]);
    const replay = await send(conv, '안녕하세요', 'first');
    expect(replay.headers.get('x-idempotent-replay')).toBe('true');
    expect((await ctx.db.query(`SELECT attached_message_id FROM notices WHERE conversation_id = $1`, [conv]))[0]).toEqual({
      attached_message_id: null,
    });
    await send(conv, '고마워요', 'second');
    const attached = await ctx.db.query<{ text: string }>(
      `SELECT m.content->>'text' AS text FROM notices n JOIN messages m ON m.id = n.attached_message_id WHERE n.conversation_id = $1`,
      [conv],
    );
    expect(attached).toEqual([{ text: '고마워요' }]);
  });

  it('요청 한도 + 이어받기: 대화 한도를 다 써도 이미 시작한 턴은 이어받을 수 있다', async () => {
    const conv = await store.create(base);
    const first = await send(conv, '안녕하세요');
    await send(conv, '반가워요');
    expect((await fetch(turnUrl(conv), post({ message: '세 번째' }, auth(conv)))).status).toBe(429);
    const resumed = await readSse(`${base}/turns/${first.headers.get('x-turn-id')}/events`, { headers: auth(conv) });
    expect(resumed.events.at(-1)!.event).toBe('turn_completed');
  });

  it('토큰 폐기 + 진행 중인 스트림: 열린 스트림은 턴 끝까지 받고, 그 뒤 이어받기·취소는 401', async () => {
    const conv = await store.create(base);
    const stream = readSse(turnUrl(conv), post({ message: '[[slow]] 길게 말해 주세요' }, auth(conv)));
    await new Promise((r) => setTimeout(r, 150));
    expect((await fetch(`${base}/conversations/${conv}/token`, { method: 'DELETE', headers: auth(conv) })).status).toBe(204);
    const r = await stream;
    expect(r.events.at(-1)!.event).toBe('turn_completed');
    const turnId = r.headers.get('x-turn-id')!;
    for (const res of [
      await fetch(`${base}/turns/${turnId}/events`, { headers: auth(conv) }),
      await fetch(`${base}/turns/${turnId}/cancel`, { method: 'POST', headers: auth(conv) }),
    ]) {
      expect(res.status).toBe(401);
      expect(((await res.json()) as { code: string }).code).toBe('token_revoked');
    }
  });

  /** 확정된 예약 하나와, 그 예약과 다른 시각 하나를 만든다. */
  async function confirmedBooking() {
    const conv = await store.create(base);
    const first = await send(conv, '집이 너무 엉망이에요');
    const slots = result(first.events, 'list_slots').slots as Array<{ startsAt: string }>;
    const hours = [...new Set(slots.map((s) => kstHour(s.startsAt)))];
    const held = await send(conv, `${hours[0]}시로 할게요, 종로구 율곡로 6`);
    const bookingId = result(held.events, 'hold_booking').bookingId as string;
    expect((await fetch(`${base}/bookings/${bookingId}/confirm`, { method: 'POST', headers: auth(conv) })).status).toBe(200);
    await ctx.db.query(`DELETE FROM rate_limits WHERE key = $1`, [`turn:conv:${conv}`]);
    return { conv, bookingId, otherHour: hours[1] };
  }
  const cancel = (conv: string, id: string) => fetch(`${base}/bookings/${id}/cancel`, { method: 'POST', headers: auth(conv) });
  async function expectConsistent(conv: string, bookingId: string) {
    const rows = await ctx.db.query<{ id: string; status: string; replaces_booking_id: string | null }>(
      'SELECT id, status, replaces_booking_id FROM bookings WHERE conversation_id = $1',
      [conv],
    );
    expect(rows.find((b) => b.id === bookingId)!.status).toBe('cancelled');
    expect(rows.filter((b) => b.replaces_booking_id === bookingId && b.status === 'held')).toEqual([]);
    const bad = await ctx.db.query(
      `SELECT s.id FROM slots s LEFT JOIN bookings x ON x.slot_id = s.id
       GROUP BY s.id HAVING s.reserved <> count(x.id) FILTER (WHERE x.status IN ('held', 'confirmed'))`,
    );
    expect(bad).toEqual([]);
  }

  // 변경 tool은 원래 예약을 FOR UPDATE로 잠그고 상태를 다시 보므로, 동시에 와도 결과는 아래 두 순서 중 하나다.
  it('서비스 변경 + 원래 예약 취소(취소가 먼저): 변경은 booking_closed로 거절된다', async () => {
    const { conv, bookingId, otherHour } = await confirmedBooking();
    expect((await cancel(conv, bookingId)).status).toBe(200);
    const change = await send(conv, `${otherHour}시로 바꿔 주세요`);
    expect(change.events.at(-1)!.event).toBe('turn_completed');
    // 취소된 예약은 목록에서 바꿀 대상이 아니거나, 바꾸려 하면 booking_closed다. 어느 쪽이든 새 홀드는 없다.
    const r = result(change.events, 'reschedule_booking');
    if (r) expect(r).toMatchObject({ status: 'unavailable', reason: 'booking_closed' });
    await expectConsistent(conv, bookingId);
  });

  it('서비스 변경 + 원래 예약 취소(변경 홀드가 먼저): 취소가 진행 중인 변경 홀드도 닫고 자리를 돌려놓는다', async () => {
    const { conv, bookingId, otherHour } = await confirmedBooking();
    const change = await send(conv, `${otherHour}시로 바꿔 주세요`);
    const hold = result(change.events, 'reschedule_booking');
    expect(hold).toMatchObject({ status: 'held', replacesBookingId: bookingId });
    expect((await cancel(conv, bookingId)).status).toBe(200);
    await expectConsistent(conv, bookingId);
    // 취소된 원래 예약의 변경 홀드는 확정할 수 없다.
    const late = await fetch(`${base}/bookings/${hold.bookingId}/confirm`, { method: 'POST', headers: auth(conv) });
    expect(late.status).toBe(409);
  });
});
