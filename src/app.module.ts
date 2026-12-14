import { Module } from '@nestjs/common';
import { AccessService } from './auth/access.service';
import { BookingService } from './booking/booking.service';
import { BookingTools } from './booking/booking.tools';
import { BookingsController } from './booking/bookings.controller';
import { DbModule } from './db/db.module';
import { HealthController } from './health.controller';
import { LlmModule } from './llm/llm.module';
import { MetricsController } from './observability/metrics.controller';
import { MetricsService } from './observability/metrics.service';
import { ToolRegistry } from './tools/tool-registry';
import { TurnHub } from './turns/turn-hub';
import { TurnService } from './turns/turn.service';
import { TurnsController } from './turns/turns.controller';

@Module({
  imports: [DbModule, LlmModule],
  controllers: [HealthController, TurnsController, BookingsController, MetricsController],
  providers: [MetricsService, AccessService, TurnHub, TurnService, ToolRegistry, BookingTools, BookingService],
})
export class AppModule {}
