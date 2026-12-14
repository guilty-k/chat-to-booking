/**
 * 고객에게 보이는 실패 문장. 공급자 오류 원문(HTTP 상태와 본문, 요청 ID, 내부 주소 등)은 로그와 DB에만 남기고
 * 스트림 이벤트·조회 API에는 코드별로 정한 문장만 보낸다.
 */
const MESSAGES: Record<string, string> = {
  unavailable: 'AI 응답 서버에 일시적인 문제가 있어 답변을 끝내지 못했습니다. 잠시 뒤 다시 보내 주세요.',
  rate_limited: '지금 요청이 많아 답변을 끝내지 못했습니다. 잠시 뒤 다시 보내 주세요.',
  timeout: 'AI 응답이 너무 늦어 답변을 멈췄습니다. 잠시 뒤 다시 보내 주세요.',
  bad_request: '이 메시지로는 답변을 만들지 못했습니다. 표현을 바꿔 다시 보내 주세요.',
  owner_lost: '처리하던 서버가 멈춰 답변을 끝내지 못했습니다. 다시 보내 주세요.',
};
const FALLBACK = '응답 생성 중 오류가 발생했습니다. 다시 보내 주세요.';

export function customerMessage(code: string | null | undefined): string {
  return (code && MESSAGES[code]) || FALLBACK;
}
