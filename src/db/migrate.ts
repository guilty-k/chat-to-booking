import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

const MIGRATIONS_DIR = join(__dirname, 'migrations');

/**
 * migrations/*.sql을 이름 순서로 한 번씩 적용한다.
 * 여러 인스턴스가 동시에 떠도 advisory lock으로 한 곳만 적용한다. 파일마다 한 트랜잭션이라 실패하면 그 파일은 통째로 되돌리고 기록하지 않는다.
 * 이미 적용한 파일의 내용이 바뀌었으면(체크섬이 다르면) 멈춘다. 새 DB와 기존 DB의 스키마가 조용히 갈라지는 것을 막는다.
 * 바꿔야 하면 그 파일을 고치지 말고 새 파일을 더한다.
 */
export async function migrate(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text');
    const done = new Map(
      (await client.query<{ name: string; checksum: string | null }>('SELECT name, checksum FROM schema_migrations')).rows.map(
        (r) => [r.name, r.checksum],
      ),
    );
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const sql = readFileSync(join(dir, file), 'utf8');
      const sum = createHash('sha256').update(sql).digest('hex');
      if (done.has(file)) {
        const stored = done.get(file);
        if (stored === null) {
          // 체크섬을 남기기 전에 적용한 기록이다. 지금 파일을 기준으로 채운다.
          await client.query('UPDATE schema_migrations SET checksum = $2 WHERE name = $1', [file, sum]);
        } else if (stored !== sum) {
          throw new Error(`migration ${file}은 적용한 뒤 내용이 바뀌었습니다. 고치지 말고 새 마이그레이션 파일을 더하세요.`);
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)', [file, sum]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    client.release();
  }
  return applied;
}
