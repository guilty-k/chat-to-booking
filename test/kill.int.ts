import { ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { toApiMessages } from '../src/llm/anthropic.provider';
import { LLM_PRIMARY, LlmMessage, LlmProvider } from '../src/llm/types';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

/**
 * 진짜 프로세스를 죽이는 장애 주입. 서버 A를 자식 프로세스로 띄우고 턴 도중 SIGKILL한다.
 * 종료 처리(beforeApplicationShutdown)도 돌지 않고, DB·LISTEN 연결은 RST로 끊긴다.
 * 같은 DB를 보는 인스턴스 B(이 테스트 프로세스 안)가 임대 만료 뒤 회수해야 한다.
 * CHAOS_REPEAT=N이면 시나리오마다 N번 반복한다.
 */
const REPEAT = Number(process.env.CHAOS_REPEAT ?? 1);
const LEASE_MS = 1500;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** 서버 A를 자식 프로세스로 띄우고 listening 줄을 기다린다. */
async function spawnServer(databaseUrl: string): Promise<{ child: ChildProcess; base: string }> {
  const port = await freePort();
  const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', join(__dirname, '..', 'src', 'main.ts')], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      PORT: String(port),
      LLM_PROVIDER: 'fake',
      LLM_FALLBACK_PROVIDER: 'fake',
      FAKE_LLM_TOKEN_DELAY_MS: '30',
      TURN_HEARTBEAT_MS: '300',
      TURN_LEASE_TTL_MS: String(LEASE_MS),
      TURN_REAP_INTERVAL_MS: '0',
      HOLD_SWEEP_INTERVAL_MS: '0',
      OUTBOX_POLL_MS: '0',
      RATE_TURNS_PER_CONVERSATION: '0',
      RATE_TURNS_PER_IP: '0',
      RATE_CONVERSATIONS_PER_IP: '0',
      LOG_FORMAT: 'text',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 20000);
    const onData = (d: Buffer) => {
      out += d.toString();
      if (out.includes(`listening on :${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('exit', (code) => reject(new Error(`server exited ${code}:\n${out}`)));
  });
  return { child, base: `http://localhost:${port}` };
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await exited;
}

describe('kill -9 장애 주입', () => {
  let b: Awaited<ReturnType<typeof createTestApp>>;
  let baseB: string;
  const store = tokenStore();
  const auth = store.auth;
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    b = await createTestApp({
      FAKE_LLM_TOKEN_DELAY_MS: '1',
      TURN_LEASE_TTL_MS: String(LEASE_MS),
      TURN_REAP_INTERVAL_MS: '200',
      TURN_HEARTBEAT_MS: '300',
      HOLD_SWEEP_INTERVAL_MS: '0',
    });
    await b.app.listen(0);
    baseB = (await b.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    await b.close();
  });

  /** 모든 슬롯의 reserved가 살아 있는 예약 수와 같다. */
  async function expectSlotsConsistent() {
    const bad = await b.db.query(
      `SELECT s.id FROM slots s LEFT JOIN bookings x ON x.slot_id = s.id
       GROUP BY s.id HAVING s.reserved <> count(x.id) FILTER (WHERE x.status IN ('held', 'confirmed'))`,
    );
    expect(bad).toEqual([]);
  }

  for (let round = 1; round <= REPEAT; round++) {
    it(`글자를 내보내던 A를 죽이면 B가 임대 만료 뒤 owner_lost로 닫고, 같은 대화를 이어 받는다 (${round}/${REPEAT})`, async () => {
      const a = await spawnServer(b.databaseUrl);
      children.push(a.child);
      const conv = await store.create(a.base);
      const cut = await readSse(
        `${a.base}/conversations/${conv}/turns`,
        post({ message: '[[slow]] 길게 말해 주세요' }, auth(conv)),
        (_ev, all) => all.filter((e) => e.event === 'text_delta').length >= 1,
      );
      const turnId = cut.headers.get('x-turn-id')!;
      // B에 구독자를 붙여 둔다. 회수가 쓴 종료 이벤트를 NOTIFY로 받아야 한다.
      const watching = readSse(`${baseB}/turns/${turnId}/events`, { headers: auth(conv) });
      await new Promise((r) => setTimeout(r, 100));

      const killedAt = Date.now();
      await kill(a.child);
      const r = await watching;
      const recoveredMs = Date.now() - killedAt;
      expect(r.events.at(-1)).toMatchObject({ event: 'turn_failed', data: { code: 'owner_lost' } });
      // 임대(1.5초)가 끝나기 전에는 닫지 않고, 끝나면 회수 주기(0.2초) 안팎으로 닫는다.
      expect(recoveredMs).toBeGreaterThan(LEASE_MS - 600);
      expect(recoveredMs).toBeLessThan(LEASE_MS + 3000);
      // eslint-disable-next-line no-console
      console.log(`kill -9 → owner_lost ${recoveredMs}ms (임대 ${LEASE_MS}ms)`);

      const next = await readSse(`${baseB}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth(conv)));
      expect(next.events.at(-1)!.event).toBe('turn_completed');
    });

    it(`홀드를 잡은 직후 A를 죽여도 자리 수와 예약이 맞고, 다음 턴의 기록이 형식에 맞는다 (${round}/${REPEAT})`, async () => {
      const a = await spawnServer(b.databaseUrl);
      children.push(a.child);
      const conv = await store.create(a.base);
      const first = await readSse(`${a.base}/conversations/${conv}/turns`, post({ message: '집이 너무 엉망이에요' }, auth(conv)));
      const slots = first.events.find((e: SseEvent) => e.event === 'tool_result' && e.data.name === 'list_slots')!.data.result.slots;
      const hour = new Date(new Date(slots[0].startsAt).getTime() + 9 * 3600_000).getUTCHours();
      const cut = await readSse(
        `${a.base}/conversations/${conv}/turns`,
        post({ message: `${hour}시로 할게요, 종로구 율곡로 6` }, auth(conv)),
        (ev) => ev.event === 'tool_result' && ev.data.name === 'hold_booking',
      );
      const hold = cut.events.find((e) => e.event === 'tool_result' && e.data.name === 'hold_booking')!.data.result;
      expect(hold.status).toBe('held');
      await kill(a.child);

      const turnId = cut.headers.get('x-turn-id')!;
      for (let i = 0; i < 100; i++) {
        const t = await b.db.query<{ status: string }>('SELECT status FROM turns WHERE id = $1', [turnId]);
        if (t[0].status !== 'running') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const t = await b.db.query<{ status: string; error_code: string }>('SELECT status, error_code FROM turns WHERE id = $1', [turnId]);
      expect(t[0]).toEqual({ status: 'failed', error_code: 'owner_lost' });
      // 홀드는 tool 실행과 같은 트랜잭션이라 죽기 전에 커밋됐다. 자리 수도 맞다.
      const booking = await b.db.query<{ status: string }>('SELECT status FROM bookings WHERE id = $1', [hold.bookingId]);
      expect(booking[0].status).toBe('held');
      await expectSlotsConsistent();

      const primary = b.app.get<LlmProvider>(LLM_PRIMARY);
      const seen: LlmMessage[][] = [];
      const orig = primary.stream.bind(primary);
      const spy = jest.spyOn(primary, 'stream').mockImplementation((req) => {
        seen.push(JSON.parse(JSON.stringify(req.messages)));
        return orig(req);
      });
      try {
        const next = await readSse(`${baseB}/conversations/${conv}/turns`, post({ message: '안녕하세요' }, auth(conv)));
        expect(next.events.at(-1)!.event).toBe('turn_completed');
      } finally {
        spy.mockRestore();
      }
      // 모델이 받은 기록에서 tool_use마다 바로 다음 메시지에 그 결과가 있다(홀드 결과도 보인다).
      const api = toApiMessages(seen[0]);
      api.forEach((m, i) => {
        if (m.role !== 'assistant' || !Array.isArray(m.content)) return;
        const uses = m.content.filter((x) => x.type === 'tool_use').map((x) => (x as { id: string }).id);
        if (!uses.length) return;
        const results = (api[i + 1].content as Array<{ type: string; tool_use_id?: string }>)
          .filter((x) => x.type === 'tool_result')
          .map((x) => x.tool_use_id);
        expect(results.sort()).toEqual([...uses].sort());
      });
      expect(seen[0].some((m) => m.role === 'tool' && m.name === 'hold_booking')).toBe(true);
    });
  }
});
