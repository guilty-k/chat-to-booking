import { Injectable } from '@nestjs/common';

/** 외부 업체 API에 보내는 현장 견적 요청. */
export interface EstimateRequest {
  serviceId: string;
  address: string;
  note: string;
}

/** 업체가 접수한 결과. reference는 업체 쪽 접수 번호다. */
export interface EstimateAccepted {
  reference: string;
  /** 같은 멱등성 키로 이미 접수된 요청이면 true(업체가 새로 만들지 않음) */
  duplicate: boolean;
}

/** retryable이면 나중에 다시 보낸다(5xx, 시간 초과, 연결 오류). 아니면 바로 실패로 닫는다(4xx). */
export class PartnerError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface PartnerClient {
  requestEstimate(req: EstimateRequest, idempotencyKey: string, signal: AbortSignal): Promise<EstimateAccepted>;
}

export const PARTNER_CLIENT = Symbol('PARTNER_CLIENT');

/**
 * 실제 HTTP 업체 API. `POST {PARTNER_API_URL}/estimate-requests`에 `Idempotency-Key`를 싣는다.
 * 응답 201은 새 접수, 200은 같은 키로 이미 접수된 요청이라고 본다(업체 API 계약은 이 작품에서 정한 가정이다).
 */
/** 업체 접수 번호의 모양. 이 값은 고객 알림과 모델 입력에 들어가므로 짧은 식별자만 받는다. */
export const REFERENCE_RE = /^[A-Za-z0-9-]{1,40}$/;
/** 업체 응답 본문 상한. 접수 번호 하나를 담는 응답이라 넉넉하다. */
export const MAX_RESPONSE_BYTES = 16 * 1024;

export class HttpPartnerClient implements PartnerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
  ) {}

  async requestEstimate(req: EstimateRequest, idempotencyKey: string, signal: AbortSignal): Promise<EstimateAccepted> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/estimate-requests`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(req),
        signal,
        // 리다이렉트를 따라가면 고객 주소가 든 본문과 멱등성 키가 다른 곳으로 다시 간다. API 호출이라 따라갈 일이 없다.
        redirect: 'error',
      });
    } catch (err) {
      throw new PartnerError(`partner unreachable: ${String((err as Error)?.message ?? err)}`, true);
    }
    if (res.status === 200 || res.status === 201) {
      // 업체 응답은 믿지 않는다: 크기를 자르고, 접수 번호는 정한 모양만 받는다.
      // 잘못된 응답은 다시 보낸다(같은 멱등성 키라 업체 쪽은 한 건이다). 계속 그러면 최대 시도 뒤 실패로 닫힌다.
      let body: { reference?: unknown };
      try {
        body = JSON.parse(await readLimited(res, MAX_RESPONSE_BYTES)) as { reference?: unknown };
      } catch (err) {
        throw new PartnerError(`partner response invalid: ${String((err as Error)?.message ?? err).slice(0, 80)}`, true, res.status);
      }
      if (typeof body?.reference !== 'string' || !REFERENCE_RE.test(body.reference)) {
        throw new PartnerError('partner response without valid reference', true, res.status);
      }
      return { reference: body.reference, duplicate: res.status === 200 };
    }
    // 실패 응답 본문은 읽지 않으므로 닫아 연결을 돌려준다.
    await res.body?.cancel().catch(() => undefined);
    // 408·429·5xx는 다시 보낸다. 나머지 4xx는 요청 자체가 틀린 것이라 다시 보내도 같다.
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    throw new PartnerError(`partner HTTP ${res.status}`, retryable, res.status);
  }
}

/**
 * 시험용 가짜 업체. 멱등성 키로 중복을 거르고, 메모의 표식으로 장애를 흉내 낸다.
 *   [[partner_fail:503x2]]  처음 2번은 503
 *   [[partner_reject]]      400(다시 보내지 않음)
 *   [[partner_hang]]        응답하지 않음(호출 시간 초과)
 * 한 프로세스의 인스턴스들이 같은 업체를 보도록 상태는 모듈 전역에 둔다(테스트에서 두 인스턴스를 띄울 때).
 */
@Injectable()
export class FakePartnerClient implements PartnerClient {
  static readonly accepted = new Map<string, string>();
  static readonly calls: Array<{ idempotencyKey: string; status: number }> = [];
  private static seq = 0;

  async requestEstimate(req: EstimateRequest, idempotencyKey: string, signal: AbortSignal): Promise<EstimateAccepted> {
    const seen = FakePartnerClient.calls.filter((c) => c.idempotencyKey === idempotencyKey).length;
    const fail = /\[\[partner_fail:(\d{3})x(\d+)\]\]/.exec(req.note);
    if (/\[\[partner_hang\]\]/.test(req.note)) {
      FakePartnerClient.calls.push({ idempotencyKey, status: 0 });
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new PartnerError('partner timeout', true)), { once: true });
      });
    }
    if (fail && seen < Number(fail[2])) {
      FakePartnerClient.calls.push({ idempotencyKey, status: Number(fail[1]) });
      throw new PartnerError(`partner HTTP ${fail[1]}`, true, Number(fail[1]));
    }
    if (/\[\[partner_reject\]\]/.test(req.note)) {
      FakePartnerClient.calls.push({ idempotencyKey, status: 400 });
      throw new PartnerError('partner HTTP 400', false, 400);
    }
    const existing = FakePartnerClient.accepted.get(idempotencyKey);
    if (existing) {
      FakePartnerClient.calls.push({ idempotencyKey, status: 200 });
      return { reference: existing, duplicate: true };
    }
    const reference = `EST-${String(++FakePartnerClient.seq).padStart(5, '0')}`;
    FakePartnerClient.accepted.set(idempotencyKey, reference);
    FakePartnerClient.calls.push({ idempotencyKey, status: 201 });
    return { reference, duplicate: false };
  }
}

export function createPartnerClient(env: NodeJS.ProcessEnv = process.env): PartnerClient {
  const url = env.PARTNER_API_URL;
  if (!url) return new FakePartnerClient();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('PARTNER_API_URL이 URL 형식이 아닙니다.');
  }
  // 운영에서는 업체 토큰과 고객 주소가 평문으로 나가지 않게 https만 허용한다.
  const allowed = env.NODE_ENV === 'production' ? ['https:'] : ['https:', 'http:'];
  if (!allowed.includes(parsed.protocol)) {
    throw new Error(`PARTNER_API_URL은 ${allowed.join(' 또는 ')}만 쓸 수 있습니다.`);
  }
  if (parsed.username || parsed.password) throw new Error('PARTNER_API_URL에 계정 정보를 넣지 말고 PARTNER_API_TOKEN을 쓰세요.');
  return new HttpPartnerClient(url, env.PARTNER_API_TOKEN);
}

/** 본문을 limit 바이트까지만 읽는다. 넘으면 읽기를 멈추고 오류. */
async function readLimited(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`body too large (${declared})`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error('body too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
