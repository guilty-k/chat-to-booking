import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';

export type Queryable = Pick<PoolClient, 'query'>;

@Injectable()
export class DbService implements OnApplicationShutdown {
  readonly pool: Pool;
  readonly connectionString =
    process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/chat_to_booking';

  constructor() {
    this.pool = new Pool({
      connectionString: this.connectionString,
      max: Number(process.env.DB_POOL_MAX ?? 10),
    });
  }

  async query<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query<T>(sql, params);
    return res.rows;
  }

  /** 한 트랜잭션 안에서 fn을 실행한다. 예외가 나면 롤백한다. */
  async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** 풀은 마지막 단계에서 닫는다. 그 전 단계(beforeApplicationShutdown)에서 도는 턴이 종료 기록을 쓴다. */
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
