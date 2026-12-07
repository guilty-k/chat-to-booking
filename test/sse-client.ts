export interface SseEvent {
  id: number;
  event: string;
  data: any;
}

export interface SseResult {
  status: number;
  headers: Headers;
  events: SseEvent[];
  body?: any;
}

/**
 * SSE 응답을 읽는다. stopAfter가 true를 돌려주면 그 자리에서 연결을 끊는다(클라이언트 끊김 흉내).
 */
export async function readSse(
  url: string,
  init: RequestInit = {},
  stopAfter?: (ev: SseEvent, all: SseEvent[]) => boolean,
): Promise<SseResult> {
  const abort = new AbortController();
  const res = await fetch(url, { ...init, signal: abort.signal });
  if (!res.headers.get('content-type')?.startsWith('text/event-stream')) {
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    return { status: res.status, headers: res.headers, events: [], body };
  }
  const events: SseEvent[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseBlock(block);
        if (!ev) continue;
        events.push(ev);
        if (stopAfter?.(ev, events)) {
          abort.abort();
          return { status: res.status, headers: res.headers, events };
        }
      }
    }
  } catch (err) {
    if ((err as Error).name !== 'AbortError') throw err;
  }
  return { status: res.status, headers: res.headers, events };
}

function parseBlock(block: string): SseEvent | undefined {
  let id: number | undefined;
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':') || line.startsWith('retry:')) continue;
    if (line.startsWith('id: ')) id = Number(line.slice(4));
    else if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data.push(line.slice(6));
  }
  if (id === undefined) return undefined;
  return { id, event, data: JSON.parse(data.join('\n')) };
}

export function text(events: SseEvent[]): string {
  return events
    .filter((e) => e.event === 'text_delta')
    .map((e) => e.data.text)
    .join('');
}

export function post(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

/**
 * 테스트용 대화 토큰 보관함. auth()는 가장 최근에 만든 대화의 토큰을, auth(conv)는 그 대화의 토큰을 헤더로 돌려준다.
 */
export function tokenStore() {
  const tokens = new Map<string, string>();
  let last = '';
  return {
    async create(base: string): Promise<string> {
      const res = await fetch(`${base}/conversations`, { method: 'POST' });
      const { id, token } = (await res.json()) as { id: string; token: string };
      tokens.set(id, token);
      last = token;
      return id;
    },
    auth(conv?: string): Record<string, string> {
      return { authorization: `Bearer ${conv ? tokens.get(conv) : last}` };
    },
  };
}
