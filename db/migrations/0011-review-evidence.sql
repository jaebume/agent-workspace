-- All fields are optional for existing clients. Comparisons are bound to both text revisions.
ALTER TABLE room_answers ADD COLUMN revisit_condition VARCHAR(500) NULL;
CREATE TABLE room_comparisons (
  job_id CHAR(36) PRIMARY KEY,
  answer_id CHAR(36) NOT NULL,
  answer_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  source_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  position_code VARCHAR(12) NOT NULL,
  originals JSON NOT NULL,
  revision INT NOT NULL,
  checked_by CHAR(36) NOT NULL,
  checked_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  FOREIGN KEY (job_id) REFERENCES jobs(id),
  FOREIGN KEY (answer_id) REFERENCES messages(id),
  FOREIGN KEY (checked_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
