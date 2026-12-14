-- 뒤에서 끝난 일(아웃박스 전달 결과)을 고객에게 알리는 문장.
-- messages에 바로 넣지 않는다: 그 대화에 턴이 돌고 있으면 tool_use와 tool_result 사이에 끼어 기록 형식이 깨진다.
-- 고객이 다음 메시지를 보낼 때 그 메시지에 붙이고(attached_message_id), 모델 기록에서는 그 메시지 앞에 둔다.
CREATE TABLE notices (
  id                  bigserial PRIMARY KEY,
  conversation_id     uuid NOT NULL REFERENCES conversations(id),
  -- 아웃박스 행 하나에 알림 하나. 전달 결과를 두 인스턴스가 동시에 써도 하나만 남는다.
  outbox_id           uuid NOT NULL UNIQUE REFERENCES outbox(id),
  status              text NOT NULL CHECK (status IN ('delivered', 'failed')),
  text                text NOT NULL,
  attached_message_id bigint REFERENCES messages(id),
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notices_conversation ON notices (conversation_id, id);
CREATE INDEX notices_unattached ON notices (conversation_id) WHERE attached_message_id IS NULL;
CREATE INDEX notices_attached ON notices (attached_message_id) WHERE attached_message_id IS NOT NULL;
