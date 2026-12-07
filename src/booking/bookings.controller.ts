import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AccessService } from '../auth/access.service';
import { BookingService } from './booking.service';

/** 고객이 직접 호출하는 예약 API. AI(tool)는 여기에 닿지 않는다. 예약이 나온 대화의 토큰이 있어야 한다. */
@Controller('bookings')
export class BookingsController {
  constructor(
    private readonly bookings: BookingService,
    private readonly access: AccessService,
  ) {}

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.access.booking(req, id);
    return this.bookings.get(id);
  }

  @Post(':id/confirm')
  @HttpCode(200)
  async confirm(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.access.booking(req, id);
    return this.bookings.confirm(id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.access.booking(req, id);
    return this.bookings.cancel(id);
  }
}
