-- 대화 토큰 수명: 마지막 사용에서 일정 기간이 지나면 만료, 고객이 직접 폐기할 수 있다.
ALTER TABLE conversations ADD COLUMN token_last_used_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE conversations ADD COLUMN token_revoked_at timestamptz;
