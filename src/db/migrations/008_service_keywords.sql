-- 카테고리 공통어('청소')는 같은 카테고리(cleaning) 서비스에 고르게 둔다. 한쪽에만 있으면 그 말 하나로 다른 서비스를 이긴다.
-- ("이사 청소"에서 '청소'가 정기 홈클리닝에만 있어, 동률일 때 싼 홈클리닝이 골라졌다.)
-- 가전 서비스에는 넣지 않는다. 넣으면 "집 청소"가 가장 싼 냉장고 청소로 간다. "에어컨 청소"는 더 긴 키워드(에어컨)가 이긴다.
UPDATE services SET keywords = array_append(keywords, '청소')
WHERE category = 'cleaning' AND NOT ('청소' = ANY (keywords));
