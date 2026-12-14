-- 정리 작업이 아웃박스 행을 지워도(#57) 알림으로 요청 상태를 답할 수 있게, 요청 ID와 접수 번호를 외래 키 없이 따로 둔다.
ALTER TABLE notices ADD COLUMN request_id uuid;
ALTER TABLE notices ADD COLUMN reference text;
UPDATE notices n SET request_id = n.outbox_id, reference = o.result->>'reference'
  FROM outbox o WHERE o.id = n.outbox_id;
CREATE INDEX notices_request ON notices (request_id);
