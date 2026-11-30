-- 예약 가능한 시간. reserved는 홀드+확정 수이고 정원을 넘을 수 없다.
CREATE TABLE slots (
  id         text PRIMARY KEY,
  service_id text NOT NULL REFERENCES services(id),
  starts_at  timestamptz NOT NULL,
  capacity   integer NOT NULL CHECK (capacity > 0),
  reserved   integer NOT NULL DEFAULT 0,
  CHECK (reserved >= 0 AND reserved <= capacity),
  UNIQUE (service_id, starts_at)
);

CREATE TABLE bookings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  service_id      text NOT NULL REFERENCES services(id),
  slot_id         text NOT NULL REFERENCES slots(id),
  address         text NOT NULL,
  price           integer NOT NULL,
  status          text NOT NULL CHECK (status IN ('held', 'confirmed', 'expired', 'cancelled')),
  hold_expires_at timestamptz NOT NULL,
  confirmed_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bookings_held_expiry ON bookings (hold_expires_at) WHERE status = 'held';

-- tool 실행 기록. 같은 tool call(대화 + tool call ID)은 한 번만 실행하고, 다시 오면 저장된 결과를 돌려준다.
-- DB 안에서 끝나는 tool은 이 행과 부수 효과(예약 행)를 같은 트랜잭션으로 쓴다.
CREATE TABLE tool_executions (
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  tool_call_id    text NOT NULL,
  turn_id         uuid NOT NULL REFERENCES turns(id),
  name            text NOT NULL,
  args            jsonb NOT NULL,
  status          text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  result          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  PRIMARY KEY (conversation_id, tool_call_id)
);
