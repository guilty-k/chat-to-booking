// 두 인스턴스 부하 실험.
//
// 동시 대화 CONC개를 인스턴스 A에서 시작하고, 같은 턴을 인스턴스 B에서도 구독한다.
// 재는 것:
//   - 턴 소요 시간(A의 POST 스트림 기준)
//   - 첫 text_delta까지 걸린 시간
//   - B의 이벤트 지연: 같은 seq가 A 스트림과 B 스트림에 도착한 시각의 차
//   - 실패한 턴, 빠지거나 중복된 seq
//
// 사용: A=http://localhost:3000 B=http://localhost:3001 CONC=50 node scripts/load.mjs
// 외부 의존성 없이 Node 22의 fetch만 쓴다.

const A = process.env.A ?? 'http://localhost:3000';
const B = process.env.B ?? 'http://localhost:3001';
const CONC = Number(process.env.CONC ?? 10);
const ROUNDS = Number(process.env.ROUNDS ?? 1);
// REMOTE=0이면 B 구독을 생략한다(원격 구독자가 만드는 부하를 가려내는 대조군).
const REMOTE = process.env.REMOTE !== '0';
const MESSAGE = process.env.MESSAGE ?? '집이 너무 엉망이에요';

async function readSse(url, init, onEvent) {
  const res = await fetch(url, init);
  if (!res.headers.get('content-type')?.startsWith('text/event-stream')) {
    return { status: res.status, turnId: null, body: await res.text() };
  }
  const turnId = res.headers.get('x-turn-id');
  onEvent?.({ header: true, turnId });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const id = /^id: (\d+)/m.exec(block);
      if (!id) continue;
      onEvent?.({ seq: Number(id[1]), event: /^event: (.*)/m.exec(block)[1], at: performance.now() });
    }
  }
  return { status: res.status, turnId };
}

async function oneTurn() {
  const t0 = performance.now();
  const conv = await (await fetch(`${A}/conversations`, { method: 'POST' })).json();
  const auth = { authorization: `Bearer ${conv.token}` };
  const a = new Map();
  const b = new Map();
  let firstText;
  let last;
  let remote;
  const main = await readSse(
    `${A}/conversations/${conv.id}/turns`,
    {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ message: MESSAGE }),
    },
    (ev) => {
      if (ev.header) {
        if (!REMOTE) {
          remote = Promise.resolve();
          return;
        }
        // 턴 ID를 받자마자 B에서 같은 턴을 처음부터 구독한다.
        remote = readSse(`${B}/turns/${ev.turnId}/events`, { headers: auth }, (e) => {
          if (e.seq) b.set(e.seq, (b.get(e.seq) ?? []).concat(e.at));
        });
        return;
      }
      a.set(ev.seq, (a.get(ev.seq) ?? []).concat(ev.at));
      if (ev.event === 'text_delta' && firstText === undefined) firstText = ev.at - t0;
      last = ev.event;
    },
  );
  if (main.status !== 200 || !remote) return { ok: false, status: main.status };
  await remote;
  const seqs = [...a.keys()].sort((x, y) => x - y);
  const complete = (m) => seqs.every((s, i) => s === i + 1 && m.get(s)?.length === 1);
  const lags = seqs.filter((s) => b.has(s)).map((s) => b.get(s)[0] - a.get(s)[0]);
  return {
    ok: last === 'turn_completed',
    last,
    events: seqs.length,
    duration: performance.now() - t0,
    firstText,
    lags,
    intactA: complete(a),
    intactB: !REMOTE || (complete(b) && b.size === a.size),
  };
}

const q = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : NaN);
const stat = (xs) => {
  const s = [...xs].sort((x, y) => x - y);
  return { p50: Math.round(q(s, 0.5)), p95: Math.round(q(s, 0.95)), p99: Math.round(q(s, 0.99)), max: Math.round(s.at(-1) ?? NaN) };
};

const started = performance.now();
const results = [];
for (let r = 0; r < ROUNDS; r++) {
  results.push(...(await Promise.all(Array.from({ length: CONC }, () => oneTurn().catch((e) => ({ ok: false, error: String(e) }))))));
}
const wall = (performance.now() - started) / 1000;
const ok = results.filter((r) => r.ok);
const events = ok.reduce((n, r) => n + r.events, 0);
console.log(
  JSON.stringify({
    conc: CONC,
    turns: results.length,
    completed: ok.length,
    failed: results.length - ok.length,
    failures: [...new Set(results.filter((r) => !r.ok).map((r) => r.last ?? r.status ?? r.error))],
    eventsPerTurn: ok.length ? Math.round(events / ok.length) : 0,
    eventsPerSec: Math.round(events / wall),
    durationMs: stat(ok.map((r) => r.duration)),
    firstTextMs: stat(ok.map((r) => r.firstText)),
    remoteLagMs: stat(ok.flatMap((r) => r.lags)),
    brokenStreamsA: ok.filter((r) => !r.intactA).length,
    brokenStreamsB: ok.filter((r) => !r.intactB).length,
  }),
);
