import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { DbService } from '../db/db.service';

export interface Limit {
  /** 창 하나에 허용하는 요청 수. 0이면 한도를 두지 않는다. */
  max: number;
  windowSec: number;
}

const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

/** 기본 한도. 실제 모델이면 턴 하나가 비용이라, 사람이 대화하는 속도보다 넉넉하되 반복 호출은 막는 값으로 잡았다. */
export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env) {
  return {
    turnPerConversation: { max: num(env.RATE_TURNS_PER_CONVERSATION, 20), windowSec: num(env.RATE_TURNS_WINDOW_SEC, 60) },
    turnPerIp: { max: num(env.RATE_TURNS_PER_IP, 120), windowSec: num(env.RATE_TURNS_WINDOW_SEC, 60) },
    conversationPerIp: { max: num(env.RATE_CONVERSATIONS_PER_IP, 30), windowSec: num(env.RATE_CONVERSATIONS_WINDOW_SEC, 600) },
  } satisfies Record<string, Limit>;
}

/**
 * PostgreSQL 고정 창 카운터. 세기와 판단을 한 문장(INSERT … ON CONFLICT DO UPDATE … RETURNING)으로 해서
 * 동시 요청과 여러 인스턴스에서도 정확히 max번까지만 통과한다(행 잠금으로 줄을 선다).
 * 고정 창이라 창 경계에서 잠깐 두 배까지 지나갈 수 있다. 비용 폭주를 막는 용도라 받아들였다.
 */
@Injectable()
export class RateLimitService {
  readonly limits = limitsFromEnv();

  constructor(private readonly db: DbService) {}

  /** 한도를 넘으면 429(Retry-After 헤더)를 던진다. */
  async consume(res: Response, key: string, limit: Limit): Promise<void> {
    if (!limit.max) return;
    const rows = await this.db.query<{ count: number; retry: number }>(
      `INSERT INTO rate_limits (key, window_start, count)
       VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / $2) * $2), 1)
       ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
       RETURNING count, ceil(extract(epoch FROM window_start + make_interval(secs => $2) - now()))::int AS retry`,
      [key, limit.windowSec],
    );
    const { count, retry } = rows[0];
    if (count > limit.max) {
      res.setHeader('Retry-After', String(Math.max(1, retry)));
      throw new HttpException(
        { code: 'rate_limited', message: '요청이 너무 많습니다. 잠시 뒤 다시 보내 주세요.', retryAfterSec: Math.max(1, retry) },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** IP는 해시로만 키에 쓴다(DB에 원문을 두지 않는다). 프록시 뒤라면 TRUST_PROXY를 켜야 req.ip가 고객 IP다. */
  ipKey(req: Request): string {
    return createHash('sha256').update(req.ip ?? 'unknown').digest('base64url').slice(0, 22);
  }
}
