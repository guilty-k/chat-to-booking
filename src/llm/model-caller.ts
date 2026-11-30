import { Inject, Injectable } from '@nestjs/common';
import { LLM_PRIMARY, LlmEvent, LlmProvider, LlmRequest } from './types';

/** 턴 실행기가 보는 모델 호출 결과. 공급자 이벤트에 재시도·전환 알림이 섞인다. */
export type CallerEvent =
  | LlmEvent
  | { type: 'provider'; name: string }
  | {
      type: 'attempt_failed';
      provider: string;
      code: string;
      message: string;
      next: 'retry' | 'fallback' | 'give_up';
      delayMs?: number;
    };

/** 모델 호출. 재시도·fallback·timeout은 #4에서 붙인다. */
@Injectable()
export class ModelCaller {
  constructor(@Inject(LLM_PRIMARY) private readonly primary: LlmProvider) {}

  async *stream(req: LlmRequest): AsyncIterable<CallerEvent> {
    yield { type: 'provider', name: this.primary.name };
    yield* this.primary.stream(req);
  }
}
