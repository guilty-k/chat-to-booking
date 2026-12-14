import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { DbService } from '../db/db.service';

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** 소유 검사에 쓰는 열. $2는 만료까지의 유휴 일수. */
const COLS = `c.id AS conversation_id, c.token_hash,
  c.token_revoked_at IS NOT NULL AS revoked,
  c.token_last_used_at < now() - make_interval(days => $2::int) AS expired,
  c.token_last_used_at < now() - interval '1 minute' AS stale`;

interface TokenRow {
  conversation_id: string;
  token_hash: Buffer | null;
  revoked: boolean;
  expired: boolean;
  stale: boolean;
}

/**
 * 대화 접근 토큰으로 소유를 검사한다. 로그인 계정은 없고, 대화를 만든 쪽이 받은 토큰이
 * 그 대화와 거기서 나온 턴·예약의 열쇠다.
 *
 * - 토큰이 없거나 형식이 틀리면 401.
 * - 토큰은 있지만 그 자원의 것이 아니면 404. 남의 자원이 "있다"는 사실도 알려 주지 않는다.
 * - DB에는 해시만 둔다. 토큰이 256비트 난수라서 솔트나 느린 해시는 쓰지 않는다.
 * - 마지막 사용 뒤 CONVERSATION_TOKEN_IDLE_DAYS(기본 30일)가 지나면 401 token_expired, 폐기했으면 401 token_revoked.
 *   맞는 토큰을 낸 쪽에만 알린다(틀린 토큰은 그대로 404). 사용 시각은 1분에 한 번만 갱신한다.
 */
@Injectable()
export class AccessService {
  private readonly idleDays = Number(process.env.CONVERSATION_TOKEN_IDLE_DAYS ?? 30);

  constructor(private readonly db: DbService) {}

  issue(): { token: string; hash: Buffer } {
    const token = randomBytes(32).toString('base64url');
    return { token, hash: sha256(token) };
  }

  async conversation(req: Request, conversationId: string): Promise<void> {
    await this.check(req, `SELECT ${COLS} FROM conversations c WHERE c.id = $1`, conversationId, 'conversation');
  }

  /** 토큰을 폐기한다. 이후 그 토큰은 401 token_revoked다. 이미 폐기했어도 같은 결과(멱등). */
  async revoke(req: Request, conversationId: string): Promise<void> {
    await this.check(req, `SELECT ${COLS} FROM conversations c WHERE c.id = $1`, conversationId, 'conversation', true);
    await this.db.query(
      'UPDATE conversations SET token_revoked_at = now() WHERE id = $1 AND token_revoked_at IS NULL',
      [conversationId],
    );
  }

  async turn(req: Request, turnId: string): Promise<void> {
    await this.check(
      req,
      `SELECT ${COLS} FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE t.id = $1`,
      turnId,
      'turn',
    );
  }

  async booking(req: Request, bookingId: string): Promise<void> {
    await this.check(
      req,
      `SELECT ${COLS} FROM bookings b JOIN conversations c ON c.id = b.conversation_id WHERE b.id = $1`,
      bookingId,
      'booking',
    );
  }

  private async check(req: Request, sql: string, id: string, what: string, allowRevoked = false): Promise<void> {
    const presented = sha256(this.bearer(req));
    const rows = await this.db.query<TokenRow>(sql, [id, this.idleDays]);
    const row = rows[0];
    const stored = row?.token_hash;
    // 행이 없을 때도 비교를 한 번 해서, 응답 시간으로 자원의 존재를 가늠하기 어렵게 한다.
    const ok = timingSafeEqual(presented, stored ?? Buffer.alloc(presented.length)) && !!stored;
    if (!ok) throw new NotFoundException(`${what} not found`);
    if (row.revoked) {
      if (allowRevoked) return;
      throw new UnauthorizedException({ code: 'token_revoked', message: '폐기된 대화 토큰입니다. 새 대화를 시작해 주세요.' });
    }
    if (row.expired) {
      throw new UnauthorizedException({ code: 'token_expired', message: '오래 쓰지 않아 만료된 대화 토큰입니다. 새 대화를 시작해 주세요.' });
    }
    if (row.stale) {
      await this.db.query('UPDATE conversations SET token_last_used_at = now() WHERE id = $1', [row.conversation_id]);
    }
  }

  private bearer(req: Request): string {
    const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(req.header('authorization') ?? '');
    if (!m) {
      throw new UnauthorizedException({
        code: 'token_required',
        message: 'Authorization: Bearer <대화 토큰>이 필요합니다.',
      });
    }
    return m[1];
  }
}
