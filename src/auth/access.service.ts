import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { DbService } from '../db/db.service';

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/**
 * 대화 접근 토큰으로 소유를 검사한다. 로그인 계정은 없고, 대화를 만든 쪽이 받은 토큰이
 * 그 대화와 거기서 나온 턴·예약의 열쇠다.
 *
 * - 토큰이 없거나 형식이 틀리면 401.
 * - 토큰은 있지만 그 자원의 것이 아니면 404. 남의 자원이 "있다"는 사실도 알려 주지 않는다.
 * - DB에는 해시만 둔다. 토큰이 256비트 난수라서 솔트나 느린 해시는 쓰지 않는다.
 */
@Injectable()
export class AccessService {
  constructor(private readonly db: DbService) {}

  issue(): { token: string; hash: Buffer } {
    const token = randomBytes(32).toString('base64url');
    return { token, hash: sha256(token) };
  }

  async conversation(req: Request, conversationId: string): Promise<void> {
    await this.check(req, 'SELECT token_hash FROM conversations WHERE id = $1', conversationId, 'conversation');
  }

  async turn(req: Request, turnId: string): Promise<void> {
    await this.check(
      req,
      `SELECT c.token_hash FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE t.id = $1`,
      turnId,
      'turn',
    );
  }

  async booking(req: Request, bookingId: string): Promise<void> {
    await this.check(
      req,
      `SELECT c.token_hash FROM bookings b JOIN conversations c ON c.id = b.conversation_id WHERE b.id = $1`,
      bookingId,
      'booking',
    );
  }

  private async check(req: Request, sql: string, id: string, what: string): Promise<void> {
    const presented = sha256(this.bearer(req));
    const rows = await this.db.query<{ token_hash: Buffer | null }>(sql, [id]);
    const stored = rows[0]?.token_hash;
    // 행이 없을 때도 비교를 한 번 해서, 응답 시간으로 자원의 존재를 가늠하기 어렵게 한다.
    const ok = timingSafeEqual(presented, stored ?? Buffer.alloc(presented.length)) && !!stored;
    if (!ok) throw new NotFoundException(`${what} not found`);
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
