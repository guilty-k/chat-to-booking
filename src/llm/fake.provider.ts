import { LlmEvent, LlmMessage, LlmProvider, LlmRequest, ProviderError, ToolCall } from './types';

/**
 * 결정적으로 움직이는 가짜 LLM. 실제 모델 없이 스트리밍·tool 실행·장애 처리를 시험하려고 둔다.
 *
 * 사용자 메시지에 아래 표식을 넣으면 장애를 흉내 낸다(데모·테스트용).
 *   [[fail:503]]   이 공급자 호출마다 첫 토큰 전에 503
 *   [[fail:503x2]] 처음 2번만 503
 *   [[hang]]       첫 토큰 전에 멈춤 (timeout 확인)
 *   [[stall]]      몇 토큰 낸 뒤 멈춤 (idle timeout 확인)
 *   [[slow]]       토큰 사이 지연을 길게
 *   [[midfail]]    몇 토큰 낸 뒤 503 (출력 뒤 실패)
 *   [[fail-all:503]] 보조 공급자까지 모두 503
 *   [[fail-after-tool:529]] tool 결과를 넘기는 호출(같은 턴의 두 번째 모델 호출)마다 실패
 * 상태 코드의 재시도 여부는 실제 공급자와 같다: 408·409·429·5xx만 다시 보내도 되는 오류다.
 *
 * 표식은 기본 공급자(injectFaults=true)에만 적용된다. 보조 공급자는 fail-all만 따른다.
 */
export class FakeLlmProvider implements LlmProvider {
  private calls = new Map<string, number>();

  constructor(
    readonly name = 'fake',
    private readonly tokenDelayMs = Number(process.env.FAKE_LLM_TOKEN_DELAY_MS ?? 15),
    private readonly injectFaults = true,
  ) {}

  async *stream(req: LlmRequest): AsyncIterable<LlmEvent> {
    const lastUser = [...req.messages].reverse().find((m) => m.role === 'user') as
      | { role: 'user'; text: string }
      | undefined;
    const userText = customerText(lastUser?.text ?? '');
    const all = parseFaults(userText);
    const faults: Faults = this.injectFaults
      ? all
      : { failStatus: all.failAll, failTimes: undefined };
    if (this.injectFaults && all.failAll) faults.failStatus = all.failAll;

    const callKey = `${userText}#${req.messages.length}`;
    const n = (this.calls.get(callKey) ?? 0) + 1;
    this.calls.set(callKey, n);

    const afterTool = req.messages.at(-1)?.role === 'tool';
    const status =
      faults.failStatus && (faults.failTimes === undefined || n <= faults.failTimes)
        ? faults.failStatus
        : this.injectFaults && afterTool
          ? all.failAfterTool
          : undefined;
    if (status) {
      await sleep(this.tokenDelayMs, req.signal);
      throw fakeHttpError(this.name, status);
    }
    if (faults.hang) await sleep(60_000, req.signal);

    const plan = decide(req.messages, req.tools.map((t) => t.name));
    const delay = faults.slow ? this.tokenDelayMs * 20 : this.tokenDelayMs;

    let emitted = 0;
    for (const chunk of chunkText(plan.text)) {
      await sleep(delay, req.signal);
      yield { type: 'text', text: chunk };
      emitted++;
      if (faults.stall && emitted === 3) await sleep(60_000, req.signal);
      if (faults.midfail && emitted === 3) {
        throw new ProviderError('unavailable', `${this.name}: HTTP 503 (mid-stream)`, true);
      }
    }
    for (const call of plan.toolCalls) {
      await sleep(delay, req.signal);
      yield { type: 'tool_call', call };
    }
    yield { type: 'end' };
  }
}

/** 실제 공급자 어댑터(anthropic.provider)와 같은 분류로 HTTP 오류를 만든다. */
export function fakeHttpError(name: string, status: number): ProviderError {
  const retryable = status === 408 || status === 409 || status === 429 || status >= 500;
  const code = status === 429 ? 'rate_limited' : retryable ? 'unavailable' : 'bad_request';
  return new ProviderError(code, `${name}: HTTP ${status} (request_id=req_fake_${status})`, retryable);
}

interface Faults {
  failAfterTool?: number;
  failStatus?: number;
  failTimes?: number;
  hang?: boolean;
  stall?: boolean;
  slow?: boolean;
  midfail?: boolean;
  failAll?: number;
}

export function parseFaults(text: string): Faults {
  const f: Faults = {};
  const fail = /\[\[fail:(\d{3})(?:x(\d+))?\]\]/.exec(text);
  if (fail) {
    f.failStatus = Number(fail[1]);
    if (fail[2]) f.failTimes = Number(fail[2]);
  }
  const afterTool = /\[\[fail-after-tool:(\d{3})\]\]/.exec(text);
  if (afterTool) f.failAfterTool = Number(afterTool[1]);
  const failAll = /\[\[fail-all:(\d{3})\]\]/.exec(text);
  if (failAll) f.failAll = Number(failAll[1]);
  f.hang = text.includes('[[hang]]');
  f.stall = text.includes('[[stall]]');
  f.slow = text.includes('[[slow]]');
  f.midfail = text.includes('[[midfail]]');
  return f;
}

export function stripFaults(text: string): string {
  return text.replace(/\[\[[^\]]+\]\]/g, '').trim();
}

interface Plan {
  text: string;
  toolCalls: ToolCall[];
}

/**
 * 대화 기록만 보고 다음 응답을 정한다. 같은 기록이면 항상 같은 응답이다.
 * tool call ID도 기록 길이로 정해서, 같은 요청을 재시도하면 같은 ID가 나온다.
 */
export function decide(messages: LlmMessage[], tools: string[]): Plan {
  const last = messages[messages.length - 1];
  const idBase = `fake_${messages.length}`;
  const has = (name: string) => tools.includes(name);

  if (last?.role === 'tool') {
    const r = last.result as Record<string, unknown>;
    const intent = changeIntent(lastUserText(messages));
    if (last.name === 'list_bookings') return afterListBookings(r, intent, idBase, has);
    if (last.name === 'request_onsite_estimate') {
      return r.status === 'queued'
        ? { text: '현장 견적 요청을 접수했어요. 업체에 전달되면 담당자가 연락드려요. 진행 상황이 궁금하시면 "견적 요청 어떻게 됐어요?"라고 물어봐 주세요.', toolCalls: [] }
        : { text: '견적 요청을 접수하지 못했어요. 서비스와 주소를 다시 알려 주시겠어요?', toolCalls: [] };
    }
    if (last.name === 'check_estimate_request') {
      const text =
        r.status === 'delivered'
          ? `업체에 전달됐어요(접수 번호 ${String(r.reference)}). 담당자가 곧 연락드릴 거예요.`
          : r.status === 'failed'
            ? '업체에 전달하지 못했어요. 상담원이 확인해 연락드릴게요.'
            : r.error
              ? '그 견적 요청을 찾지 못했어요.'
              : '아직 업체에 전달하는 중이에요. 조금 뒤에 다시 확인해 주세요.';
      return { text, toolCalls: [] };
    }
    if (last.name === 'search_services' && wantsEstimate(lastUserRaw(messages)) && has('request_onsite_estimate')) {
      const top = ((r.services as Array<{ id: string; name: string }>) ?? [])[0];
      const raw = lastUserRaw(messages);
      const address = extractAddress(stripFaults(raw));
      if (top && address) {
        return {
          text: `'${top.name}' 현장 견적을 업체에 요청할게요.`,
          toolCalls: [
            { id: `${idBase}_estimate`, name: 'request_onsite_estimate', args: { serviceId: top.id, address, note: raw } },
          ],
        };
      }
      if (top) return { text: `'${top.name}' 현장 견적을 요청하려면 주소를 알려 주세요.`, toolCalls: [] };
    }
    if (last.name === 'cancel_booking') return { text: cancelReply(r), toolCalls: [] };
    if (last.name === 'reschedule_booking') return { text: rescheduleReply(r), toolCalls: [] };
    if (last.name === 'list_slots' && intent.kind === 'change' && intent.hour !== undefined && has('reschedule_booking')) {
      const target = activeBookings(findLastToolResult(messages, 'list_bookings')?.result)[0];
      const slots = (r.slots as Array<{ id: string; startsAt: string }>) ?? [];
      const slot = slots.find((s) => kstHour(s.startsAt) === intent.hour);
      if (target && slot) {
        return {
          text: '그 시간으로 바꿀 자리를 잡아 볼게요.',
          toolCalls: [{ id: `${idBase}_reschedule`, name: 'reschedule_booking', args: { bookingId: target.id, slotId: slot.id } }],
        };
      }
      if (target) return { text: `${intent.hour}시에는 빈 자리가 없어요. 다른 시간을 알려 주시겠어요?`, toolCalls: [] };
    }
    if (last.name === 'search_services') {
      const services = (r.services as Array<{ id: string; name: string; basePrice: number }>) ?? [];
      if (services.length === 0) {
        return { text: '말씀하신 내용에 맞는 서비스를 찾지 못했어요. 어떤 공간이 어떤 상태인지 조금만 더 알려 주세요.', toolCalls: [] };
      }
      const top = services[0];
      const text = `상황을 보면 '${top.name}'(${top.basePrice.toLocaleString('ko-KR')}원부터)이 맞을 것 같아요. 가까운 날짜의 빈 시간을 확인할게요.`;
      return has('list_slots')
        ? { text, toolCalls: [{ id: `${idBase}_slots`, name: 'list_slots', args: { serviceId: top.id } }] }
        : { text, toolCalls: [] };
    }
    if (last.name === 'list_slots') {
      const slots = (r.slots as Array<{ id: string; startsAt: string; remaining: number }>) ?? [];
      if (slots.length === 0) return { text: '지금은 예약 가능한 시간이 없어요. 다른 날짜를 알려 주시겠어요?', toolCalls: [] };
      const list = slots.slice(0, 4).map((s) => `${formatKst(s.startsAt)}(남은 자리 ${s.remaining})`).join(', ');
      return { text: `가능한 시간은 ${list}이에요. 원하시는 시간과 주소를 알려 주세요. 예: "내일 10시, 종로구 율곡로 1"`, toolCalls: [] };
    }
    if (last.name === 'hold_booking') {
      if (r.status === 'held') {
        return {
          text: `${formatKst(String(r.startsAt))}에 자리를 잡아 두었어요. ${Math.round(Number(r.holdSeconds) / 60)}분 안에 화면의 '예약 확정'을 눌러 주셔야 예약이 완료돼요. 결제·확정은 고객님이 직접 하시는 단계예요.`,
          toolCalls: [],
        };
      }
      return { text: `그 시간은 방금 마감됐어요(${String(r.reason ?? '')}). 다른 시간을 골라 주시겠어요?`, toolCalls: [] };
    }
    return { text: '확인했어요.', toolCalls: [] };
  }

  const userText = stripFaults(last?.role === 'user' ? customerText(last.text) : '');

  // 견적 진행 상황을 물으면 마지막으로 접수한 요청을 확인한다.
  if (/견적/.test(userText) && /어떻게|됐|상태|진행/.test(userText) && has('check_estimate_request')) {
    const req = findLastToolResult(messages, 'request_onsite_estimate')?.result as { requestId?: string } | undefined;
    if (req?.requestId) {
      return {
        text: '견적 요청 상황을 확인할게요.',
        toolCalls: [{ id: `${idBase}_check`, name: 'check_estimate_request', args: { requestId: req.requestId } }],
      };
    }
    return { text: '이 대화에서 접수한 견적 요청이 없어요.', toolCalls: [] };
  }

  // 취소·변경 요청은 먼저 이 대화의 예약 목록을 본다(어느 예약인지 ID를 모르므로).
  if (changeIntent(userText).kind !== 'none' && has('list_bookings')) {
    return {
      text: '잡아 둔 예약을 확인할게요.',
      toolCalls: [{ id: `${idBase}_bookings`, name: 'list_bookings', args: {} }],
    };
  }

  // 시간을 말했고 앞에서 빈 시간을 보여 준 적이 있으면 홀드한다.
  const hour = /(\d{1,2})\s*시/.exec(userText);
  const lastSlots = findLastToolResult(messages, 'list_slots');
  if (hour && lastSlots && has('hold_booking')) {
    const slots = (lastSlots.result as { serviceId: string; slots: Array<{ id: string; startsAt: string }> });
    const wanted = Number(hour[1]);
    const slot = slots.slots.find((s) => kstHour(s.startsAt) === wanted) ?? slots.slots[0];
    const address = extractAddress(userText);
    return {
      text: '말씀하신 시간으로 자리를 잡아 볼게요.',
      toolCalls: [
        {
          id: `${idBase}_hold`,
          name: 'hold_booking',
          args: { serviceId: slots.serviceId, slotId: slot.id, address },
        },
      ],
    };
  }

  if (has('search_services') && userText.length > 0) {
    return {
      text: '어떤 서비스가 맞을지 찾아볼게요.',
      toolCalls: [{ id: `${idBase}_search`, name: 'search_services', args: { query: userText } }],
    };
  }
  return {
    text: `말씀하신 내용("${userText}")을 확인했어요. 집 안 어느 곳이 어떤 상태인지 알려 주시면 맞는 서비스를 찾아 드릴게요.`,
    toolCalls: [],
  };
}

type Intent = { kind: 'cancel' } | { kind: 'change'; hour?: number } | { kind: 'none' };

/** 취소·변경 요청인지 본다. "취소"가 있으면 취소, "바꿔/변경/옮겨"가 있으면 변경(시간을 말했으면 그 시각). */
export function changeIntent(text: string): Intent {
  if (/취소/.test(text)) return { kind: 'cancel' };
  if (/바꿔|바꾸|변경|옮겨/.test(text)) {
    const h = /(\d{1,2})\s*시/.exec(text);
    return { kind: 'change', hour: h ? Number(h[1]) : undefined };
  }
  return { kind: 'none' };
}

/** 현장 견적을 원하는 말인지. 진행 상황을 묻는 말은 뺀다. */
export function wantsEstimate(text: string): boolean {
  return /견적/.test(text) && !/어떻게|됐|상태|진행/.test(text);
}

/** 고객 메시지 앞에 붙은 알림 줄([알림] …)을 뺀 고객의 말. 알림 속 단어로 의도를 고르지 않게 한다. */
export function customerText(text: string): string {
  return text.replace(/^(?:\[알림\][^\n]*\n)+\n?/, '');
}

/** 마지막 고객 메시지 원문(장애 표식 포함). 업체 장애 표식은 견적 메모로 넘겨야 해서 지우지 않는다. */
function lastUserRaw(messages: LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') return customerText(m.text);
  }
  return '';
}

function lastUserText(messages: LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') return stripFaults(customerText(m.text));
  }
  return '';
}

type BookingItem = { id: string; serviceId: string; status: string; startsAt: string; replacesBookingId?: string };

/** 아직 살아 있는 예약(홀드·확정)을 최근 순으로. */
function activeBookings(result: unknown): BookingItem[] {
  const list = ((result as { bookings?: BookingItem[] } | undefined)?.bookings ?? []) as BookingItem[];
  return list.filter((b) => b.status === 'held' || b.status === 'confirmed');
}

function afterListBookings(r: Record<string, unknown>, intent: Intent, idBase: string, has: (n: string) => boolean): Plan {
  const target = activeBookings(r)[0];
  if (!target) return { text: '이 대화에서 잡아 둔 예약이 없어요.', toolCalls: [] };
  const when = formatKst(target.startsAt);
  if (intent.kind === 'cancel' && has('cancel_booking')) {
    return {
      text: `${when} 예약을 취소할게요.`,
      toolCalls: [{ id: `${idBase}_cancel`, name: 'cancel_booking', args: { bookingId: target.id } }],
    };
  }
  if (intent.kind === 'change') {
    if (intent.hour === undefined) return { text: `${when} 예약을 몇 시로 바꿔 드릴까요?`, toolCalls: [] };
    if (has('list_slots')) {
      return {
        text: `${when} 예약을 ${intent.hour}시로 바꿀 수 있는지 볼게요.`,
        toolCalls: [{ id: `${idBase}_slots`, name: 'list_slots', args: { serviceId: target.serviceId } }],
      };
    }
  }
  return { text: `${when} 예약이 있어요.`, toolCalls: [] };
}

function cancelReply(r: Record<string, unknown>): string {
  if (r.status === 'cancelled') return '홀드를 취소하고 자리를 돌려놓았어요.';
  if (r.status === 'requires_customer_action') {
    return "확정된 예약은 제가 취소할 수 없어요. 화면의 '예약 취소'를 직접 눌러 주세요.";
  }
  if (r.error) return '그 예약을 찾지 못했어요.';
  return '이미 취소되었거나 만료된 예약이에요.';
}

function rescheduleReply(r: Record<string, unknown>): string {
  if (r.status === 'held') {
    return `${formatKst(String(r.startsAt))}로 바꿀 자리를 잡아 두었어요. ${Math.round(Number(r.holdSeconds) / 60)}분 안에 화면의 '예약 확정'을 누르시면 원래 ${formatKst(String(r.previousStartsAt))} 예약은 취소되고 새 시간으로 바뀌어요.`;
  }
  if (r.error) return '그 예약이나 시간을 찾지 못했어요.';
  const reason = ({ sold_out: '자리가 없어요', past_slot: '이미 지난 시간이에요', same_slot: '지금 예약과 같은 시간이에요', booking_closed: '바꿀 예약이 이미 닫혔어요' } as Record<string, string>)[String(r.reason)];
  return `바꿀 수 없어요(${reason ?? String(r.reason)}). 다른 시간을 알려 주시겠어요?`;
}

function findLastToolResult(messages: LlmMessage[], name: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'tool' && m.name === name) return m;
  }
  return undefined;
}

export function extractAddress(text: string): string {
  const m = /([가-힣]+(?:시|구|군)\s?[가-힣0-9]+(?:로|길|동)(?:\s?\d+(?:-\d+)?)?)/.exec(text);
  return m ? m[1] : '주소 미입력';
}

function chunkText(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += 6) out.push(text.slice(i, i + 6));
  return out;
}

export function formatKst(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 9 * 3600_000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}시`;
}

function kstHour(iso: string): number {
  return new Date(new Date(iso).getTime() + 9 * 3600_000).getUTCHours();
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('aborted', 'aborted', false));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ProviderError('aborted', 'aborted', false));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
