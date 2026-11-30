import { Module } from '@nestjs/common';
import { DbModule } from './db/db.module';
import { HealthController } from './health.controller';
import { LlmModule } from './llm/llm.module';
import { ToolRegistry } from './tools/tool-registry';
import { TurnHub } from './turns/turn-hub';
import { TurnService } from './turns/turn.service';
import { TurnsController } from './turns/turns.controller';

@Module({
  imports: [DbModule, LlmModule],
  controllers: [HealthController, TurnsController],
  providers: [TurnHub, TurnService, ToolRegistry],
})
export class AppModule {}
