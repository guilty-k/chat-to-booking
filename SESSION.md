# 세션 기록

세션: local_b28e6930-c488-4f85-affc-f8de88e22ae3

다음에 이 작품을 이어서 할 세션이 이 파일만 읽고 이어갈 수 있게 유지한다.

- 용도: 공고 지원용 포트폴리오. 연결된 공고 폴더와 회사는 커밋하지 않는 `COMPANIES.local.md`(상위 폴더)에 있다.
- 기한: 공고 자체는 상시채용이다. 면접 전에 보여 줄 수 있게 **마일스톤 `v0.1 데모` 2026-12-08**로 잡았다.

## 현재 상태 (2026-12-07)

v0.1(데모)에 이어 v0.2의 두 가지를 마쳤다. 모두 가짜 LLM 기준이다.

- **v0.2 인증**(#13, PR #14 머지): 대화 접근 토큰. 토큰 없으면 401, 남의 자원은 404.
- **v0.2 다중 인스턴스**(#15): `LISTEN/NOTIFY` 전달, 인스턴스 간 취소·구독 유지 신호, 턴 임대와 회수, 회수된 턴 이어 쓰기 차단.
- **정상 종료**(#17): 종료 신호 때 도는 턴을 `cancelled(shutdown)`으로 닫은 뒤 DB 연결을 끊는다. 추가한 테스트가 수정 전 코드에서 실패하는지는 따로 돌려 보지 않았다.
- 테스트: 단위 14개, 통합 31개(실제 PostgreSQL). 그중 8개는 한 프로세스에 인스턴스 2개 이상을 띄운다.
- 실제 프로세스 2개로도 확인했다: A→B 이어받기, B로 취소, A를 `kill -9`한 뒤 B의 회수(README "여러 인스턴스"의 표).
- **부하 실험**(#19, #21): `scripts/load.mjs`로 두 인스턴스에 동시 10~400 대화를 걸었다. 실패·깨진 스트림은 0. PostgreSQL 쓰기 횟수가 병목이라 `text_delta`를 40ms 창으로 묶었고, 동시 200의 턴 시간이 3.1초 → 1.9초가 됐다. 결과는 `docs/load-test.md`. 통합 테스트는 33개.
- **배포는 하지 않았다.** `render.yaml`은 공식 문서와 대조해 PORT·PostgreSQL 버전을 명시했다(#11). 사용자가 Render 계정을 만들어 Blueprint로 연결해야 한다.
- 실제 Anthropic API는 호출하지 않았다. 키와 비용이 필요하다.

## 결정 사항과 이유

- **NestJS 11**: 12는 ESM 전용이라 Jest(CommonJS)와 맞지 않는다.
- **ORM 없이 `pg`와 SQL 마이그레이션을 쓴다.** PostgreSQL 기능(부분 유니크 인덱스, `FOR UPDATE SKIP LOCKED`, `ON CONFLICT`, advisory lock)을 코드에 그대로 드러내려는 선택이다.
- **가짜 LLM이 기본**이다. 응답이 결정적이고, 메시지 표식으로 장애를 주입한다. 표식은 기본 공급자에만 적용되고, 보조 공급자는 `[[fail-all:…]]`만 따른다.
- **Anthropic 공급자의 기본 모델**은 `claude-opus-5-5`다(`ANTHROPIC_MODEL`로 바꾼다). 거절에 대비해 서버 측 fallback(`fallbacks: "default"`)을 켰다.
- **인증은 계정 없이 대화 토큰으로** 했다. 고객 계정·로그인은 이 작품의 주제(LLM 턴과 예약의 정합성)가 아니라서 넣지 않았다.
- **인스턴스 간 전달은 브로커 없이 PostgreSQL `LISTEN/NOTIFY`**로 했다. 신호에는 턴 ID만 싣고 내용은 DB에서 읽게 해서, 신호 유실이 지연으로만 끝난다.
- 설계 결정의 정본은 README의 "설계 결정"이다.

## 실행 환경 메모

- Docker Desktop의 자격 증명 헬퍼가 멈춘다. 빈 `DOCKER_CONFIG`(config.json `{}`, `cli-plugins/`에 compose·buildx를 심볼릭 링크)와 `DOCKER_HOST=unix://$HOME/.docker/run/docker.sock`으로 돌렸다.
- zsh는 따옴표 없는 변수를 단어로 나누지 않는다. `env $E cmd`처럼 환경 변수 묶음을 넘기면 한 덩어리가 된다. `export`로 넣는다.
- 통합 테스트는 테스트 파일마다 `t_…` 데이터베이스를 새로 만들고 지운다(`DATABASE_ADMIN_URL`, 기본 localhost:55432).

## 다음 할 일

- 배포: 사용자가 Render 계정을 만들고 Blueprint로 연결하면 된다. URL을 받으면 health·홀드→확정·끊기→이어받기를 확인하고 README에 데모 링크를 넣는다.
- 실제 모델 검증: `LLM_PROVIDER=anthropic`으로 같은 시나리오를 돌린다(비용이 드니 사용자 확인 필요).
- 후보: 턴 안에서 대화 기록 다시 읽지 않기(부하 실험의 남은 병목, 효과 미측정), 외부 API tool용 아웃박스, 예약 취소·변경 tool, 구조화 로그·지표.
