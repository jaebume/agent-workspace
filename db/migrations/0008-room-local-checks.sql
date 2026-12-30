-- Each reader process issues a new one-use pairing. Revoked IDs remain tombstoned.
CREATE TABLE room_local_links (
  id CHAR(36) PRIMARY KEY,
  room_id CHAR(36) NOT NULL,
  owner_id CHAR(36) NOT NULL,
  device_id CHAR(36) NOT NULL,
  folder_id CHAR(36) NOT NULL,
  label VARCHAR(40) NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  active_slot TINYINT NULL DEFAULT 1 CHECK (active_slot IS NULL OR active_slot=1),
  created_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  seen_at DATETIME(6) NULL,
  revoked_at DATETIME(6) NULL,
  UNIQUE KEY uq_room_local_link (room_id,active_slot),
  FOREIGN KEY (room_id) REFERENCES rooms(id),
  FOREIGN KEY (owner_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- No prompt, raw path, file names, raw tokens or file content in this protocol.
CREATE TABLE room_local_checks (
  task_id CHAR(36) PRIMARY KEY,
  link_id CHAR(36) NOT NULL,
  source_message_id CHAR(36) NULL,
  state VARCHAR(12) NOT NULL CHECK (state IN ('queued','running','cancelled','succeeded','blocked')),
  result JSON NULL,
  checked_at DATETIME(6) NULL,
  expires_at DATETIME(6) NOT NULL,
  KEY ix_reader_state (link_id,state),
  KEY ix_reader_expiry (state,expires_at),
  FOREIGN KEY (task_id) REFERENCES tasks(id),
  FOREIGN KEY (link_id) REFERENCES room_local_links(id),
  FOREIGN KEY (source_message_id) REFERENCES messages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
