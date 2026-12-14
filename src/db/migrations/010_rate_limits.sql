-- 요청 한도용 고정 창 카운터. 인스턴스가 여럿이어도 같은 행을 세므로 한도가 맞는다.
-- key는 'turn:conv:<대화 ID>', 'turn:ip:<IP 해시>' 꼴이다. IP 원문은 저장하지 않는다.
CREATE TABLE rate_limits (
  key          text NOT NULL,
  window_start timestamptz NOT NULL,
  count        integer NOT NULL,
  PRIMARY KEY (key, window_start)
);
CREATE INDEX rate_limits_window ON rate_limits (window_start);
