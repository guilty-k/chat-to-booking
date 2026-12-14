-- 외부 API로 보낼 요청. tool은 이 행만 쓰고(실행 기록과 같은 트랜잭션), 실제 호출은 전달 작업이 한다.
CREATE TABLE outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL,
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  -- 외부 API에 Idempotency-Key로 보낸다. 같은 요청을 몇 번 다시 보내도 상대 쪽에서 한 건이 되게 한다.
  idempotency_key text NOT NULL UNIQUE,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  -- 전달 중인 인스턴스의 임대. 호출 중에 죽으면 이 시각이 지난 뒤 다른 인스턴스가 다시 보낸다.
  locked_by       text,
  locked_until    timestamptz,
  last_error      text,
  result          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz
);
CREATE INDEX outbox_due ON outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX outbox_conversation ON outbox (conversation_id, created_at);
