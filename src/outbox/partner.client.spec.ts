import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { HttpPartnerClient, PartnerError } from './partner.client';

describe('HttpPartnerClient', () => {
  let server: Server;
  let url: string;
  const seen: Array<{ headers: IncomingHttpHeaders; body: string; path?: string }> = [];
  let reply: { status: number; body: unknown } = { status: 201, body: { reference: 'EST-1' } };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ headers: req.headers, body, path: req.url });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });

  const req = { serviceId: 'svc_move_clean', address: '종로구 율곡로 6', note: '메모' };
  const signal = () => new AbortController().signal;

  it('멱등성 키와 토큰을 헤더에 싣고, 201은 새 접수 200은 중복으로 본다', async () => {
    const client = new HttpPartnerClient(url, 'partner-token');
    reply = { status: 201, body: { reference: 'EST-1' } };
    await expect(client.requestEstimate(req, 'key-1', signal())).resolves.toEqual({ reference: 'EST-1', duplicate: false });
    reply = { status: 200, body: { reference: 'EST-1' } };
    await expect(client.requestEstimate(req, 'key-1', signal())).resolves.toEqual({ reference: 'EST-1', duplicate: true });
    const last = seen.at(-1)!;
    expect(last.path).toBe('/estimate-requests');
    expect(last.headers['idempotency-key']).toBe('key-1');
    expect(last.headers.authorization).toBe('Bearer partner-token');
    expect(JSON.parse(last.body)).toEqual(req);
  });

  it.each([
    [503, true],
    [429, true],
    [408, true],
    [400, false],
    [409, false],
  ])('HTTP %i → retryable=%s', async (status, retryable) => {
    reply = { status, body: {} };
    const err = await new HttpPartnerClient(url).requestEstimate(req, 'k', signal()).catch((e) => e);
    expect(err).toBeInstanceOf(PartnerError);
    expect(err).toMatchObject({ retryable, status });
  });

  it('연결이 안 되거나 끊기면 다시 보낼 오류다', async () => {
    const down = await new HttpPartnerClient('http://127.0.0.1:1').requestEstimate(req, 'k', signal()).catch((e) => e);
    expect(down).toMatchObject({ retryable: true });
    const ac = new AbortController();
    ac.abort('timeout');
    const aborted = await new HttpPartnerClient(url).requestEstimate(req, 'k', ac.signal).catch((e) => e);
    expect(aborted).toMatchObject({ retryable: true });
  });

  it('응답에 접수 번호가 없으면 다시 보낼 오류다', async () => {
    reply = { status: 201, body: {} };
    await expect(new HttpPartnerClient(url).requestEstimate(req, 'k', signal())).rejects.toMatchObject({ retryable: true });
  });
});
