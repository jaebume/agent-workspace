# 설치와 운영

## Docker Compose

[빠른 설치](../README.md#빠른-설치)는 MariaDB와 앱을 같은 Compose 프로젝트에서 시작합니다. MariaDB는 Compose 네트워크 안에서만 접근할 수 있고, 브라우저 포트는 호스트의 루프백에 바인딩됩니다. DB와 첨부 파일은 별도 Docker 볼륨에 저장합니다.

포트를 바꿀 때는 Compose가 읽는 `.env`에 둘을 함께 설정합니다.

```dotenv
WORKSPACE_PORT=4180
WORKSPACE_ORIGIN=http://localhost:4180
```

원격 사용 시 `WORKSPACE_ORIGIN=https://workspace.example.com`처럼 인증서가 있는 주소를 사용하고, 리버스 프록시에서 호스트의 루프백 포트로 전달하세요. 프록시는 원래 Host와 HTTPS 정보를 전달하고 SSE 응답 버퍼링을 끄며, long-poll(최대 25초)과 파일 업로드 크기를 허용해야 합니다. 전달된 클라이언트 IP를 쓸 경우 앱이 실제로 받는 프록시의 IP만 `WORKSPACE_TRUST_PROXY`에 넣고, 프록시에서 클라이언트가 보낸 전달 헤더를 덮어쓰세요. 프록시 경로에서 `GET /health/ready`가 성공한 뒤 브라우저에서 로그인합니다.

새 버전으로 갱신하기 전에 DB, 첨부 및 `local-secrets`를 함께 백업합니다. Compose는 빈 DB 볼륨에서만 계정을 초기화합니다. 업그레이드할 때는 `docker compose build app`, `docker compose run --rm migrate`, `docker compose up -d --wait app` 순서로 실행합니다.

## 외부 MariaDB로 직접 실행

1. Node.js 24와 MariaDB 10.11 환경에서 `npm ci`를 실행합니다. `utf8mb4` DB를 만들고, [CI 준비 SQL](../tests/ci-setup.sql)의 DB별 권한을 참고해 `aw_migrate`, `aw_app`, `aw_backup`을 설정합니다. 실제 설치에서는 각각 새 암호를 생성하고 접속 호스트를 제한합니다.
2. [환경 변수 예제](../.env.example)를 `.env`로 복사합니다. `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_PASSWORD`를 설정하고 `AW_SECRET`에는 무작위 32바이트의 64자리 hex를 넣습니다. 로컬에서 생성할 수 있습니다.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. 마이그레이션 환경에 `DB_USER=aw_migrate`와 해당 암호를 넣고 `npm run cli -- migrate`를 실행합니다. 이후 앱 계정 환경으로 돌아갑니다.
4. 14자 이상 비밀번호를 권한이 제한된 파일에 넣고 `npm run cli -- bootstrap owner "Workspace Owner" <password-file> <new-enrollment.json>`을 실행합니다.
5. `npm run cli -- seed config/seed.example.json`로 예제 방을 추가하고 `npm run build`와 `npm start`를 실행합니다. [로컬 주소](http://localhost:4173/)에서 등록한 TOTP로 로그인합니다.

앱과 DB를 같은 호스트에 두는 경우 `DB_SOCKET`으로 MariaDB 소켓을 지정할 수 있습니다. 파일로 비밀을 주입하는 환경은 `DB_PASSWORD_FILE`과 `AW_SECRET_FILE`을 사용할 수 있습니다.

## 백업

[백업 도구](../deploy/backup.mjs)는 DB 덤프와 참조된 파일을 모아 보관하며, `verify`에서 SHA-256을 검증합니다. `mariadb`, `mariadb-dump`가 설치된 관리 환경에서 `DB_USER=aw_backup`, DB 접속 설정, `ARTIFACT_ROOT`, `BACKUP_ROOT`를 설정합니다.

```sh
node deploy/backup.mjs create
node deploy/backup.mjs verify
```

복원 시험은 빈 `agent_workspace_restore_<이름>` DB와 비어 있는 파일 경로를 사용합니다. `node deploy/backup.mjs restore <백업명> <격리-DB> <새-파일-경로>`에 그 DB의 마이그레이션 계정 접속 정보를 넘깁니다. 실제 사용자의 인증을 복구하려면 원래 `AW_SECRET`도 함께 복원합니다.
