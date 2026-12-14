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
      });
    } catch (err) {
      throw new PartnerError(`partner unreachable: ${String((err as Error)?.message ?? err)}`, true);
    }
    if (res.status === 200 || res.status === 201) {
      const body = (await res.json()) as { reference?: unknown };
      if (typeof body.reference !== 'string') throw new PartnerError('partner response without reference', true, res.status);
      return { reference: body.reference, duplicate: res.status === 200 };
    }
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

export function createPartnerClient(): PartnerClient {
  const url = process.env.PARTNER_API_URL;
  return url ? new HttpPartnerClient(url, process.env.PARTNER_API_TOKEN) : new FakePartnerClient();
}
