import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestApp } from './helpers';
import { post, readSse, SseEvent, tokenStore } from './sse-client';

/**
 * README의 API 표·상태 코드 표가 실제와 맞는지 본다.
 * - API 표의 (메서드, 경로)와 앱에 등록된 라우트가 양쪽으로 같다.
 * - 상태 코드 표의 줄마다 아래 시나리오가 있고, 실제 요청이 그 상태와 code를 낸다. 표에 없는 시나리오도 없다.
 */
const README = readFileSync(join(__dirname, '..', 'README.md'), 'utf8');

function section(title: string, next: RegExp): string {
  const start = README.indexOf(title);
  const rest = README.slice(start + title.length);
  const m = next.exec(rest);
  return m ? rest.slice(0, m.index) : rest;
}

/** API 표: | METHOD | `a`, `b` | … | → ["METHOD /a", "METHOD /b"]. 쿼리(?after=)는 뺀다. */
function documentedRoutes(): string[] {
  const out: string[] = [];
  for (const line of section('## API', /\n## /).split('\n')) {
    const m = /^\| (GET|POST|DELETE|PUT|PATCH) \| (.+?) \|/.exec(line);
    if (!m) continue;
    for (const p of m[2].matchAll(/`([^`]+)`/g)) out.push(`${m[1]} ${p[1].replace(/\?.*$/, '')}`);
  }
  return out.sort();
}

/** 상태 코드 표: | 401 | `token_expired` | … | → "401 token_expired", code가 —이면 "201 -". */
function documentedStatuses(): string[] {
  const out: string[] = [];
  for (const line of section('## API', /\n## /).split('\n')) {
    const m = /^\| (\d{3}) \| (?:`([a-z_]+)`|—) \|/.exec(line);
    if (m) out.push(`${m[1]} ${m[2] ?? '-'}`);
  }
  return out.sort();
}

/** Nest(Express)에 등록된 라우트. :param 이름은 문서와 같은 꼴(:id)로 둔다. */
function registeredRoutes(app: Awaited<ReturnType<typeof createTestApp>>['app']): string[] {
  const express = app.getHttpAdapter().getInstance() as { router?: { stack: Layer[] }; _router?: { stack: Layer[] } };
  const stack = (express.router ?? express._router)!.stack;
  const out: string[] = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    for (const [method, on] of Object.entries(layer.route.methods)) {
      // Express 5에서 Nest는 경로를 끝 슬래시 있는 것과 없는 것으로 두 번 등록할 수 있다. 같은 라우트로 본다.
      if (on && method !== '_all') out.push(`${method.toUpperCase()} ${layer.route.path.replace(/(.)\/$/, '$1')}`);
    }
  }
  return [...new Set(out)].sort();
}
interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
}

describe('README API 문서', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let base: string;
  const store = tokenStore();
  const auth = store.auth;

  beforeAll(async () => {
    ctx = await createTestApp({
      FAKE_LLM_TOKEN_DELAY_MS: '2',
      HOLD_SWEEP_INTERVAL_MS: '0',
      METRICS_TOKEN: 'metrics-secret-for-test',
      RATE_TURNS_PER_CONVERSATION: '3',
      RATE_TURNS_WINDOW_SEC: '3600',
    });
    await ctx.app.listen(0);
    base = (await ctx.app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => {
    await ctx.close();
  });

  const url = (p: string) => `${base}${p}`;
  const turn = (conv: string, message: string, headers: Record<string, string> = {}) =>
    fetch(url(`/conversations/${conv}/turns`), post({ message }, { ...auth(conv), ...headers }));
  const done = async (r: Response) => {
    await r.text();
    return r;
  };

  /** 상태 코드 표 줄마다 그 응답을 만드는 요청. */
  const scenarios: Record<string, () => Promise<Response>> = {
    '201 -': () => fetch(url('/conversations'), { method: 'POST' }),
    '202 -': async () => {
      const conv = await store.create(base);
      const r = await turn(conv, '[[slow]] 길게 말해 주세요');
      const id = r.headers.get('x-turn-id')!;
      const res = await fetch(url(`/turns/${id}/cancel`), { method: 'POST', headers: auth(conv) });
      await r.text();
      return res;
    },
    '204 -': async () => {
      const conv = await store.create(base);
      return fetch(url(`/conversations/${conv}/token`), { method: 'DELETE', headers: auth(conv) });
    },
    '400 -': async () => {
      const conv = await store.create(base);
      return turn(conv, 'x'.repeat(2001));
    },
    '401 token_required': async () => {
      const conv = await store.create(base);
      return fetch(url(`/conversations/${conv}/messages`));
    },
    '401 token_expired': async () => {
      const conv = await store.create(base);
      await ctx.db.query(`UPDATE conversations SET token_last_used_at = now() - interval '31 days' WHERE id = $1`, [conv]);
      return fetch(url(`/conversations/${conv}/messages`), { headers: auth(conv) });
    },
    '401 token_revoked': async () => {
      const conv = await store.create(base);
      await fetch(url(`/conversations/${conv}/token`), { method: 'DELETE', headers: auth(conv) });
      return fetch(url(`/conversations/${conv}/messages`), { headers: auth(conv) });
    },
    '401 metrics_token_required': () => fetch(url('/metrics')),
    '404 -': async () => {
      const conv = await store.create(base);
      const other = await store.create(base);
      return fetch(url(`/conversations/${conv}/messages`), { headers: auth(other) });
    },
    '409 turn_in_progress': async () => {
      const conv = await store.create(base);
      const first = await turn(conv, '[[slow]] 길게 말해 주세요');
      const second = await turn(conv, '안녕하세요');
      await fetch(url(`/turns/${first.headers.get('x-turn-id')}/cancel`), { method: 'POST', headers: auth(conv) });
      await first.text();
      return second;
    },
    '409 not_running': async () => {
      const conv = await store.create(base);
      const r = await done(await turn(conv, '안녕하세요'));
      return fetch(url(`/turns/${r.headers.get('x-turn-id')}/cancel`), { method: 'POST', headers: auth(conv) });
    },
    '409 hold_expired_or_closed': async () => {
      const conv = await store.create(base);
      const first = await readSse(url(`/conversations/${conv}/turns`), post({ message: '집이 너무 엉망이에요' }, auth(conv)));
      const slots = first.events.find((e: SseEvent) => e.event === 'tool_result' && e.data.name === 'list_slots')!.data.result.slots;
      const hour = new Date(new Date(slots[0].startsAt).getTime() + 9 * 3600_000).getUTCHours();
      const second = await readSse(url(`/conversations/${conv}/turns`), post({ message: `${hour}시로 할게요, 종로구 율곡로 6` }, auth(conv)));
      const id = second.events.find((e: SseEvent) => e.event === 'tool_result' && e.data.name === 'hold_booking')!.data.result.bookingId;
      await ctx.db.query(`UPDATE bookings SET hold_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
      return fetch(url(`/bookings/${id}/confirm`), { method: 'POST', headers: auth(conv) });
    },
    '422 idempotency_key_reused': async () => {
      const conv = await store.create(base);
      await done(await turn(conv, '안녕하세요', { 'idempotency-key': 'same' }));
      return turn(conv, '다른 말이에요', { 'idempotency-key': 'same' });
    },
    '429 rate_limited': async () => {
      const conv = await store.create(base);
      for (let i = 0; i < 3; i++) await done(await turn(conv, '안녕하세요'));
      return turn(conv, '안녕하세요');
    },
  };

  it('API 표의 경로와 앱에 등록된 라우트가 같다', () => {
    expect(documentedRoutes()).toEqual(registeredRoutes(ctx.app));
  });

  it('상태 코드 표의 줄과 시나리오가 일대일이다', () => {
    expect(documentedStatuses()).toEqual(Object.keys(scenarios).sort());
  });

  it.each(Object.keys(scenarios).sort())('%s: 실제 응답이 표와 같다', async (key) => {
    const [status, code] = key.split(' ');
    const res = await scenarios[key]();
    expect(res.status).toBe(Number(status));
    const body = await res.text();
    if (code !== '-') expect(JSON.parse(body).code).toBe(code);
    if (status === '429') expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
