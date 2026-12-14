-- 끝나고 보관 기간이 지난 아웃박스 행을 지울 수 있게, 알림은 참조만 잃고 남는다(알림은 대화 기록의 일부).
ALTER TABLE notices ALTER COLUMN outbox_id DROP NOT NULL;
ALTER TABLE notices DROP CONSTRAINT notices_outbox_id_fkey;
ALTER TABLE notices ADD CONSTRAINT notices_outbox_id_fkey FOREIGN KEY (outbox_id) REFERENCES outbox(id) ON DELETE SET NULL;
-- 정리 작업이 "끝난 지 오래된 턴"을 찾는 데 쓴다.
CREATE INDEX turns_finished ON turns (finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX outbox_finished ON outbox (coalesce(delivered_at, next_attempt_at)) WHERE status <> 'pending';
