CREATE TABLE user_mfa (
  user_id CHAR(36) PRIMARY KEY,
  secret_ciphertext VARCHAR(512) NOT NULL,
  last_step BIGINT NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE recovery_codes (
  user_id CHAR(36) NOT NULL,
  code_hash CHAR(64) NOT NULL,
  used_at DATETIME(6),
  PRIMARY KEY (user_id, code_hash),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE user_sessions (
  token_hash CHAR(64) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  touched_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  KEY ix_sessions_expiry (expires_at),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE login_attempts (
  bucket CHAR(64) PRIMARY KEY,
  window_start DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  failures INT NOT NULL DEFAULT 0,
  next_attempt DATETIME(6),
  KEY ix_login_window (window_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE claim_gate (id TINYINT PRIMARY KEY CHECK (id=1)) ENGINE=InnoDB;
INSERT INTO claim_gate VALUES (1);

-- Existing version/attachment/run constraints remain intact.
ALTER TABLE uploads ADD room_id CHAR(36), ADD declared_mime VARCHAR(127),
  ADD received_sha256 CHAR(64), ADD updated_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  ADD CONSTRAINT fk_up_room FOREIGN KEY (room_id) REFERENCES rooms(id);
ALTER TABLE artifacts ADD room_id CHAR(36),
  ADD CONSTRAINT fk_art_room FOREIGN KEY (room_id) REFERENCES rooms(id);
ALTER TABLE job_runs ADD completion_hash CHAR(64), ADD completion_body JSON,
  ADD progress VARCHAR(200), ADD finished_detail VARCHAR(100);
ALTER TABLE events ADD KEY ix_events_retention (created_at, seq);

CREATE TABLE push_subscriptions (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  endpoint VARCHAR(2048) NOT NULL,
  endpoint_hash CHAR(64) NOT NULL UNIQUE,
  p256dh VARCHAR(200) NOT NULL,
  auth VARCHAR(100) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  last_success_at DATETIME(6),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE notifications (
  id CHAR(36) PRIMARY KEY,
  room_id CHAR(36) NOT NULL,
  subject_id CHAR(36) NOT NULL,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('reply','expired','unknown')),
  channel VARCHAR(16) NOT NULL CHECK (channel IN ('push','discord')),
  destination_id CHAR(36) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','abandoned')),
  next_attempt DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  UNIQUE KEY uq_notification (subject_id, kind, channel, destination_id),
  KEY ix_notification_queue (status, next_attempt),
  FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
