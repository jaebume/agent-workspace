-- Additive only. Older messages have no request fingerprint. No stored draft text.
ALTER TABLE messages ADD COLUMN client_request_hash CHAR(64) CHARACTER SET ascii NULL;
CREATE TABLE room_answer_checks (
  job_id CHAR(36) NOT NULL PRIMARY KEY,
  message_id CHAR(36) NOT NULL,
  answer_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  checked_by CHAR(36) NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN ('needs','verified')),
  checked_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  FOREIGN KEY (job_id) REFERENCES jobs(id),
  FOREIGN KEY (message_id) REFERENCES messages(id),
  FOREIGN KEY (checked_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
