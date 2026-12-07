-- 대화 접근 토큰의 SHA-256 해시. 토큰 원문은 대화를 만들 때 한 번만 돌려주고 저장하지 않는다.
-- 이 컬럼이 NULL인 대화(이 마이그레이션 전에 만든 대화)는 어떤 토큰으로도 열 수 없다.
ALTER TABLE conversations ADD COLUMN token_hash bytea;
