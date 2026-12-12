-- schema.sql 적용 후 실행하는 핵심 SQL 패턴 검증 (MariaDB 10.6+)
-- 실행: mariadb aw < schema.sql && mariadb aw < schema_smoke.sql
-- 여기 나오는 SQL은 구현 시 그대로 옮겨 쓸 "기준 쿼리"다. 애플리케이션에서는 ? 바인딩으로 바꾼다.
-- ID는 애플리케이션이 UUIDv7로 생성한다. 아래는 테스트용 고정값.

-- 연결 설정 (애플리케이션 커넥션 풀의 초기화 쿼리로 매번 실행)
SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+00:00';
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;

SET @u    = '00000000-0000-7000-8000-000000000001';
SET @p    = '00000000-0000-7000-8000-0000000000a1';
SET @room = '00000000-0000-7000-8000-0000000000b1';
SET @msg  = '00000000-0000-7000-8000-0000000000c1';
SET @job  = '00000000-0000-7000-8000-0000000000d0';
SET @run  = '00000000-0000-7000-8000-0000000000d1';

-- ---------- 시드 ----------
INSERT INTO users (id, display_name, role) VALUES (@u, 'Workspace Owner', 'owner');
INSERT INTO user_identities (provider, subject, user_id) VALUES ('local', 'example-owner', @u);
INSERT INTO agents (id, display_name, owner_user_id, adapter_type, delivery_mode) VALUES
  ('research-agent',   'Research', @u, 'openclaw',    'realtime'),
  ('review-agent', 'Review', @u, 'http_bridge', 'scheduled');
INSERT INTO projects (id, owner_user_id, slug, name) VALUES (@p, @u, 'demo-workspace', 'Demo Workspace');
INSERT INTO rooms (id, project_id, kind, title) VALUES (@room, @p, 'project', 'General');
INSERT INTO room_members (room_id, principal_type, principal_id) VALUES
  (@room, 'user', @u), (@room, 'agent', 'research-agent'), (@room, 'agent', 'review-agent');

-- ---------- 패턴 1: 사용자 메시지 + @멘션 → job + 이벤트 (단일 트랜잭션) ----------
-- 잠금 순서 규칙: rooms 행 → (기타 쓰기) → stream_counter 행(항상 마지막). 교착 방지.
-- LAST_INSERT_ID(expr)는 연결 단위 값이며 AUTO_INCREMENT 테이블(audit_logs)에 INSERT하면 덮어써진다.
-- → UPDATE 직후 바로 SELECT LAST_INSERT_ID() 로 읽어 변수에 담을 것.
START TRANSACTION;
UPDATE rooms SET last_seq = LAST_INSERT_ID(last_seq + 1) WHERE id = @room;
SET @room_seq = LAST_INSERT_ID();
INSERT INTO messages (id, room_id, room_seq, sender_type, sender_id, body, client_msg_id)
VALUES (@msg, @room, @room_seq, 'user', @u, '@Research 이 파일 검토해줘', 'web-7f3a');
INSERT INTO message_mentions VALUES (@msg, 'research-agent');
INSERT INTO jobs (id, project_id, room_id, kind, assignee_agent_id, source_message_id, instruction,
                  idempotency_key, expires_at, created_by_type, created_by_id)
VALUES (@job, @p, @room, 'reply', 'research-agent', @msg, '@Research 이 파일 검토해줘',
        CONCAT('mention:', @msg, ':research-agent'), UTC_TIMESTAMP(6) + INTERVAL 24 HOUR, 'user', @u);
UPDATE stream_counter SET last_seq = LAST_INSERT_ID(last_seq + 2) WHERE id = 1;   -- 이벤트 2건 한 번에
SET @s = LAST_INSERT_ID();
INSERT INTO events (seq, room_id, type, subject_id) VALUES
  (@s - 1, @room, 'message.created', @msg),
  (@s,     @room, 'job.created',     @job);
COMMIT;

DELIMITER //

-- 같은 client_msg_id 재전송 → UNIQUE 위반(1062). 서버는 기존 메시지를 200으로 반환
BEGIN NOT ATOMIC
  DECLARE dup INT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR 1062 SET dup = 1;
  INSERT INTO messages (id, room_id, room_seq, sender_type, sender_id, body, client_msg_id)
  VALUES ('00000000-0000-7000-8000-0000000000c9', @room, 99, 'user', @u, 'dup', 'web-7f3a');
  IF dup = 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: duplicate client_msg_id accepted'; END IF;
  SELECT 'OK 1: duplicate client_msg_id rejected' AS result;
END //

-- 같은 멘션에서 job 중복 생성 방지: ON DUPLICATE KEY UPDATE no-op
-- (INSERT IGNORE는 FK/CHECK 오류까지 경고로 삼키므로 쓰지 않는다)
BEGIN NOT ATOMIC
  INSERT INTO jobs (id, project_id, room_id, kind, assignee_agent_id, source_message_id, instruction,
                    idempotency_key, expires_at, created_by_type, created_by_id)
  VALUES ('00000000-0000-7000-8000-0000000000d9', @p, @room, 'reply', 'research-agent', @msg, 'dup',
          CONCAT('mention:', @msg, ':research-agent'), UTC_TIMESTAMP(6) + INTERVAL 24 HOUR, 'user', @u)
  ON DUPLICATE KEY UPDATE id = id;
  IF (SELECT COUNT(*) FROM jobs WHERE assignee_agent_id = 'research-agent') <> 1 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: job duplicated'; END IF;
  SELECT 'OK 2: mention job not duplicated' AS result;
END //

DELIMITER ;

-- ---------- 패턴 2: inbox 조회 (Bridge long-poll이 반복 실행) ----------
SELECT id, kind, instruction FROM jobs
WHERE assignee_agent_id = 'research-agent' AND status = 'queued'
  AND not_before <= UTC_TIMESTAMP(6) AND expires_at > UTC_TIMESTAMP(6)
ORDER BY created_at LIMIT 10;

-- ---------- 패턴 3: claim ----------
-- UPDATE는 InnoDB에서 "현재 커밋된 최신 행"을 잠그고 WHERE를 평가한다(locking read).
-- 동시 claim 시 두 번째 UPDATE는 첫 번째 커밋까지 대기 → status가 이미 running → 0행 → API 409.
-- 애플리케이션은 affectedRows(=ROW_COUNT)가 1일 때만 run INSERT 후 COMMIT, 0이면 ROLLBACK.
START TRANSACTION;
UPDATE jobs SET status = 'running', updated_at = UTC_TIMESTAMP(6)
WHERE id = @job AND status = 'queued' AND expires_at > UTC_TIMESTAMP(6);
SELECT ROW_COUNT() INTO @claimed;
INSERT INTO job_runs (id, job_id, attempt, lease_token_hash, lease_expires_at)
SELECT @run, @job, COALESCE(MAX(attempt), 0) + 1, SHA2('lease-token-1', 256), UTC_TIMESTAMP(6) + INTERVAL 120 SECOND
FROM job_runs WHERE job_id = @job AND @claimed = 1;
COMMIT;

DELIMITER //

BEGIN NOT ATOMIC
  DECLARE dup INT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR 1062 SET dup = 1;
  IF @claimed <> 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: claim'; END IF;
  -- 같은 job에 active run 두 번째 생성 시도 → 생성 컬럼 UNIQUE가 차단
  INSERT INTO job_runs (id, job_id, attempt, lease_token_hash, lease_expires_at)
  VALUES ('00000000-0000-7000-8000-0000000000d2', @job, 2, SHA2('other', 256), UTC_TIMESTAMP(6) + INTERVAL 120 SECOND);
  IF dup = 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: second active run accepted'; END IF;
  SELECT 'OK 3: only one active run per job' AS result;
END //

-- ---------- 패턴 4: heartbeat / 결과 보고 (lease fencing) ----------
BEGIN NOT ATOMIC
  UPDATE job_runs SET lease_expires_at = UTC_TIMESTAMP(6) + INTERVAL 120 SECOND
  WHERE id = @run AND status = 'active'
    AND lease_token_hash = SHA2('WRONG', 256) AND lease_expires_at > UTC_TIMESTAMP(6);
  IF ROW_COUNT() <> 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: wrong lease token accepted'; END IF;
  SELECT 'OK 4: stale/wrong lease token fenced' AS result;
END //

DELIMITER ;

-- 정상 완료: run → job → 답변 메시지 → 이벤트를 한 트랜잭션에서. 첫 UPDATE가 0행이면 ROLLBACK + 409.
START TRANSACTION;
UPDATE job_runs SET status = 'succeeded', ended_at = UTC_TIMESTAMP(6), usage_json = '{"known":false}'
WHERE id = @run AND status = 'active'
  AND lease_token_hash = SHA2('lease-token-1', 256) AND lease_expires_at > UTC_TIMESTAMP(6);
SELECT ROW_COUNT() INTO @fenced_ok;
UPDATE jobs SET status = 'succeeded', updated_at = UTC_TIMESTAMP(6) WHERE id = @job AND @fenced_ok = 1;
UPDATE rooms SET last_seq = LAST_INSERT_ID(last_seq + 1) WHERE id = @room;
SET @room_seq = LAST_INSERT_ID();
INSERT INTO messages (id, room_id, room_seq, sender_type, sender_id, body, job_run_id, reply_to_id, client_msg_id)
VALUES ('00000000-0000-7000-8000-0000000000c2', @room, @room_seq, 'agent', 'research-agent', '검토 결과입니다.', @run, @msg,
        CONCAT('run:', @run, ':final'));
UPDATE stream_counter SET last_seq = LAST_INSERT_ID(last_seq + 1) WHERE id = 1;
SET @s = LAST_INSERT_ID();
INSERT INTO events (seq, room_id, type, subject_id) VALUES (@s, @room, 'message.created', '00000000-0000-7000-8000-0000000000c2');
COMMIT;

DELIMITER //
BEGIN NOT ATOMIC
  IF @fenced_ok <> 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: completion fenced'; END IF;
  IF (SELECT status FROM jobs WHERE id = @job) <> 'succeeded' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: job not succeeded'; END IF;
  IF (SELECT COUNT(*) FROM messages WHERE sender_id = 'research-agent') <> 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: reply missing'; END IF;
  IF (SELECT MAX(room_seq) FROM messages) <> 2 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: room_seq'; END IF;
  IF (SELECT last_seq FROM stream_counter) <> 3 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: stream seq'; END IF;
  -- 완료된 run은 active가 아니므로 생성 컬럼이 NULL → 다음 attempt를 만들 수 있어야 함
  IF (SELECT active_job_id FROM job_runs WHERE id = @run) IS NOT NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: active_job_id'; END IF;
  SELECT 'OK 5: completion committed atomically (run, job, reply message, event)' AS result;
END //
DELIMITER ;

-- ---------- 패턴 5: lease 만료 회수 (worker 주기 실행) ----------
-- readOnly 작업이고 attempt 여유가 있으면 queued(+backoff), 아니면 'unknown'(사람 확인)
INSERT INTO jobs (id, project_id, room_id, kind, assignee_agent_id, instruction, idempotency_key, expires_at,
                  created_by_type, created_by_id, status, read_only) VALUES
  ('00000000-0000-7000-8000-0000000000e1', @p, @room, 'task', 'review-agent', '파일 수정', 't1',
   UTC_TIMESTAMP(6) + INTERVAL 1 DAY, 'user', @u, 'running', 0),
  ('00000000-0000-7000-8000-0000000000e2', @p, @room, 'task', 'review-agent', '읽기 검토', 't2',
   UTC_TIMESTAMP(6) + INTERVAL 1 DAY, 'user', @u, 'running', 1);
INSERT INTO job_runs (id, job_id, attempt, lease_token_hash, lease_expires_at) VALUES
  ('00000000-0000-7000-8000-0000000000e8', '00000000-0000-7000-8000-0000000000e1', 1, SHA2('x', 256), UTC_TIMESTAMP(6) - INTERVAL 1 SECOND),
  ('00000000-0000-7000-8000-0000000000e9', '00000000-0000-7000-8000-0000000000e2', 1, SHA2('y', 256), UTC_TIMESTAMP(6) - INTERVAL 1 SECOND);

START TRANSACTION;
UPDATE jobs j
JOIN job_runs r ON r.job_id = j.id AND r.status = 'active' AND r.lease_expires_at < UTC_TIMESTAMP(6)
SET j.status = CASE WHEN j.read_only = 1 AND r.attempt < j.max_attempts
                    THEN 'queued' ELSE 'unknown' END,
    j.not_before = UTC_TIMESTAMP(6) + INTERVAL (30 * POW(2, r.attempt)) SECOND,
    j.updated_at = UTC_TIMESTAMP(6),
    r.status = 'lease_expired',
    r.ended_at = UTC_TIMESTAMP(6);
COMMIT;

DELIMITER //
BEGIN NOT ATOMIC
  IF (SELECT status FROM jobs WHERE id = '00000000-0000-7000-8000-0000000000e1') <> 'unknown' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: non-readonly expired job must become unknown'; END IF;
  IF (SELECT status FROM jobs WHERE id = '00000000-0000-7000-8000-0000000000e2') <> 'queued' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: readonly expired job must be requeued'; END IF;
  IF (SELECT COUNT(*) FROM job_runs WHERE status = 'lease_expired') <> 2 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: runs not expired'; END IF;
  SELECT 'OK 6: expired runs reclaimed (readOnly requeued, others unknown)' AS result;
END //

-- ---------- 패턴 6: 파일 새 버전 (낙관적 동시성) ----------
-- MSSQL rowversion / Oracle ORA_ROWSCN 비교와 같은 개념. base_version이 현재와 다르면 409.
BEGIN NOT ATOMIC
  INSERT INTO artifacts (id, project_id, name, current_version, created_by)
  VALUES ('00000000-0000-7000-8000-0000000000f1', @p, 'code_review.md', 1, 'review-agent');
  INSERT INTO artifact_versions (id, artifact_id, version, storage_key, sha256, size_bytes, mime, original_filename, created_by_type, created_by_id)
  VALUES ('00000000-0000-7000-8000-0000000000f2', '00000000-0000-7000-8000-0000000000f1', 1, 'aa/bb/v1', REPEAT('a', 64), 10,
          'text/markdown', 'code_review.md', 'agent', 'review-agent');

  -- 두 주체가 모두 v1을 보고 수정본을 올림. 첫 번째만 성공해야 함
  UPDATE artifacts SET current_version = current_version + 1
  WHERE id = '00000000-0000-7000-8000-0000000000f1' AND current_version = 1;
  IF ROW_COUNT() <> 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: first writer'; END IF;
  INSERT INTO artifact_versions (id, artifact_id, version, base_version, storage_key, sha256, size_bytes, mime, original_filename, created_by_type, created_by_id)
  VALUES ('00000000-0000-7000-8000-0000000000f3', '00000000-0000-7000-8000-0000000000f1', 2, 1, 'aa/bb/v2', REPEAT('b', 64), 11,
          'text/markdown', 'code_review.md', 'agent', 'research-agent');

  UPDATE artifacts SET current_version = current_version + 1
  WHERE id = '00000000-0000-7000-8000-0000000000f1' AND current_version = 1;
  IF ROW_COUNT() <> 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: lost update allowed'; END IF;
  SELECT 'OK 7: concurrent revision on same base rejected (409)' AS result;
END //

-- ---------- 패턴 7: CHECK / 한글 저장 ----------
BEGIN NOT ATOMIC
  DECLARE bad INT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR 4025 SET bad = 1;   -- ER_CONSTRAINT_FAILED
  INSERT INTO agents (id, display_name, owner_user_id, adapter_type, delivery_mode)
  VALUES ('Bad Id!', 'x', @u, 'openclaw', 'realtime');
  IF bad = 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: CHECK not enforced'; END IF;
  IF (SELECT display_name FROM agents WHERE id = 'research-agent') <> 'Research' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FAIL: utf8mb4'; END IF;
  SELECT 'OK 8: CHECK constraints enforced, Korean text round-trips' AS result;
END //
DELIMITER ;

-- ---------- 패턴 8: SSE 재연결 조회 ----------
SELECT seq, type, subject_id FROM events WHERE seq > 0 ORDER BY seq LIMIT 500;

SELECT 'schema_smoke: ALL OK' AS result;
