import request from 'supertest';
import { createTestApp } from './helpers';

describe('health', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('DB 연결까지 확인한다', async () => {
    const res = await request(ctx.app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok', db: 'ok' });
  });

  it('마이그레이션으로 서비스 카탈로그가 들어 있다', async () => {
    const rows = await ctx.db.query<{ n: string }>('SELECT count(*) AS n FROM services');
    expect(Number(rows[0].n)).toBeGreaterThan(0);
  });
});
