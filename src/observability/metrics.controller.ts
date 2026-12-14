import { Controller, Get, Header, Req, Res, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { MetricsService } from './metrics.service';

/**
 * Prometheus가 긁어 가는 지표. METRICS_TOKEN을 주면 `Authorization: Bearer <토큰>`이 있어야 한다.
 * 지표에는 고객 내용이 없지만 트래픽 규모와 실패율이 드러나므로, 공개 배포에서는 토큰을 건다.
 */
@Controller('metrics')
export class MetricsController {
  private readonly tokenHash = process.env.METRICS_TOKEN
    ? createHash('sha256').update(process.env.METRICS_TOKEN).digest()
    : undefined;

  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async scrape(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (this.tokenHash) {
      const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      // 길이가 달라도 같은 시간에 비교하도록 해시끼리 비교한다.
      const given = createHash('sha256').update(m?.[1] ?? '').digest();
      if (!m || !timingSafeEqual(given, this.tokenHash)) throw new UnauthorizedException({ code: 'metrics_token_required' });
    }
    res.setHeader('Content-Type', this.metrics.registry.contentType);
    res.send(await this.metrics.registry.metrics());
  }
}
