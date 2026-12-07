# chat-to-booking

고객의 정리되지 않은 말("집이 너무 엉망이에요")을 **서비스 탐색 → 빈 시간 안내 → 예약 홀드 → 고객의 직접 확정**으로 잇는 LLM 백엔드입니다. NestJS와 PostgreSQL로 만들었습니다.

확률적으로 동작하는 LLM과 정확해야 하는 예약 백엔드 사이의 경계를 다룹니다. 다룬 문제는 다섯 가지입니다.

- 응답 스트리밍의 순서와 이어받기
- 연결 끊김과 취소의 구분
- provider 장애 시 재시도와 fallback
- tool 실행의 멱등성
- 정원 초과 방지와 확정 권한

## 실행 또는 감상 방법

```bash
docker compose --profile app up -d --build --wait
open http://localhost:3000
```

브라우저 데모의 왼쪽은 대화이고 오른쪽은 DB에 저장된 스트림 이벤트(`seq`)입니다. 다음을 직접 해 볼 수 있습니다.

- **연결 끊기 → 이어받기**: 응답 중간에 브라우저 연결만 끊습니다. 서버는 계속 생성하고, `Last-Event-ID` 다음 이벤트부터 빠짐이나 중복 없이 이어받습니다.
- **응답 취소**: 모델 호출만 멈춥니다. 고객이 본 만큼은 `partial`로 기록에 남습니다.
- **장애 흉내**: 메시지에 표식을 넣으면 가짜 LLM이 장애를 흉내 냅니다.

  | 표식 | 동작 |
  |------|------|
  | `[[fail:503]]` | 재시도 후 보조 공급자로 전환 |
  | `[[midfail]]` | 출력 뒤에 실패하며, 재시도하지 않음 |
  | `[[hang]]` | 첫 토큰 timeout |
  | `[[slow]]` | 느린 응답 |
- **예약 확정**: 홀드 카드의 버튼은 고객 API(`POST /bookings/:id/confirm`)를 부릅니다. AI가 쓸 수 있는 tool 중에는 확정 tool이 없습니다.

개발 환경:

```bash
npm ci
npm run db:up                 # PostgreSQL 16 (localhost:55432)
npm run dev                   # http://localhost:3000
npm test && npm run test:int  # 단위·통합(실제 PostgreSQL)
```

실제 모델로 돌리려면 `LLM_PROVIDER=anthropic`과 `ANTHROPIC_API_KEY`를 줍니다. 모델은 `ANTHROPIC_MODEL`로 고르며 기본값은 `claude-opus-5-5`입니다. **실제 API로 호출해 본 적은 아직 없습니다**(아래 "확인하지 못한 것").

## API

| 메서드 | 경로 | 설명 |
|---|---|---|
| POST | `/conversations` | 대화를 만들고 `{id, token}`을 돌려줍니다. 토큰은 이 응답에서만 볼 수 있습니다. |
| POST | `/conversations/:id/turns` | `{message}`를 보내고 응답을 **SSE**로 받습니다. `Idempotency-Key` 헤더가 같으면 같은 턴을 재생합니다. |
| GET | `/turns/:id/events` | 이어받기입니다. `Last-Event-ID` 헤더나 `?after=` 다음부터 보냅니다. |
| POST | `/turns/:id/cancel` | 모델 호출을 중단합니다. 응답은 202입니다. |
| GET | `/turns/:id`, `/conversations/:id/messages` | 상태와 기록을 조회합니다. |
| GET | `/bookings/:id` | 예약을 조회합니다. |
| POST | `/bookings/:id/confirm`, `/bookings/:id/cancel` | 고객이 직접 확정하거나 취소합니다. |

`POST /conversations`를 뺀 모든 요청에는 `Authorization: Bearer <대화 토큰>`이 필요합니다. 토큰이 없거나 형식이 틀리면 401, 그 대화의 토큰이 아니면 404입니다.

스트림 이벤트는 순서대로 다음과 같습니다.

- `turn_started` → `provider`
- `text_delta`*
- `tool_call` / `tool_result`
- (`attempt_failed`)
- `turn_completed` | `turn_failed` | `turn_cancelled`

## 설계 결정

### 스트리밍과 턴

- **이벤트를 먼저 저장하고 그다음에 보냅니다.** 모든 이벤트를 `turn_events(turn_id, seq)`에 저장한 뒤 구독자에게 보냅니다. SSE `id`가 `seq`라서 `EventSource`의 자동 재연결도 그대로 이어받습니다.
- **구독 순서**: 실시간 구독을 먼저 걸고 DB를 읽습니다. 그 사이에 나온 이벤트는 `seq`로 중복을 제거합니다. 이 프로세스에서 돌지 않는 턴은 DB를 폴링합니다.
- **연결 끊김과 취소를 구분합니다.** 탭을 잠깐 닫거나 네트워크가 끊겨도 턴은 계속 돌고, 다시 붙으면 이어받습니다. 구독자가 없는 상태가 `TURN_IDLE_ABORT_MS`(기본 30초) 동안 이어질 때만 모델 호출을 멈춥니다(`cancelled(client_gone)`). 명시적인 취소는 `user_cancel`로 닫습니다.
- **상태 변경과 종료 이벤트는 한 트랜잭션에 씁니다.** 구독자 알림은 커밋한 뒤에 합니다. 그래서 "상태는 completed인데 종료 이벤트가 없는" 순간이 없습니다.
- **턴 멱등성**: `(conversation_id, idempotency_key)`가 유니크입니다. 네트워크 재시도로 같은 요청이 다시 오면 모델을 다시 부르지 않고 저장된 이벤트를 처음부터 보냅니다.
- **동시 턴 금지**: 부분 유니크 인덱스(`WHERE status = 'running'`)로 한 대화에서 동시에 도는 턴을 하나로 제한합니다. 두 번째 요청은 409입니다.
- **재시작 복구**: 프로세스가 죽으면 모델 스트림도 사라집니다. 그래서 시작할 때 남은 `running` 턴을 `failed(server_restart)`로 닫아, 구독자가 끝없이 기다리지 않게 합니다.

### 모델 호출

- **출력 전 실패만 재시도합니다.** 한 글자라도 나간 뒤에 다시 부르면 같은 문장이 두 번 나가거나 다른 답이 이어 붙습니다. 출력 뒤 실패는 `failed`로 닫고, 본 만큼만 `partial`로 저장합니다.
- **재시도 대상**: 429, 408/409/5xx, 연결 오류, timeout입니다. 400 같은 요청 오류는 바로 포기합니다.
- **재시도 방식**: 지수 백오프에 full jitter를 더하고 상한을 둡니다. 공급자당 2회 시도한 뒤 보조 공급자로 넘어갑니다. 한 턴 안에서 전환했으면 다음 모델 호출(tool 결과 뒤)도 보조 공급자에서 시작합니다.
- **timeout**: 첫 토큰 timeout과 출력 사이 idle timeout을 시도마다 자식 `AbortController`로 걸어, 공급자 호출을 실제로 끊습니다.
- **이벤트로 남깁니다.** 재시도·전환·포기를 `attempt_failed` 이벤트로 남겨 로그 없이도 스트림에서 보입니다.

### tool 실행과 예약

- **tool 실행은 한 번뿐입니다.** `tool_executions`의 PK는 `(대화 ID, tool call ID)`입니다. 실행 기록과 부수 효과(예약 행)를 같은 트랜잭션으로 써서, "예약은 됐는데 기록이 없다"는 상태가 생기지 않습니다. 같은 tool call이 동시에 두 번 오면 뒤쪽은 앞쪽의 커밋을 기다렸다가 저장된 결과(`replayed: true`)를 받습니다.
- **tool 실패 처리**: tool 예외가 나면 SAVEPOINT로 부수 효과만 되돌리고 실패를 기록합니다. 내부 오류 내용은 모델에 넘기지 않습니다.
- **정원**: 홀드는 슬롯 행을 `SELECT … FOR UPDATE`로 잠그고, 정원 검사와 증가를 한 덩어리로 합니다. 정원 2인 슬롯에 홀드 6건을 동시에 넣으면 2건만 잡힙니다(통합 테스트).
- **AI는 확정할 수 없습니다.** AI는 홀드(만료 시각이 있는 임시 점유)까지만 할 수 있습니다. 확정과 결제는 고객이 호출하는 API에만 있습니다. 확정은 상태 기반으로 멱등이어서 두 번 눌러도 같은 결과가 나옵니다.
- **만료 회수**: `FOR UPDATE SKIP LOCKED` CTE 한 문장으로 만료 처리와 자리 반환을 합니다. 여러 인스턴스가 동시에 돌아도 서로 다른 행을 가져가고, 확정 중인 행은 건너뜁니다. 확정 시점에 만료가 보이면 그 자리에서 회수합니다.
- **잠금 순서**: 잠금은 항상 bookings → slots 순서로 겁니다.

### 접근 제어

- **대화 접근 토큰**: 로그인 계정 없이, 대화를 만든 쪽이 받은 토큰(256비트 난수)이 그 대화와 거기서 나온 턴·예약의 열쇠입니다. 턴과 예약은 자기 대화를 거쳐 소유를 확인합니다.
- **DB에는 SHA-256 해시만 저장합니다.** DB가 유출돼도 토큰 원문은 나오지 않습니다. 토큰이 충분히 긴 난수라서 비밀번호용 느린 해시나 솔트는 쓰지 않았습니다. 비교는 `timingSafeEqual`로 합니다.
- **남의 자원은 404입니다.** 403을 주면 그 ID가 있다는 사실이 드러납니다. 없는 자원과 남의 자원의 응답 본문을 같게 했습니다(통합 테스트).
- **AI의 권한은 그대로입니다.** tool은 서버가 넘긴 대화 ID 안에서만 실행됩니다. 모델이 다른 대화나 예약 ID를 지어내도 닿을 경로가 없습니다.

## 한계

- **고객 계정이 없습니다.** 대화 토큰은 "이 대화를 만든 브라우저"만 증명합니다. 토큰을 잃으면 그 대화와 예약을 다시 열 수 없고, 토큰 만료·폐기도 없습니다. 실제 서비스라면 로그인한 고객 ID에 대화를 묶고, 이 토큰 자리에 세션을 둡니다.
- **단일 인스턴스를 가정합니다.** 다른 인스턴스에서 도는 턴은 DB 폴링으로 받습니다(지연 300ms). 여러 대로 늘리려면 `LISTEN/NOTIFY`나 메시지 브로커를 붙이고, 재시작 복구도 인스턴스별 임대로 바꿔야 합니다.
- **외부 API 호출 tool**(결제 등)은 DB 트랜잭션 하나로 묶을 수 없습니다. 아웃박스와 외부 멱등성 키가 필요합니다.
- `text_delta`를 조각마다 한 행씩 저장합니다. 트래픽이 크면 묶어서 쓰기가 필요합니다.

## 확인하지 못한 것

- **실제 Anthropic API 호출**: 타입 검사와 메시지 변환 단위 테스트까지만 했습니다. 키와 비용이 필요합니다.
- 대화 기록을 DB에서 다시 만들어 보내므로 thinking 블록은 다음 요청에 넘기지 않습니다. 실제 모델에서 이 방식이 문제없는지 확인하지 않았습니다.

## 출처와 사용한 도구

| 항목 | 종류 | 출처 | 라이선스·약관 |
|------|------|------|---------------|
| Claude Code | AI 도구 | Anthropic | 설계·구현·테스트 작성에 사용. 결과는 직접 실행해 검증 |
| NestJS | 코드 | github.com/nestjs/nest | MIT |
| node-postgres (`pg`) | 코드 | github.com/brianc/node-postgres | MIT |
| Anthropic TypeScript SDK | 코드 | github.com/anthropics/anthropic-sdk-typescript | Apache-2.0 |
| Jest, ts-jest, supertest | 코드 | npm | MIT |
| PostgreSQL | 소프트웨어 | postgresql.org | PostgreSQL License |
| 서비스 카탈로그·가격 | 데이터 | 데모용으로 지어낸 값 | — |
