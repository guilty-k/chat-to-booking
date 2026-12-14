import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { AccessService } from '../auth/access.service';
import { RateLimitService } from '../auth/rate-limit.service';
import { parseLastEventId, pipeSse } from './sse';
import { TurnService } from './turn.service';

@Controller()
export class TurnsController {
  constructor(
    private readonly turns: TurnService,
    private readonly access: AccessService,
    private readonly rate: RateLimitService,
  ) {}

  /** 토큰은 이 응답에서만 볼 수 있다. 이후 모든 요청에 Authorization: Bearer로 보낸다. */
  @Post('conversations')
  async createConversation(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.rate.consume(res, `conv:ip:${this.rate.ipKey(req)}`, this.rate.limits.conversationPerIp);
    const { token, hash } = this.access.issue();
    const { id } = await this.turns.createConversation(hash);
    return { id, token };
  }

  /** 대화 토큰을 폐기한다. 이후 그 토큰으로는 대화·턴·예약에 접근할 수 없다(401 token_revoked). */
  @Delete('conversations/:id/token')
  @HttpCode(204)
  async revokeToken(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.access.revoke(req, id);
  }

  @Get('conversations/:id/messages')
  async messages(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.access.conversation(req, id);
    return this.turns.listMessages(id);
  }

  /**
   * 고객 메시지를 보내고 응답을 SSE로 받는다.
   * Idempotency-Key가 같으면(네트워크 재시도 등) 새 턴을 만들지 않고 같은 턴의 이벤트를 처음부터 다시 보낸다.
   */
  @Post('conversations/:id/turns')
  async startTurn(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { message?: unknown },
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // IP 한도는 토큰 검사 전에(토큰 추측 시도도 센다), 대화 한도는 검사 뒤에(남이 내 대화의 한도를 쓰지 못하게) 센다.
    await this.rate.consume(res, `turn:ip:${this.rate.ipKey(req)}`, this.rate.limits.turnPerIp);
    await this.access.conversation(req, id);
    const given = req.header('idempotency-key');
    if (given !== undefined && given.length > 200) throw new BadRequestException('Idempotency-Key가 너무 깁니다.');
    // 같은 키의 턴이 이미 있으면 새 턴을 만들지 않는 재생이다. 재전송이 한도를 써서 접수된 결과를 못 보는 일이 없게 대화 한도를 세지 않는다.
    if (!(given && (await this.turns.hasTurn(id, given)))) {
      await this.rate.consume(res, `turn:conv:${id}`, this.rate.limits.turnPerConversation);
    }
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    if (!message || message.length > 2000) {
      throw new BadRequestException('message는 1~2000자 문자열이어야 합니다.');
    }
    // PostgreSQL jsonb는 NUL 문자를 저장하지 못한다(500이 되기 전에 거른다).
    if (message.includes('\u0000')) throw new BadRequestException('message에 NUL 문자를 넣을 수 없습니다.');
    const key = given ?? randomUUID();

    const { turnId, replayed } = await this.turns.startTurn(id, message, key);
    await pipeSse(req, res, (signal) => this.turns.events(turnId, 0, signal), {
      'X-Turn-Id': turnId,
      'X-Idempotent-Replay': String(replayed),
    });
  }

  @Get('turns/:id')
  async getTurn(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.access.turn(req, id);
    return this.turns.getTurn(id);
  }

  /** 끊긴 스트림 이어받기. Last-Event-ID 헤더(또는 ?after=)의 다음 이벤트부터 보낸다. */
  @Get('turns/:id/events')
  async events(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const after = parseLastEventId(req);
    await this.access.turn(req, id);
    await pipeSse(req, res, (signal) => this.turns.events(id, after, signal));
  }

  /**
   * 모델 호출만 멈춘다. 이미 시작한 tool 실행은 끝까지 하고 기록한다.
   * 턴이 다른 인스턴스에서 돌고 있으면 그쪽에 신호를 보낸다. 202는 "요청을 받았다"는 뜻이고, 결과는 종료 이벤트로 온다.
   */
  @Post('turns/:id/cancel')
  @HttpCode(202)
  async cancel(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.access.turn(req, id);
    const turn = await this.turns.getTurn(id);
    if (turn.status !== 'running' || !(await this.turns.cancel(id))) {
      throw new ConflictException({ code: 'not_running', status: turn.status });
    }
    return { id, cancelling: true };
  }
}
