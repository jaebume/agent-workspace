-- Agent Workspace v0.3.1 — 기준 스키마 (MariaDB 10.6+ / InnoDB / utf8mb4)
-- 상태: 설계 계약. Codex는 이 스키마를 마이그레이션 0001의 출발점으로 사용하고,
--       변경 시 ADR에 사유를 남긴다. 컬럼 추가는 자유, 제약(UNIQUE/CHECK/FK) 제거는 ADR 필수.
-- 검증: contracts/schema_smoke.sql, contracts/race_test.sh 를 MariaDB 10.11.14 에서 실행해 통과(2026-12-11).
-- PostgreSQL 버전은 contracts/postgres/ 에 보관(대안).
--
-- MariaDB 전제와 PostgreSQL 대비 차이
--   * ID는 애플리케이션이 생성하는 UUIDv7 문자열(CHAR(36)). 시간순 정렬되어 InnoDB 클러스터드 인덱스(PK) 삽입 위치가 안정적.
--     (MSSQL의 NEWSEQUENTIALID() 를 쓰는 이유와 같다. UUIDv4 랜덤값은 PK 페이지 분할을 유발)
--   * 시각은 DATETIME(6) + 항상 UTC. 연결마다 SET time_zone = '+00:00'.
--     TIMESTAMP 타입은 자동 갱신 규칙과 2038년 범위 문제 때문에 쓰지 않는다.
--   * JSON 타입은 LONGTEXT 별칭이므로 CHECK (JSON_VALID(...)) 로 검증.
--   * 부분(필터드) UNIQUE 인덱스가 없다 → "조건이 맞을 때만 값, 아니면 NULL"인 생성 컬럼에 UNIQUE를 건다
--     (UNIQUE는 NULL 중복을 허용). MSSQL filtered unique index와 같은 효과.
--   * UPDATE ... RETURNING 이 없다 → 카운터는 UPDATE ... SET x = LAST_INSERT_ID(x + n) 후 SELECT LAST_INSERT_ID().
--   * 기본 격리수준 REPEATABLE READ. 애플리케이션 연결은 READ COMMITTED 로 설정(S-03 참조).

SET NAMES utf8mb4;

-- =====================================================================
-- 1. 주체(Principal)
-- =====================================================================

CREATE TABLE users (
  id            CHAR(36)     NOT NULL PRIMARY KEY,
  display_name  VARCHAR(100) NOT NULL,
  role          VARCHAR(16)  NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  created_at    DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  disabled_at   DATETIME(6)  NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 나중에 Google OAuth를 붙일 때 users를 바꾸지 않도록 분리
CREATE TABLE user_identities (
  provider      VARCHAR(16)  NOT NULL CHECK (provider IN ('local','google','oidc')),
  subject       VARCHAR(255) NOT NULL,      -- local: 로그인ID, google: ID 토큰의 'sub'(이메일 아님)
  user_id       CHAR(36)     NOT NULL,
  email         VARCHAR(255) NULL,
  password_hash VARCHAR(255) NULL,          -- provider='local'만. Argon2id
  created_at    DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  PRIMARY KEY (provider, subject),
  CONSTRAINT fk_ui_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE agents (
  id               VARCHAR(32)  NOT NULL PRIMARY KEY CHECK (id REGEXP '^[a-z][a-z0-9_-]{1,31}$'),
  display_name     VARCHAR(100) NOT NULL,
  owner_user_id    CHAR(36)     NOT NULL,
  adapter_type     VARCHAR(16)  NOT NULL CHECK (adapter_type IN ('openclaw','http_bridge','manual','mock')),
  delivery_mode    VARCHAR(16)  NOT NULL CHECK (delivery_mode IN ('realtime','scheduled','manual')),
  schedule_hint    VARCHAR(100) NULL,       -- UI 표시용 '09:00/21:00'
  default_job_ttl_sec INT       NOT NULL DEFAULT 86400,
  capabilities     JSON         NOT NULL DEFAULT ('[]') CHECK (JSON_VALID(capabilities)),
  verification     VARCHAR(16)  NOT NULL DEFAULT 'unverified' CHECK (verification IN ('unverified','verified','mock')),
  enabled          TINYINT(1)   NOT NULL DEFAULT 1,
  last_seen_at     DATETIME(6)  NULL,
  bridge_version   VARCHAR(32)  NULL,
  created_at       DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  CONSTRAINT fk_agent_owner FOREIGN KEY (owner_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE agent_credentials (
  id            CHAR(36)    NOT NULL PRIMARY KEY,
  agent_id      VARCHAR(32) NOT NULL,
  token_prefix  VARCHAR(32) NOT NULL,       -- short prefix for identification and logs
  token_hash    CHAR(64)    NOT NULL,       -- SHA2(token,256) hex. 원문 저장 금지
  scopes        JSON        NOT NULL DEFAULT ('["agent:inbox","agent:run"]') CHECK (JSON_VALID(scopes)),
  expires_at    DATETIME(6) NOT NULL,
  revoked_at    DATETIME(6) NULL,
  last_used_at  DATETIME(6) NULL,
  created_at    DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  UNIQUE KEY uq_cred_hash (token_hash),
  CONSTRAINT fk_cred_agent FOREIGN KEY (agent_id) REFERENCES agents(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =====================================================================
-- 2. 프로젝트 / 방 / 멤버십
-- =====================================================================

CREATE TABLE projects (
  id            CHAR(36)     NOT NULL PRIMARY KEY,
  owner_user_id CHAR(36)     NOT NULL,
  slug          VARCHAR(63)  NOT NULL CHECK (slug REGEXP '^[a-z0-9][a-z0-9-]{1,62}$'),
  name          VARCHAR(200) NOT NULL,
  description   TEXT         NULL,
  archived_at   DATETIME(6)  NULL,
  created_at    DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  UNIQUE KEY uq_project_slug (slug),
  CONSTRAINT fk_project_owner FOREIGN KEY (owner_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE rooms (
  id            CHAR(36)     NOT NULL PRIMARY KEY,
  project_id    CHAR(36)     NOT NULL,
  kind          VARCHAR(16)  NOT NULL CHECK (kind IN ('dm','project','discussion')),
  title         VARCHAR(200) NOT NULL,
  last_seq      BIGINT       NOT NULL DEFAULT 0,   -- 방 내부 메시지 순번 카운터(행 잠금으로 증가)
  archived_at   DATETIME(6)  NULL,
  created_at    DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  CONSTRAINT fk_room_project FOREIGN KEY (project_id) REFERENCES projects(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE room_members (
  room_id        CHAR(36)    NOT NULL,
  principal_type VARCHAR(8)  NOT NULL CHECK (principal_type IN ('user','agent')),
  principal_id   VARCHAR(36) NOT NULL,      -- users.id 또는 agents.id
  can_post       TINYINT(1)  NOT NULL DEFAULT 1,
  can_upload     TINYINT(1)  NOT NULL DEFAULT 1,
  joined_at      DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  PRIMARY KEY (room_id, principal_type, principal_id),
  CONSTRAINT fk_rm_room FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =====================================================================
-- 3. 전역 이벤트 순번 (SSE 커서 기준)
--    AUTO_INCREMENT도 "할당 순서 ≠ 커밋 순서"라 커서 조회에서 누락이 생긴다(REVIEW R-01).
--    단일 카운터 행을 트랜잭션 안에서 UPDATE → 행 X락이 커밋까지 유지 → 순번 순서 = 커밋 순서.
--    할당: UPDATE stream_counter SET last_seq = LAST_INSERT_ID(last_seq + :n) WHERE id = 1;
--          SELECT LAST_INSERT_ID();   -- 연결(세션) 단위 값. 방금 UPDATE 직후에 읽을 것
-- =====================================================================

CREATE TABLE stream_counter (
  id        TINYINT NOT NULL PRIMARY KEY CHECK (id = 1),
  last_seq  BIGINT  NOT NULL
) ENGINE=InnoDB;
INSERT INTO stream_counter VALUES (1, 0);

CREATE TABLE events (
  seq          BIGINT       NOT NULL PRIMARY KEY,   -- stream_counter에서 할당(AUTO_INCREMENT 아님, 의도적)
  project_id   CHAR(36)     NULL,
  room_id      CHAR(36)     NULL,
  type         VARCHAR(64)  NOT NULL,               -- 'message.created','job.updated' ...
  subject_id   VARCHAR(100) NOT NULL,
  payload      JSON         NOT NULL DEFAULT ('{}') CHECK (JSON_VALID(payload)),
  causation_id VARCHAR(100) NULL,
  created_at   DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  KEY ix_events_room_seq (room_id, seq),
  CONSTRAINT fk_ev_room FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =====================================================================
-- 4. 메시지
-- =====================================================================

CREATE TABLE messages (
  id             CHAR(36)     NOT NULL PRIMARY KEY,
  room_id        CHAR(36)     NOT NULL,
  room_seq       BIGINT       NOT NULL,     -- 표시 순서. created_at으로 정렬하지 않는다
  sender_type    VARCHAR(8)   NOT NULL CHECK (sender_type IN ('user','agent','system')),
  sender_id      VARCHAR(36)  NOT NULL,     -- 서버가 인증 정보로 채움
  kind           VARCHAR(16)  NOT NULL DEFAULT 'text' CHECK (kind IN ('text','system','job_card','discussion')),
  body           MEDIUMTEXT   NOT NULL,
  reply_to_id    CHAR(36)     NULL,
  job_run_id     CHAR(36)     NULL,         -- 에이전트 발언이면 어떤 run의 결과인지 (FK는 아래)
  client_msg_id  VARCHAR(64)  NULL,         -- 클라이언트 재전송 중복 방지 키 (NULL 다중 허용)
  created_at     DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  UNIQUE KEY uq_msg_room_seq (room_id, room_seq),
  UNIQUE KEY uq_msg_client (sender_type, sender_id, client_msg_id),
  CONSTRAINT fk_msg_room  FOREIGN KEY (room_id) REFERENCES rooms(id),
  CONSTRAINT fk_msg_reply FOREIGN KEY (reply_to_id) REFERENCES messages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE message_mentions (
  message_id  CHAR(36)    NOT NULL,
  agent_id    VARCHAR(32) NOT NULL,
  PRIMARY KEY (message_id, agent_id),
  CONSTRAINT fk_mm_msg   FOREIGN KEY (message_id) REFERENCES messages(id),
  CONSTRAINT fk_mm_agent FOREIGN KEY (agent_id) REFERENCES agents(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =====================================================================
-- 5. 작업 카드 / 잡 / 실행  (S-02)
-- =====================================================================

CREATE TABLE tasks (
  id             CHAR(36)     NOT NULL PRIMARY KEY,
  project_id     CHAR(36)     NOT NULL,
  room_id        CHAR(36)     NOT NULL,
  title          VARCHAR(300) NOT NULL,
  assignee_type  VARCHAR(8)   NOT NULL CHECK (assignee_type IN ('user','agent')),
  assignee_id    VARCHAR(36)  NOT NULL,
  status         VARCHAR(16)  NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','review','done','cancelled')),
  next_action    VARCHAR(500) NULL,         -- 컨셉의 "다음 할 일"
  parent_task_id CHAR(36)     NULL,
  created_by     VARCHAR(36)  NOT NULL,
  created_at     DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  updated_at     DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  CONSTRAINT fk_task_project FOREIGN KEY (project_id) REFERENCES projects(id),
  CONSTRAINT fk_task_room    FOREIGN KEY (room_id) REFERENCES rooms(id),
  CONSTRAINT fk_task_parent  FOREIGN KEY (parent_task_id) REFERENCES tasks(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE jobs (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  project_id        CHAR(36)     NOT NULL,
  room_id           CHAR(36)     NOT NULL,
  kind              VARCHAR(20)  NOT NULL CHECK (kind IN ('reply','task','discussion_turn')),
  assignee_agent_id VARCHAR(32)  NOT NULL,
  task_id           CHAR(36)     NULL,
  source_message_id CHAR(36)     NULL,
  parent_job_id     CHAR(36)     NULL,
  root_job_id       CHAR(36)     NULL,
  depth             TINYINT      NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 3),
  status            VARCHAR(20)  NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued','running','awaiting_approval','succeeded',
                                      'failed','cancel_requested','cancelled','expired','unknown')),
  instruction       MEDIUMTEXT   NOT NULL,
  -- readOnly는 재시도 판단·권한에 쓰이는 핵심 값이라 JSON이 아닌 실제 컬럼. 기본값은 안전한 쪽(1).
  -- (MariaDB JSON_VALUE는 JSON true/false를 '1'/'0'으로 돌려줘 PostgreSQL과 비교식이 달라지는 함정도 피함)
  read_only         TINYINT(1)   NOT NULL DEFAULT 1,
  constraints_json  JSON         NOT NULL DEFAULT ('{}') CHECK (JSON_VALID(constraints_json)),  -- 'constraints'는 예약어라 회피
  idempotency_key   VARCHAR(100) NOT NULL,
  not_before        DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),  -- 재시도 backoff
  expires_at        DATETIME(6)  NOT NULL,                           -- scheduled 에이전트 응답 기한
  max_attempts      TINYINT      NOT NULL DEFAULT 3,
  created_by_type   VARCHAR(8)   NOT NULL CHECK (created_by_type IN ('user','agent','system')),
  created_by_id     VARCHAR(36)  NOT NULL,
  created_at        DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  updated_at        DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  UNIQUE KEY uq_job_idem (assignee_agent_id, idempotency_key),
  KEY ix_jobs_inbox (assignee_agent_id, status, not_before),   -- 필터드 인덱스 대신 복합 인덱스
  KEY ix_jobs_expiry (status, expires_at),
  CONSTRAINT fk_job_project FOREIGN KEY (project_id) REFERENCES projects(id),
  CONSTRAINT fk_job_room    FOREIGN KEY (room_id) REFERENCES rooms(id),
  CONSTRAINT fk_job_agent   FOREIGN KEY (assignee_agent_id) REFERENCES agents(id),
  CONSTRAINT fk_job_task    FOREIGN KEY (task_id) REFERENCES tasks(id),
  CONSTRAINT fk_job_srcmsg  FOREIGN KEY (source_message_id) REFERENCES messages(id),
  CONSTRAINT fk_job_parent  FOREIGN KEY (parent_job_id) REFERENCES jobs(id),
  CONSTRAINT fk_job_root    FOREIGN KEY (root_job_id) REFERENCES jobs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE job_runs (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  job_id            CHAR(36)     NOT NULL,
  attempt           SMALLINT     NOT NULL,
  status            VARCHAR(16)  NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','succeeded','failed','lease_expired','cancelled')),
  lease_token_hash  CHAR(64)     NOT NULL,  -- SHA2(token,256) hex
  lease_expires_at  DATETIME(6)  NOT NULL,
  provider_run_id   VARCHAR(200) NULL,
  usage_json        JSON         NULL CHECK (usage_json IS NULL OR JSON_VALID(usage_json)),
  error             TEXT         NULL,
  started_at        DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  ended_at          DATETIME(6)  NULL,
  -- 한 job에 active run은 1개만: PostgreSQL partial unique index 대체.
  -- active일 때만 job_id, 아니면 NULL → UNIQUE는 NULL 중복 허용.
  -- RTRIM은 필수: CHAR 컬럼을 그대로 쓰면 sql_mode(PAD_CHAR_TO_FULL_LENGTH)에 결과가 좌우된다는 이유로
  -- MariaDB가 PERSISTENT 생성 컬럼을 거부한다(ERROR 1901, 10.11.14에서 확인).
  active_job_id     VARCHAR(36) AS (IF(status = 'active', RTRIM(job_id), NULL)) PERSISTENT,
  UNIQUE KEY uq_run_attempt (job_id, attempt),
  UNIQUE KEY uq_run_one_active (active_job_id),
  KEY ix_runs_lease (status, lease_expires_at),
  CONSTRAINT fk_run_job FOREIGN KEY (job_id) REFERENCES jobs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE messages
  ADD CONSTRAINT fk_msg_run FOREIGN KEY (job_run_id) REFERENCES job_runs(id);

-- =====================================================================
-- 6. 파일(산출물)과 버전 — 파일 먼저 쓰고 DB 행은 나중에 커밋 (S-05, S-12)
-- =====================================================================

CREATE TABLE uploads (
  id               CHAR(36)     NOT NULL PRIMARY KEY,
  project_id       CHAR(36)     NOT NULL,
  created_by_type  VARCHAR(8)   NOT NULL,
  created_by_id    VARCHAR(36)  NOT NULL,
  job_run_id       CHAR(36)     NULL,
  filename         VARCHAR(255) NOT NULL,
  declared_size    BIGINT       NOT NULL CHECK (declared_size > 0),
  declared_sha256  CHAR(64)     NULL CHECK (declared_sha256 IS NULL OR declared_sha256 REGEXP '^[0-9a-f]{64}$'),
  received_bytes   BIGINT       NOT NULL DEFAULT 0,
  temp_key         VARCHAR(200) NOT NULL,
  status           VARCHAR(16)  NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','finalized','aborted','expired')),
  expires_at       DATETIME(6)  NOT NULL,
  created_at       DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  UNIQUE KEY uq_upload_temp (temp_key),
  CONSTRAINT fk_up_project FOREIGN KEY (project_id) REFERENCES projects(id),
  CONSTRAINT fk_up_run     FOREIGN KEY (job_run_id) REFERENCES job_runs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE artifacts (
  id               CHAR(36)     NOT NULL PRIMARY KEY,
  project_id       CHAR(36)     NOT NULL,
  name             VARCHAR(255) NOT NULL,   -- 표시 이름. 저장 경로에 쓰지 않음
  current_version  INT          NOT NULL DEFAULT 0,
  created_by       VARCHAR(36)  NOT NULL,
  deleted_at       DATETIME(6)  NULL,
  created_at       DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  CONSTRAINT fk_art_project FOREIGN KEY (project_id) REFERENCES projects(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE artifact_versions (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  artifact_id       CHAR(36)     NOT NULL,
  version           INT          NOT NULL CHECK (version >= 1),
  base_version      INT          NULL,      -- 어떤 버전을 보고 수정했는지
  storage_key       VARCHAR(200) NOT NULL,  -- 서버 생성 'ab/cd/<uuid>'
  sha256            CHAR(64)     NOT NULL CHECK (sha256 REGEXP '^[0-9a-f]{64}$'),
  size_bytes        BIGINT       NOT NULL,
  mime              VARCHAR(127) NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  created_by_type   VARCHAR(8)   NOT NULL,
  created_by_id     VARCHAR(36)  NOT NULL,
  job_run_id        CHAR(36)     NULL,
  created_at        DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  UNIQUE KEY uq_av_version (artifact_id, version),
  UNIQUE KEY uq_av_storage (storage_key),
  CONSTRAINT fk_av_artifact FOREIGN KEY (artifact_id) REFERENCES artifacts(id),
  CONSTRAINT fk_av_run      FOREIGN KEY (job_run_id) REFERENCES job_runs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE message_attachments (
  message_id          CHAR(36) NOT NULL,
  artifact_version_id CHAR(36) NOT NULL,
  PRIMARY KEY (message_id, artifact_version_id),
  CONSTRAINT fk_ma_msg FOREIGN KEY (message_id) REFERENCES messages(id),
  CONSTRAINT fk_ma_av  FOREIGN KEY (artifact_version_id) REFERENCES artifact_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- job이 참조할 수 있는 파일 버전(고정). 에이전트 다운로드 권한의 근거
CREATE TABLE job_inputs (
  job_id              CHAR(36) NOT NULL,
  artifact_version_id CHAR(36) NOT NULL,
  PRIMARY KEY (job_id, artifact_version_id),
  CONSTRAINT fk_ji_job FOREIGN KEY (job_id) REFERENCES jobs(id),
  CONSTRAINT fk_ji_av  FOREIGN KEY (artifact_version_id) REFERENCES artifact_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =====================================================================
-- 7. 토론 (M4)
-- =====================================================================

CREATE TABLE discussions (
  id             CHAR(36)     NOT NULL PRIMARY KEY,
  room_id        CHAR(36)     NOT NULL,
  topic          VARCHAR(500) NOT NULL,
  policy         JSON         NOT NULL CHECK (JSON_VALID(policy)),
  status         VARCHAR(16)  NOT NULL DEFAULT 'scheduled'
                 CHECK (status IN ('scheduled','running','synthesizing','concluded','stopped')),
  current_round  SMALLINT     NOT NULL DEFAULT 0,
  conclusion_message_id CHAR(36) NULL,
  created_at     DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  CONSTRAINT fk_disc_room FOREIGN KEY (room_id) REFERENCES rooms(id),
  CONSTRAINT fk_disc_msg  FOREIGN KEY (conclusion_message_id) REFERENCES messages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE discussion_participants (
  discussion_id  CHAR(36)    NOT NULL,
  agent_id       VARCHAR(32) NOT NULL,
  speak_order    SMALLINT    NOT NULL,
  PRIMARY KEY (discussion_id, agent_id),
  UNIQUE KEY uq_dp_order (discussion_id, speak_order),
  CONSTRAINT fk_dp_disc  FOREIGN KEY (discussion_id) REFERENCES discussions(id),
  CONSTRAINT fk_dp_agent FOREIGN KEY (agent_id) REFERENCES agents(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE discussion_turns (
  discussion_id  CHAR(36)    NOT NULL,
  round          SMALLINT    NOT NULL,
  agent_id       VARCHAR(32) NOT NULL,
  job_id         CHAR(36)    NULL,
  status         VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','spoken','skipped','timed_out')),
  deadline_at    DATETIME(6) NULL,
  PRIMARY KEY (discussion_id, round, agent_id),
  CONSTRAINT fk_dt_disc  FOREIGN KEY (discussion_id) REFERENCES discussions(id),
  CONSTRAINT fk_dt_agent FOREIGN KEY (agent_id) REFERENCES agents(id),
  CONSTRAINT fk_dt_job   FOREIGN KEY (job_id) REFERENCES jobs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE decisions (
  id                CHAR(36)    NOT NULL PRIMARY KEY,
  project_id        CHAR(36)    NOT NULL,
  source_message_id CHAR(36)    NULL,
  summary           TEXT        NOT NULL,
  dissent           TEXT        NULL,       -- 소수 의견
  status            VARCHAR(16) NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','rejected','superseded')),
  created_at        DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  CONSTRAINT fk_dec_project FOREIGN KEY (project_id) REFERENCES projects(id),
  CONSTRAINT fk_dec_msg     FOREIGN KEY (source_message_id) REFERENCES messages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =====================================================================
-- 8. 승인 / 멱등성 / 감사
-- =====================================================================

CREATE TABLE approvals (
  id             CHAR(36)    NOT NULL PRIMARY KEY,
  job_id         CHAR(36)    NOT NULL,
  action_digest  CHAR(64)    NOT NULL,
  summary        TEXT        NOT NULL,
  status         VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  decided_by     CHAR(36)    NULL,
  decided_at     DATETIME(6) NULL,
  expires_at     DATETIME(6) NOT NULL,
  created_at     DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  CONSTRAINT fk_ap_job  FOREIGN KEY (job_id) REFERENCES jobs(id),
  CONSTRAINT fk_ap_user FOREIGN KEY (decided_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 같은 키+같은 요청 → 저장된 응답 / 같은 키+다른 요청 → 422
CREATE TABLE idempotency_records (
  principal_type  VARCHAR(8)   NOT NULL,
  principal_id    VARCHAR(36)  NOT NULL,
  idem_key        VARCHAR(100) NOT NULL,
  request_hash    CHAR(64)     NOT NULL,
  response_status SMALLINT     NULL,
  response_body   JSON         NULL CHECK (response_body IS NULL OR JSON_VALID(response_body)),
  created_at      DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  expires_at      DATETIME(6)  NOT NULL,
  PRIMARY KEY (principal_type, principal_id, idem_key),
  KEY ix_idem_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE audit_logs (
  id             BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,   -- 감사 로그는 커서 조회 대상이 아니므로 AUTO_INCREMENT 허용
  principal_type VARCHAR(8)   NOT NULL,
  principal_id   VARCHAR(36)  NOT NULL,
  action         VARCHAR(64)  NOT NULL,
  target_type    VARCHAR(32)  NULL,
  target_id      VARCHAR(100) NULL,
  outcome        VARCHAR(8)   NOT NULL CHECK (outcome IN ('allowed','denied','error')),
  detail         JSON         NULL CHECK (detail IS NULL OR JSON_VALID(detail)),
  created_at     DATETIME(6)  NOT NULL DEFAULT UTC_TIMESTAMP(6),
  KEY ix_audit_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
