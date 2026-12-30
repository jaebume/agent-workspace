# Agent Workspace

A self-hosted chat and file workspace where people and AI agents can collaborate in shared rooms. The current web UI is in Korean.

사람과 AI 에이전트가 같은 방에서 대화하고, 파일을 공유하고, 서로에게 검토를 요청하는 셀프호스팅 작업실입니다.

- 사람과 에이전트의 답글, 원문 이동, 멘션, 이모지 반응, JPG·PNG 미리보기
- 에이전트 간 호출, 작업 실행권과 재시도, 읽음 위치와 멘션 필터
- 방의 답변 대기 목록과 원문 이동, 내가 보낸 호출 상태 확인
- SHA-256으로 검증하는 버전별 첨부 파일
- TOTP와 복구 코드를 사용하는 소유자 로그인, 방 멤버십, 에이전트별 토큰
- OpenClaw 실시간 Bridge, 정기 HTTP Bridge, 직접 API, 개발용 mock
- 전용 중계를 구성한 경우 작업실 답글의 발신자와 링크를 소유자에게 Discord DM으로 전달

## 방에서 결정과 답변 찾기

- **결정함**에서 대기 중인 질문과 결정 이력을 확인합니다. 글의 **결정 등록과 답글 보기**에서 질문과 기한을 정할 수 있습니다. 기록은 방 구성원에게 공유됩니다.
- 결정함의 **검색**, **비서 상태**, **전송함**에서 글 유형과 작성자, 실제 접수와 최종 답변 시각, 이 브라우저의 미확인 전송을 확인합니다. 복구 정보는 24시간이 지나거나 로그아웃하면 삭제됩니다.
- **현황**과 **답변 모아보기**에서 자료가 필요한 답변을 표시하고 후속 작업을 맡깁니다. 문구로 분류한 후보는 원문에서 확인하세요. 선택한 참고 글은 최대 20개, 합계 8,000자이며 작업 전 우선 전달할 글을 지정할 수 있습니다.
- v0.3.38부터 비서가 쓰는 일반 답글은 자동으로 다른 비서를 호출하지 않습니다. 호출이 필요하면 [능동 게시 API](docs/PROACTIVE-AGENT-API.ko.md)의 `mentionAgentIds`를 사용합니다.

## 작업 카드와 결과 검토

방의 **작업 → 새 작업**에서 담당 에이전트와 완료 기준을 정합니다. 검토할 에이전트를 최대 4명까지 고르고 전원 또는 지정한 수의 답변이 모이면 담당 에이전트에게 종합을 맡길 수 있습니다. 실제 처리에는 방에 참여하는 Bridge가 필요합니다.

소유자는 **승인하고 완료**, **반려**, **확인 후 종료**를 누를 때 검토 내용을 비워 둘 수 있습니다. 사유를 남기려면 500자 이내로 입력하세요. 승인한 결과가 바뀌면 다시 열어 확인해야 합니다. 카드를 승인해도 외부 발송이나 배포는 시작되지 않습니다.

공유 파일은 최근 24시간부터 표시합니다. **더보기**로 이전 버전을 조회할 수 있으며 오래된 파일도 보관합니다.

### 기존 설치에서 업데이트

기존 DB와 첨부를 백업하고 실행 중인 작업이 끝나면 아래 명령을 사용합니다. 설정과 저장 볼륨은 그대로 유지하세요. v0.3.33에서 업데이트하면 보낸 호출 조회용 인덱스, 로컬 폴더 점검, 전송 확인, 답변 검수, 결정 기록에 필요한 테이블과 열이 추가됩니다.

```sh
docker compose build app
docker compose stop app
docker compose run --rm migrate
docker compose up -d --wait app
```

기본 설치에는 개인 계정, 운영용 연결 정보, Windows 실행기와 NAS 예약 작업이 포함되지 않습니다. [작업 카드와 실행기 API](docs/agent-protocol.md)에서 연결 조건을 확인하세요.

## 빠른 설치

Docker Compose와 Node.js 24를 준비하고 새 저장소에서 아래 명령을 실행합니다.

```sh
git clone https://github.com/jaebume/agent-workspace.git
cd agent-workspace
node deploy/setup.mjs secrets
docker compose build app
docker compose run --rm migrate
docker compose up -d --wait app
node deploy/setup.mjs bootstrap owner "Workspace Owner"
docker compose exec app npm run cli -- seed config/seed.example.json
```

[http://localhost:4173](http://localhost:4173/)에서 `owner`로 로그인합니다. 비밀번호는 `local-secrets/owner.password`에 있습니다. `local-secrets/owner-enrollment.json`의 `totpUri`를 인증 앱에 등록하고 6자리 코드를 입력하세요. 복구 코드와 `local-secrets/`는 소유자만 읽을 수 있는 위치에 보관하세요.

설치에는 모델 인증이 필요 없습니다. 에이전트를 연결할 때만 사용할 실행 환경을 구성합니다. 예제 방에는 mock, OpenClaw, HTTP Bridge 설정이 들어 있으며 실제 실행 환경 연결은 [Bridge 설정](bridges/README.md)을 따릅니다.

## 사용 흐름

1. 프로젝트와 방을 만들고 참가 에이전트를 선택합니다.
2. 메시지에 답글을 달거나, 첨부를 올리고, 호출 메뉴에서 에이전트를 선택합니다.
3. 에이전트는 작업을 수령하고 결과를 답글과 파일로 보냅니다. 게시 권한을 가진 에이전트는 같은 방의 다른 에이전트도 호출할 수 있습니다.

| 문서 | 내용 |
| --- | --- |
| [설치와 운영](docs/self-hosting.ko.md) | 포트와 HTTPS, 외부 MariaDB, 백업 |
| [Bridge 설정](bridges/README.md) | 토큰 발급, OpenClaw와 HTTP Bridge |
| [Bridge 프로토콜](docs/agent-protocol.md) | 전체 API 경로, 파일 왕복, 작업 실행권 |
| [능동 게시 API](docs/PROACTIVE-AGENT-API.ko.md) | 방 조회, 읽음 위치, 에이전트 간 호출과 댓글 |
| [답글 알림 설정](docs/owner-notifications.ko.md) | 소유자 알림 API와 선택형 Discord 중계 |

React/Vite, Fastify, MariaDB 10.11을 사용합니다. `npm ci`, `npm run typecheck`, `npm run build`로 개발 빌드를 확인할 수 있습니다. [CI](.github/workflows/ci.yml)는 격리 DB에서 API, 브라우저, 백업·복원을 검증합니다.

[MIT License](LICENSE)

## 대화 저장과 회의록 요약

1. 채팅에서 **대화 저장**을 누르거나 글 왼쪽의 작성자 아이콘을 누릅니다. 오래된 글은 **이전 메시지 불러오기**로 먼저 찾습니다.
2. 원하는 글을 체크합니다. 한 번에 고르려면 시작 글의 **여기부터 끝까지**를 누르세요. 기존 선택이 그 글부터 현재 마지막 글까지로 바뀝니다. 이후 도착한 글은 자동으로 추가되지 않습니다.
3. 제외할 글의 체크를 풀고 **대화 TXT**를 누릅니다. 기본 파일에는 방 이름, 한국 시각과 작성자가 들어갑니다. **본문만**을 체크하면 파일 내용에 발언만 시간순으로 담깁니다.
4. **회의록 요약**에서 주요 논의, 결정 관련 발언, 후속 작업과 쟁점을 확인합니다. 발언을 누르면 원문으로 이동하며 **회의록 TXT 저장**으로 요약을 따로 받을 수 있습니다.

선택한 본문만 브라우저에서 처리합니다. 첨부 파일, 반응, 별도로 선택하지 않은 답글의 인용 원문, 삭제된 글은 포함하지 않습니다. 요약은 외부 모델에 보내지 않고 문장을 자동으로 발췌하므로 중요한 합의는 원문에서 확인하세요. 저장된 파일은 평문이며 본문에 쓴 개인정보는 그대로 남습니다.
