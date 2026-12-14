-- 예약 변경: 새 시간에 홀드를 잡고 원래 예약을 가리킨다. 고객이 새 홀드를 확정할 때 원래 예약을 취소한다.
ALTER TABLE bookings ADD COLUMN replaces_booking_id uuid REFERENCES bookings(id);

-- 한 예약에 진행 중인(홀드 상태인) 변경은 하나뿐이다. 변경을 다시 요청하면 앞의 변경 홀드를 취소하고 새로 잡는다.
CREATE UNIQUE INDEX bookings_one_pending_change ON bookings (replaces_booking_id) WHERE status = 'held';

-- 대화별 예약 목록(list_bookings).
CREATE INDEX bookings_conversation ON bookings (conversation_id, created_at);
