-- Existing project-level decisions do not enforce room membership. Keep room questions separate.
CREATE TABLE room_questions (
 id CHAR(36) PRIMARY KEY, room_id CHAR(36) NOT NULL, source_id CHAR(36) NOT NULL,
 question VARCHAR(500) NOT NULL, choices JSON NOT NULL, due_at DATETIME NULL,
 author_type VARCHAR(8) NOT NULL, author_id VARCHAR(36) NOT NULL,
 revision INT NOT NULL DEFAULT 0, state VARCHAR(12) NOT NULL DEFAULT 'pending',
 created_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
 updated_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
 UNIQUE KEY uq_question_source(source_id), KEY ix_questions(room_id,state,id),
 FOREIGN KEY (room_id) REFERENCES rooms(id), FOREIGN KEY (source_id) REFERENCES messages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE room_answers (
 question_id CHAR(36) NOT NULL, revision INT NOT NULL, state VARCHAR(12) NOT NULL,
 answer VARCHAR(600) NOT NULL, reason VARCHAR(1000) NOT NULL, owner_id CHAR(36) NOT NULL,
 decided_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
 PRIMARY KEY(question_id,revision), FOREIGN KEY (question_id) REFERENCES room_questions(id),
 FOREIGN KEY (owner_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
ALTER TABLE job_runs ADD COLUMN last_heartbeat_at DATETIME(6) NULL;
ALTER TABLE agents ADD COLUMN reported_features JSON NULL, ADD COLUMN reported_at DATETIME(6) NULL;
