import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { DbService } from '../db/db.service';
import { PgBus } from '../db/pg-bus';

/**
 * Prometheus 지표. 기본 레지스트리 대신 인스턴스마다 레지스트리를 둔다.
 * 테스트는 한 프로세스에 앱을 여러 개 띄우는데, 기본 레지스트리를 쓰면 같은 이름을 두 번 등록해 실패한다.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly turnsStarted = new Counter({
    name: 'chat_turns_started_total',
    help: '이 인스턴스에서 시작한 턴 수',
    registers: [this.registry],
  });
  readonly turnsFinished = new Counter({
    name: 'chat_turns_finished_total',
    help: '끝난 턴 수(상태·코드별). code는 실패·취소 사유이고 완료면 빈 값',
    labelNames: ['status', 'code'] as const,
    registers: [this.registry],
  });
  readonly turnDuration = new Histogram({
    name: 'chat_turn_duration_seconds',
    help: '턴 시작부터 종료 기록까지',
    labelNames: ['status'] as const,
    buckets: [0.25, 0.5, 1, 2, 4, 8, 15, 30, 60, 120],
    registers: [this.registry],
  });
  readonly firstText = new Histogram({
    name: 'chat_turn_first_text_seconds',
    help: '턴 시작부터 첫 글자를 저장할 때까지',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15],
    registers: [this.registry],
  });
  readonly cleanupDeleted = new Counter({
    name: 'chat_cleanup_deleted_total',
    help: '정리 작업이 지운 행 수(테이블별)',
    labelNames: ['table'] as const,
    registers: [this.registry],
  });
  readonly httpDuration = new Histogram({
    name: 'chat_http_request_duration_seconds',
    help: 'HTTP 요청 처리 시간(SSE는 스트림이 닫힐 때까지). route는 라우트 패턴',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60],
    registers: [this.registry],
  });
  readonly turnEvents = new Counter({
    name: 'chat_turn_events_total',
    help: '저장한 스트림 이벤트 수(종류별). DB 쓰기 부하를 보는 값',
    labelNames: ['type'] as const,
    registers: [this.registry],
  });
  readonly attemptFailures = new Counter({
    name: 'chat_llm_attempt_failures_total',
    help: '모델 호출 실패(공급자·코드·다음 행동별)',
    labelNames: ['provider', 'code', 'next'] as const,
    registers: [this.registry],
  });
  readonly toolExecutions = new Counter({
    name: 'chat_tool_executions_total',
    help: 'tool 실행 수. replayed=true는 실행하지 않고 저장된 결과를 돌려준 경우',
    labelNames: ['tool', 'status', 'replayed'] as const,
    registers: [this.registry],
  });
  readonly toolDuration = new Histogram({
    name: 'chat_tool_duration_seconds',
    help: 'tool 실행 시간(기록 트랜잭션 포함)',
    labelNames: ['tool'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [this.registry],
  });
  readonly turnsReaped = new Counter({
    name: 'chat_turns_reaped_total',
    help: '임대가 끊겨 이 인스턴스가 failed(owner_lost)로 닫은 다른 인스턴스의 턴 수',
    registers: [this.registry],
  });
  readonly bookingActions = new Counter({
    name: 'chat_booking_actions_total',
    help: '고객 예약 API 호출 결과(confirm·cancel)와 만료 회수(expire)',
    labelNames: ['action', 'result'] as const,
    registers: [this.registry],
  });

  constructor(db: DbService, bus: PgBus) {
    // process_·nodejs_ 기본 지표는 접두어 없이 둔다. 흔히 쓰는 대시보드가 이 이름을 그대로 본다.
    collectDefaultMetrics({ register: this.registry });
    const registers = [this.registry];
    new Gauge({
      name: 'chat_db_pool_connections',
      help: 'pg 풀 연결 수(total·idle) 와 연결을 기다리는 요청 수(waiting)',
      labelNames: ['state'] as const,
      registers,
      collect() {
        this.set({ state: 'total' }, db.pool.totalCount);
        this.set({ state: 'idle' }, db.pool.idleCount);
        this.set({ state: 'waiting' }, db.pool.waitingCount);
      },
    });
    new Gauge({
      name: 'chat_pg_listen_connected',
      help: 'LISTEN 전용 연결이 붙어 있으면 1',
      registers,
      collect() {
        this.set(bus.connected ? 1 : 0);
      },
    });
  }

  readonly outboxDeliveries = new Counter({
    name: 'chat_outbox_deliveries_total',
    help: '아웃박스 전달 시도 결과(delivered·retry·failed)',
    labelNames: ['kind', 'result'] as const,
    registers: [this.registry],
  });

  /** 아웃박스 적체는 긁을 때 DB에서 센다(모든 인스턴스가 같은 값을 낸다). */
  watchOutbox(read: () => Promise<{ pending: number; oldestSeconds: number; failed: number }>): void {
    const registers = [this.registry];
    let last: Promise<{ pending: number; oldestSeconds: number; failed: number }> | undefined;
    // 한 번 긁을 때 게이지 셋이 각각 collect를 부르므로 같은 조회를 나눠 쓴다.
    const once = () => (last ??= read().finally(() => setImmediate(() => (last = undefined))));
    new Gauge({
      name: 'chat_outbox_pending',
      help: '아직 보내지 못한 아웃박스 행 수',
      registers,
      async collect() {
        this.set((await once()).pending);
      },
    });
    new Gauge({
      name: 'chat_outbox_oldest_pending_seconds',
      help: '가장 오래 기다린 미전달 행의 나이',
      registers,
      async collect() {
        this.set((await once()).oldestSeconds);
      },
    });
    new Gauge({
      name: 'chat_outbox_failed',
      help: '전달을 포기한 아웃박스 행 수(사람이 볼 것)',
      registers,
      async collect() {
        this.set((await once()).failed);
      },
    });
  }

  /** 도는 턴 수는 TurnService가 알려 준다(순환 의존을 피하려고 함수로 받는다). */
  watchRunningTurns(count: () => number): void {
    new Gauge({
      name: 'chat_turns_running',
      help: '이 인스턴스에서 도는 턴 수',
      registers: [this.registry],
      collect() {
        this.set(count());
      },
    });
  }
}
