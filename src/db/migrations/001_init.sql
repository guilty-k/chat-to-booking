-- 서비스 카탈로그. 이름·가격은 데모용으로 지어낸 값이다.
CREATE TABLE services (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  category    text NOT NULL,
  keywords    text[] NOT NULL DEFAULT '{}',
  base_price  integer NOT NULL CHECK (base_price >= 0),
  duration_min integer NOT NULL CHECK (duration_min > 0)
);

INSERT INTO services (id, name, category, keywords, base_price, duration_min) VALUES
  ('svc_home_clean',  '정기 홈클리닝 (3시간)',   'cleaning', '{청소,홈클리닝,집청소,엉망,더러,정리}', 59000, 180),
  ('svc_move_clean',  '이사·입주 청소',          'cleaning', '{이사,입주,입주청소,이사청소}',          190000, 360),
  ('svc_aircon',      '벽걸이 에어컨 분해 세척', 'appliance', '{에어컨,냄새,곰팡이}',                   70000, 90),
  ('svc_fridge',      '냉장고 청소',             'appliance', '{냉장고}',                               45000, 60),
  ('svc_mold',        '욕실 곰팡이 제거',        'repair',   '{욕실,화장실,곰팡이,실리콘}',            80000, 120);
