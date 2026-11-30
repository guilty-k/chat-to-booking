CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 턴: 고객 메시지 하나와 그에 대한 AI 응답(여러 번의 모델 호출과 tool 실행 포함) 한 묶음.
CREATE TABLE turns (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id),
  idempotency_key  text NOT NULL,
  status           text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  error_code       text,
  error_message    text,
  provider         text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  UNIQUE (conversation_id, idempotency_key)
);

-- 한 대화에서 동시에 도는 턴은 하나뿐이다. 두 번째 요청은 409로 거절한다.
CREATE UNIQUE INDEX turns_one_running_per_conversation
  ON turns (conversation_id) WHERE status = 'running';

-- 대화 기록. 고치지 않고 덧붙이기만 한다.
CREATE TABLE messages (
  id              bigserial PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  turn_id         uuid NOT NULL REFERENCES turns(id),
  role            text NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content         jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation ON messages (conversation_id, id);

-- 스트림 이벤트. 클라이언트는 seq를 Last-Event-ID로 보내 끊긴 곳부터 이어받는다.
CREATE TABLE turn_events (
  turn_id    uuid NOT NULL REFERENCES turns(id),
  seq        integer NOT NULL,
  type       text NOT NULL,
  data       jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (turn_id, seq)
);
