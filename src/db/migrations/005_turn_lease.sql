-- 턴 임대. 턴을 돌리는 인스턴스가 owner이고, 도는 동안 heartbeat_at을 주기적으로 갱신한다.
-- heartbeat가 오래 멈춘 running 턴은 소유 인스턴스가 죽은 것으로 보고 어느 인스턴스든 회수한다.
ALTER TABLE turns ADD COLUMN owner text;
ALTER TABLE turns ADD COLUMN heartbeat_at timestamptz;
UPDATE turns SET heartbeat_at = created_at WHERE status = 'running';
CREATE INDEX turns_running_heartbeat ON turns (heartbeat_at) WHERE status = 'running';
