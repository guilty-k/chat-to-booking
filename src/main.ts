import 'reflect-metadata';
import { join } from 'node:path';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { DbService } from './db/db.service';
import { migrate } from './db/migrate';

async function bootstrap(): Promise<void> {
  // 운영(NODE_ENV=production)에서는 한 줄짜리 JSON 로그를 낸다. LOG_FORMAT으로 바꿀 수 있다.
  const json = (process.env.LOG_FORMAT ?? (process.env.NODE_ENV === 'production' ? 'json' : 'text')) === 'json';
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new ConsoleLogger({ json, colors: !json && process.stdout.isTTY }),
  });
  app.enableShutdownHooks();
  // 데모 화면(정적 파일 하나). dist/main.js와 src/main.ts 어디서 돌아도 같은 위치를 본다.
  app.useStaticAssets(join(__dirname, '..', 'public'));
  await migrate(app.get(DbService).pool);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  new Logger('Bootstrap').log(`listening on :${port}`);
}

void bootstrap();
