/**
 * 통합 테스트 한 개의 시간 제한. jest.config.js의 projects 안에 testTimeout을 두면 Jest 30은 적용하지 않고
 * 기본 5초를 쓴다(실측). kill -9 테스트는 자식 서버 기동과 임대 대기로 평소 3~4초라 부하 때 5초를 넘었다(#89).
 */
jest.setTimeout(30_000);
