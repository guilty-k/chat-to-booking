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
  // 프록시 뒤라면 req.ip가 고객 IP가 되도록 Express trust proxy를 켠다(값은 Express 문서의 형식: 숫자·true·주소 목록).
  // 앞단 프록시 단계 수를 모르는 채로 켜면 X-Forwarded-For를 조작해 IP 한도를 피할 수 있으므로 기본은 끈다.
  if (process.env.TRUST_PROXY) {
    const v = process.env.TRUST_PROXY;
    app.set('trust proxy', /^\d+$/.test(v) ? Number(v) : v === 'true' ? true : v);
  }
  // 데모 화면(정적 파일 하나). dist/main.js와 src/main.ts 어디서 돌아도 같은 위치를 본다.
  app.useStaticAssets(join(__dirname, '..', 'public'));
  await migrate(app.get(DbService).pool);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  new Logger('Bootstrap').log(`listening on :${port}`);
}

void bootstrap();
