import type { Request, Response } from 'express';
import { TurnEvent } from './turn-hub';

const HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS ?? 15_000);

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
      res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`);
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
  return Number.isInteger(n) && n >= 0 ? n : 0;
}
