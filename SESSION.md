# 세션 기록

세션: local_b28e6930-c488-4f85-affc-f8de88e22ae3

다음에 이 작품을 이어서 할 세션이 이 파일만 읽고 이어갈 수 있게 유지한다.

- 용도: 공고 지원용 포트폴리오. 연결된 공고 폴더와 회사는 커밋하지 않는 `COMPANIES.local.md`(상위 폴더)에 있다.
- 기한: 공고 자체는 상시채용이다. 면접 전에 보여 줄 수 있게 **마일스톤 `v0.1 데모` 2026-12-08**로 잡았다.

## 현재 상태 (2026-11-30)

v0.1 범위의 구현과 검증을 마쳤다. 가짜 LLM 기준이다.

- PR #6(골격·CI), #7(턴 스트리밍), #8(예약 tool), #9(공급자 장애 처리)는 머지됐다. #10(데모 화면·배포 설정)은 auto-merge를 예약했다.
- 테스트: 단위 14개, 통합 18개(실제 PostgreSQL). 통합은 3회 반복 실행해 모두 통과했다.
- `docker compose --profile app up --build`로 띄워 브라우저에서 시나리오 3개를 직접 확인했다.
  - 대화 → 홀드 → 확정
  - 끊기 → 이어받기
  - 503 → 보조 공급자 전환
- **배포는 하지 않았다.** `render.yaml`(무료 웹 + 무료 PostgreSQL)만 준비했다. 계정을 만들고 연결하는 일은 사용자가 정해야 한다.
- 실제 Anthropic API는 호출하지 않았다. 키와 비용이 필요하다.

## 결정 사항과 이유

- **NestJS 11**: 12는 ESM 전용이라 Jest(CommonJS)와 맞지 않는다.
- **ORM 없이 `pg`와 SQL 마이그레이션을 쓴다.** PostgreSQL 기능(부분 유니크 인덱스, `FOR UPDATE SKIP LOCKED`, `ON CONFLICT`, advisory lock)을 코드에 그대로 드러내려는 선택이다.
- **가짜 LLM이 기본**이다. 응답이 결정적이고, 메시지 표식으로 장애를 주입한다. 표식은 기본 공급자에만 적용되고, 보조 공급자는 `[[fail-all:…]]`만 따른다.
- **Anthropic 공급자의 기본 모델**은 `claude-opus-5-5`다(`ANTHROPIC_MODEL`로 바꾼다). 거절에 대비해 서버 측 fallback(`fallbacks: "default"`)을 켰다.
- 설계 결정의 정본은 README의 "설계 결정"이다.

## 실행 환경 메모

- Docker Desktop의 자격 증명 헬퍼가 멈춘다. 빈 `DOCKER_CONFIG`(config.json `{}`, `cli-plugins/`에 compose·buildx를 심볼릭 링크)와 `DOCKER_HOST=unix://$HOME/.docker/run/docker.sock`으로 돌렸다.
- 통합 테스트는 테스트 파일마다 `t_…` 데이터베이스를 새로 만들고 지운다(`DATABASE_ADMIN_URL`, 기본 localhost:55432).

## 다음 할 일

- 배포: 사용자가 Render 계정을 만들고 Blueprint로 연결하면 된다. 다른 무료 호스팅을 고를 수도 있다.
- 실제 모델 검증: `LLM_PROVIDER=anthropic`으로 같은 시나리오를 돌린다(비용이 드니 사용자 확인 필요).
- 인증(대화·예약 소유 검사), 다중 인스턴스 실시간 전달(`LISTEN/NOTIFY`)은 v0.2 후보다.
