import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';
import { DbService } from '../src/db/db.service';
import { migrate } from '../src/db/migrate';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgres://app:app@localhost:55432/postgres';

/** 테스트 파일마다 빈 데이터베이스를 새로 만든다. 파일끼리 데이터가 섞이지 않는다. */
export async function createTestDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `t_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
  return {
    url,
    drop: async () => {
      const a = new Pool({ connectionString: ADMIN_URL });
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

export async function createTestApp(
  env: Record<string, string> = {},
): Promise<{ app: INestApplication; db: DbService; close: () => Promise<void> }> {
  const database = await createTestDatabase();
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries({ DATABASE_URL: database.url, ...env })) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  const db = app.get(DbService);
  await migrate(db.pool);
  await app.init();
  return {
    app,
    db,
    close: async () => {
      await app.close();
      await database.drop();
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}
