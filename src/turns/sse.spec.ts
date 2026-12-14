import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { pipeSse } from './sse';
import { TurnEvent } from './turn-hub';

/** 읽지 않는 구독자를 흉내 내는 응답: write는 늘 false(버퍼가 찼다)이고 drain은 오지 않는다. */
function stuckResponse(bytesPerWrite: number) {
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let buffered = 0;
  Object.assign(res, {
    writes: 0,
    destroyed: false,
    writableEnded: false,
    status: () => res,
    setHeader: () => undefined,
    flushHeaders: () => undefined,
    write: () => {
      (res.writes as number)++;
      buffered += bytesPerWrite;
      return false;
    },
    end: () => {
      res.writableEnded = true;
    },
    destroy: () => {
      res.destroyed = true;
      res.writableEnded = true;
    },
  });
  Object.defineProperty(res, 'writableLength', { get: () => buffered });
  return res as unknown as Response & { writes: number; destroyed: boolean };
}

/** 끝없이 이벤트를 내는 원천. 몇 개를 꺼냈는지 센다. */
function endless() {
  const pulled = { n: 0 };
  async function* gen(): AsyncIterable<TurnEvent> {
    for (;;) yield { seq: ++pulled.n, type: 'text_delta', data: { text: 'x' } };
  }
  return { pulled, gen };
}

describe('SSE 느린 구독자', () => {
  const req = {} as Request;

  it('버퍼가 상한을 넘으면 더 쌓지 않고 연결을 끊는다', async () => {
    const res = stuckResponse(2_000_000);
    const src = endless();
    await pipeSse(req, res, () => src.gen());
    expect(res.destroyed).toBe(true);
    expect(src.pulled.n).toBe(1); // 상한을 넘긴 첫 이벤트 뒤로는 꺼내지 않는다
  });

  it('상한 아래라도 버퍼가 비지 않으면 다음 이벤트를 꺼내지 않고 기다리다 시간이 지나면 끊는다', async () => {
    process.env.SSE_DRAIN_TIMEOUT_MS = '50';
    jest.resetModules();
    const { pipeSse: pipe } = await import('./sse');
    const res = stuckResponse(10);
    const src = endless();
    const started = Date.now();
    await pipe(req, res, () => src.gen());
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(res.destroyed).toBe(true);
    expect(src.pulled.n).toBe(1);
    delete process.env.SSE_DRAIN_TIMEOUT_MS;
  });
});
