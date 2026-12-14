import { BadRequestException, Controller, Get, Param, ParseUUIDPipe, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AccessService } from '../auth/access.service';
import { DbService } from '../db/db.service';

/** 뒤에서 끝난 일의 알림. 화면은 접수한 요청이 있을 때 after로 이어 받는다. */
@Controller('conversations/:id/notices')
export class NoticesController {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
  ) {}

  @Get()
  async list(@Param('id', ParseUUIDPipe) id: string, @Query('after') after: string | undefined, @Req() req: Request) {
    await this.access.conversation(req, id);
    const from = after === undefined || after === '' ? 0 : Number(after);
    if (!Number.isSafeInteger(from) || from < 0) throw new BadRequestException('after는 0 이상의 정수여야 합니다.');
    return this.db.query(
      `SELECT id::int, status, text, created_at FROM notices WHERE conversation_id = $1 AND id > $2 ORDER BY id LIMIT 50`,
      [id, from],
    );
  }
}
