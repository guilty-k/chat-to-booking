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
    const userText = lastUser?.text ?? '';
    const all = parseFaults(userText);
    const faults: Faults = this.injectFaults
      ? all
      : { failStatus: all.failAll, failTimes: undefined };
    if (this.injectFaults && all.failAll) faults.failStatus = all.failAll;

    const callKey = `${userText}#${req.messages.length}`;
    const n = (this.calls.get(callKey) ?? 0) + 1;
    this.calls.set(callKey, n);

    if (faults.failStatus && (faults.failTimes === undefined || n <= faults.failTimes)) {
      await sleep(this.tokenDelayMs, req.signal);
      throw new ProviderError(
        faults.failStatus === 429 ? 'rate_limited' : 'unavailable',
        `${this.name}: HTTP ${faults.failStatus}`,
        true,
      );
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

interface Faults {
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

  const userText = stripFaults(last?.role === 'user' ? last.text : '');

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
