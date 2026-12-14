import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { MetricsService } from './metrics.service';

const SAFE_REQUEST_ID = /^[\w.-]{1,64}$/;

/**
 * 요청마다 한 줄 로그(http_request)와 지표를 남긴다.
 * 경로는 값 대신 라우트 패턴(/bookings/:id/confirm)으로 적어 대화·예약 ID가 지표 라벨로 퍼지지 않게 한다.
 * 쿼리 문자열·헤더·본문(대화 토큰, 고객 말)은 남기지 않는다.
 * SSE 응답은 스트림이 닫힐 때 한 번 적는다(close는 정상 종료와 클라이언트가 끊은 경우 모두 온다).
 */
@Injectable()
export class AccessLogMiddleware implements NestMiddleware {
  private readonly log = new Logger('Http');

  constructor(private readonly metrics: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const started = process.hrtime.bigint();
    const incoming = req.header('x-request-id');
    const requestId = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', requestId);

    res.once('close', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : '(unmatched)';
      const status = res.statusCode;
      const turnId = res.getHeader('x-turn-id');
      this.metrics.httpDuration.observe({ method: req.method, route, status: String(status) }, durationMs / 1000);
      this.log[status >= 500 ? 'error' : 'log']({
        event: 'http_request',
        requestId,
        method: req.method,
        route,
        status,
        durationMs: Math.round(durationMs),
        // 응답을 다 쓰기 전에 연결이 닫혔다(고객이 창을 닫았거나 네트워크가 끊김).
        aborted: !res.writableFinished,
        ...(typeof turnId === 'string' ? { turnId } : {}),
      });
    });
    next();
  }
}
