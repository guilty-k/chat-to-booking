import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { migrate } from '../src/db/migrate';
import { createTestDatabase } from './helpers';

const REAL = readdirSync(join(__dirname, '..', 'src', 'db', 'migrations'))
  .filter((f) => f.endsWith('.sql'))
  .sort();

describe('마이그레이션', () => {
  const dbs: Array<{ drop: () => Promise<void> }> = [];
  const pools: Pool[] = [];
  const open = (url: string) => {
    const pool = new Pool({ connectionString: url });
    pools.push(pool);
    return pool;
  };
  async function freshPool(): Promise<Pool> {
    const db = await createTestDatabase();
    dbs.push(db);
    lastUrl = db.url;
    return open(db.url);
  }
  let lastUrl = '';
  afterAll(async () => {
    for (const p of pools) await p.end();
    for (const d of dbs) await d.drop();
  });

  const recorded = async (pool: Pool) =>
    (await pool.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);
  const tables = async (pool: Pool) =>
    (await pool.query<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => r.t);

  it('빈 DB에 처음부터 모두 순서대로 적용하고, 다시 돌리면 아무것도 하지 않는다', async () => {
    const pool = await freshPool();
    expect(await migrate(pool)).toEqual(REAL);
    expect(await recorded(pool)).toEqual(REAL);
    const before = await tables(pool);
    expect(before).toEqual(expect.arrayContaining(['turns', 'bookings', 'outbox', 'notices', 'rate_limits']));
    expect(await migrate(pool)).toEqual([]);
    expect(await tables(pool)).toEqual(before);
  });

  it('두 인스턴스가 동시에 적용해도 파일마다 한 번씩만 적용된다', async () => {
    const a = await freshPool();
    const b = open(lastUrl);
    const [x, y] = await Promise.all([migrate(a), migrate(b)]);
    expect([...x, ...y].sort()).toEqual(REAL);
    expect(x.length === 0 || y.length === 0).toBe(true);
    expect(await recorded(a)).toEqual(REAL);
  });

  it('실패한 파일은 통째로 되돌리고 기록하지 않으며, 고친 뒤에는 그 파일부터 적용한다', async () => {
    const pool = await freshPool();
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '001_a.sql'), 'CREATE TABLE a (id int);');
    writeFileSync(join(dir, '002_b.sql'), 'CREATE TABLE b (id int); INSERT INTO nope VALUES (1);');
    await expect(migrate(pool, dir)).rejects.toThrow(/002_b\.sql/);
    expect(await recorded(pool)).toEqual(['001_a.sql']);
    expect(await tables(pool)).not.toContain('b');
    writeFileSync(join(dir, '002_b.sql'), 'CREATE TABLE b (id int);');
    expect(await migrate(pool, dir)).toEqual(['002_b.sql']);
  });

  it('이미 적용한 파일의 내용이 바뀌면 적용을 멈추고 어느 파일인지 알린다', async () => {
    const pool = await freshPool();
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '001_a.sql'), 'CREATE TABLE a (id int);');
    await migrate(pool, dir);
    writeFileSync(join(dir, '001_a.sql'), 'CREATE TABLE a (id int, name text);');
    writeFileSync(join(dir, '002_b.sql'), 'CREATE TABLE b (id int);');
    await expect(migrate(pool, dir)).rejects.toThrow(/001_a\.sql.*바뀌/);
    expect(await recorded(pool)).toEqual(['001_a.sql']);
  });

  it('체크섬이 없던 예전 기록은 처음 실행 때 채우고 거부하지 않는다', async () => {
    const pool = await freshPool();
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '001_a.sql'), 'CREATE TABLE a (id int);');
    // 체크섬 열이 생기기 전 형태의 기록
    await pool.query(`CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    await pool.query(`CREATE TABLE a (id int)`);
    await pool.query(`INSERT INTO schema_migrations (name) VALUES ('001_a.sql')`);
    expect(await migrate(pool, dir)).toEqual([]);
    const c = await pool.query<{ checksum: string }>('SELECT checksum FROM schema_migrations');
    expect(c.rows[0].checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});
