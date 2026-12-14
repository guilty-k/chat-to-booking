import type { Request, Response } from 'express';
import { TurnEvent } from './turn-hub';

const HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS ?? 15_000);
/** 읽지 않는 구독자에게 쌓아 둘 쓰기 버퍼 상한과, 버퍼가 비기를 기다리는 시간. 넘으면 연결을 닫는다(Last-Event-ID로 이어받으면 된다). */
const MAX_BUFFER_BYTES = Number(process.env.SSE_MAX_BUFFER_BYTES ?? 1_000_000);
const DRAIN_TIMEOUT_MS = Number(process.env.SSE_DRAIN_TIMEOUT_MS ?? 30_000);
/** seq 열은 integer다. 범위를 넘는 Last-Event-ID는 이 값으로 자른다(끝난 턴이면 보낼 것이 없어 바로 닫힌다). */
const MAX_SEQ = 2_147_483_647;

/**
 * 이벤트 스트림을 SSE로 내보낸다. id는 턴 안의 seq라서 EventSource가 재연결할 때
 * Last-Event-ID로 그대로 돌려보낸다.
 * 클라이언트가 끊으면 구독만 끊는다. 턴 실행은 계속된다(TurnHub의 idle 정책 참고).
 */
export async function pipeSse(
  req: Request,
  res: Response,
  source: (signal: AbortSignal) => AsyncIterable<TurnEvent>,
  headers: Record<string, string> = {},
): Promise<void> {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  // 프록시(Nginx 등)가 응답을 모아 두지 않게 한다.
  res.setHeader('X-Accel-Buffering', 'no');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.flushHeaders();
  res.write('retry: 1000\n\n');

  const abort = new AbortController();
  const onClose = () => abort.abort();
  res.on('close', onClose);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  try {
    for await (const ev of source(abort.signal)) {
      if (abort.signal.aborted) break;
      if (res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`)) continue;
      // 소켓 버퍼가 찼다(구독자가 읽지 않는다). 상한을 넘었거나 오래 비지 않으면 끊고, 아니면 빌 때까지 다음 이벤트를 꺼내지 않는다.
      if (res.writableLength > MAX_BUFFER_BYTES || !(await drained(res, DRAIN_TIMEOUT_MS))) {
        res.destroy();
        break;
      }
    }
  } finally {
    clearInterval(heartbeat);
    res.off('close', onClose);
    if (!res.writableEnded) res.end();
  }
  void req;
}

export function parseLastEventId(req: Request): number {
  const raw = req.header('last-event-id') ?? (req.query.after as string | undefined) ?? '0';
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_SEQ) : 0;
}

/** drain이 오면 true, 연결이 닫히거나 시간이 지나면 false. */
function drained(res: Response, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      res.off('drain', onDrain);
      res.off('close', onClose);
      resolve(ok);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    const timer = setTimeout(() => done(false), timeoutMs);
    res.on('drain', onDrain);
    res.on('close', onClose);
  });
}
