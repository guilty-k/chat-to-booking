import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Client } from 'pg';
import { DbService, Queryable } from './db.service';

export type BusChannel = 'turn_ev' | 'turn_ctl' | 'outbox';
const CHANNELS: BusChannel[] = ['turn_ev', 'turn_ctl', 'outbox'];

/**
 * 인스턴스 사이의 신호 통로. PostgreSQL LISTEN/NOTIFY를 쓴다.
 *
 * - 받는 쪽은 풀과 별개인 전용 연결 하나로 LISTEN한다(풀의 연결은 돌려주면 LISTEN이 의미가 없다).
 * - 신호에는 "무엇이 바뀌었는지"(턴 ID)만 싣고 내용은 싣지 않는다. 내용의 원본은 DB다.
 *   그래서 신호를 놓쳐도 잃는 것은 지연뿐이고, 받는 쪽은 DB를 다시 읽어 따라잡는다.
 * - 연결이 끊긴 동안의 NOTIFY는 다시 오지 않는다. 재연결하면 onReconnect로 알려
 *   기다리던 쪽이 DB를 한 번 다시 읽게 한다.
 */
@Injectable()
export class PgBus implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(PgBus.name);
  private readonly handlers = new Map<BusChannel, Set<(payload: string) => void>>();
  private readonly reconnectHandlers = new Set<() => void>();
  private client?: Client;
  private closed = false;
  private retryTimer?: NodeJS.Timeout;
  private attempt = 0;
  /** 지금 LISTEN 중인지. false인 동안 구독자는 폴링 안전망에 기댄다. */
  connected = false;

  constructor(private readonly db: DbService) {}

  async onModuleInit(): Promise<void> {
    await this.connect();
  }

  async onApplicationShutdown(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.connected = false;
    const c = this.client;
    this.client = undefined;
    await c?.end().catch(() => undefined);
  }

  on(channel: BusChannel, fn: (payload: string) => void): () => void {
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  onReconnect(fn: () => void): () => void {
    this.reconnectHandlers.add(fn);
    return () => this.reconnectHandlers.delete(fn);
  }

  /**
   * 신호를 보낸다. 트랜잭션 안의 client를 넘기면 커밋될 때 전달되고, 롤백되면 전달되지 않는다.
   * 채널 이름은 식별자라 바인딩할 수 없어서 pg_notify 함수를 쓴다.
   */
  async notify(channel: BusChannel, payload: string, client: Queryable = this.db.pool): Promise<void> {
    await client.query('SELECT pg_notify($1, $2)', [channel, payload]);
  }

  /** 테스트용: LISTEN 연결을 강제로 끊는다. */
  dropConnectionForTest(): void {
    (this.client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    const client = new Client({ connectionString: this.db.connectionString });
    const lost = (why: string) => {
      if (this.client !== client) return;
      this.client = undefined;
      this.connected = false;
      client.removeAllListeners();
      client.on('error', () => undefined);
      void client.end().catch(() => undefined);
      if (this.closed) return;
      this.log.warn({ event: 'listen_disconnected', reason: String(why), message: 'LISTEN 연결이 끊겼습니다. 다시 연결합니다.' });
      this.scheduleReconnect();
    };
    client.on('error', (err) => lost(err.message));
    client.on('end', () => lost('end'));
    client.on('notification', (msg) => {
      const set = this.handlers.get(msg.channel as BusChannel);
      if (!set) return;
      for (const fn of set) fn(msg.payload ?? '');
    });
    this.client = client;
    try {
      await client.connect();
      for (const ch of CHANNELS) await client.query(`LISTEN ${ch}`);
    } catch (err) {
      lost((err as Error).message);
      return;
    }
    if (this.client !== client) return;
    const wasRetry = this.attempt > 0;
    this.attempt = 0;
    this.connected = true;
    if (wasRetry) for (const fn of this.reconnectHandlers) fn();
  }

  private scheduleReconnect(): void {
    this.attempt++;
    const delay = Math.min(5000, 200 * 2 ** Math.min(this.attempt, 5));
    this.retryTimer = setTimeout(() => void this.connect(), delay);
    this.retryTimer.unref();
  }
}
