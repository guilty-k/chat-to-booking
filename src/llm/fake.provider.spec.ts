import { changeIntent, decide, extractAddress, FakeLlmProvider, parseFaults, stripFaults } from './fake.provider';
import { customerText } from './fake.provider';
import { LlmEvent, ProviderError } from './types';

async function collect(it: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

describe('FakeLlmProvider', () => {
  const req = (text: string) => ({
    system: '',
    messages: [{ role: 'user' as const, text }],
    tools: [],
    signal: new AbortController().signal,
  });

  it('장애 표식을 읽는다', () => {
    expect(parseFaults('[[fail:503x2]] 안녕')).toMatchObject({ failStatus: 503, failTimes: 2 });
    expect(parseFaults('[[hang]]').hang).toBe(true);
    expect(stripFaults('[[slow]] 집이 엉망')).toBe('집이 엉망');
  });

  it('같은 기록이면 같은 응답을 낸다(재시도해도 tool call ID가 같다)', () => {
    const msgs = [{ role: 'user' as const, text: '집이 너무 엉망이에요' }];
    const tools = ['search_services', 'list_slots', 'hold_booking'];
    expect(decide(msgs, tools)).toEqual(decide(msgs, tools));
    expect(decide(msgs, tools).toolCalls[0]).toMatchObject({ name: 'search_services' });
  });

  it('fail:503x1이면 첫 호출만 retryable 오류이고 두 번째는 정상', async () => {
    const p = new FakeLlmProvider('t', 1);
    await expect(collect(p.stream(req('[[fail:503x1]] 안녕')))).rejects.toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
    const events = await collect(p.stream(req('[[fail:503x1]] 안녕')));
    expect(events.at(-1)).toEqual({ type: 'end' });
  });

  it('취소 신호를 받으면 aborted로 멈춘다', async () => {
    const p = new FakeLlmProvider('t', 1);
    const ac = new AbortController();
    const pending = collect(p.stream({ ...req('[[hang]]'), signal: ac.signal }));
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(ProviderError);
  });

  it('주소를 뽑는다', () => {
    expect(extractAddress('내일 10시, 종로구 율곡로 1')).toBe('종로구 율곡로 1');
    expect(extractAddress('내일 10시요')).toBe('주소 미입력');
  });

  it('취소·변경 요청을 가려낸다', () => {
    expect(changeIntent('예약 취소해 주세요')).toEqual({ kind: 'cancel' });
    expect(changeIntent('13시로 바꿔 주세요')).toEqual({ kind: 'change', hour: 13 });
    expect(changeIntent('시간 변경하고 싶어요')).toEqual({ kind: 'change', hour: undefined });
    expect(changeIntent('10시로 할게요, 종로구 율곡로 6')).toEqual({ kind: 'none' });
  });

  it('취소·변경 요청은 시간을 말해도 새 홀드가 아니라 예약 목록부터 본다', () => {
    const tools = ['search_services', 'list_slots', 'hold_booking', 'list_bookings', 'cancel_booking', 'reschedule_booking'];
    const msgs = [
      { role: 'tool' as const, toolCallId: 'a', name: 'list_slots', result: { serviceId: 's', slots: [] } },
      { role: 'user' as const, text: '13시로 바꿔 주세요' },
    ];
    expect(decide(msgs, tools).toolCalls[0]).toMatchObject({ name: 'list_bookings' });
  });
});

describe('customerText', () => {
  it('앞에 붙은 알림 줄만 빼고 고객의 말을 남긴다', () => {
    expect(customerText('[알림] 현장 견적 요청이 접수됐습니다.\n[알림] 둘째\n\n고마워요')).toBe('고마워요');
    expect(customerText('고마워요 [알림] 아님')).toBe('고마워요 [알림] 아님');
    expect(customerText('견적 받고 싶어요')).toBe('견적 받고 싶어요');
  });
});
