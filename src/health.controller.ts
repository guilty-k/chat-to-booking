import { Controller, Get } from '@nestjs/common';
import { DbService } from './db/db.service';

@Controller('health')
export class HealthController {
  constructor(private readonly db: DbService) {}

  @Get()
  async health(): Promise<{ status: 'ok'; db: 'ok' }> {
    await this.db.query('SELECT 1');
    return { status: 'ok', db: 'ok' };
  }
}
