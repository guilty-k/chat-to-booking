import 'reflect-metadata';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { DbService } from './db/db.service';
import { migrate } from './db/migrate';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableShutdownHooks();
  // 데모 화면(정적 파일 하나). dist/main.js와 src/main.ts 어디서 돌아도 같은 위치를 본다.
  app.useStaticAssets(join(__dirname, '..', 'public'));
  await migrate(app.get(DbService).pool);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  console.log(`listening on :${port}`);
}

void bootstrap();
