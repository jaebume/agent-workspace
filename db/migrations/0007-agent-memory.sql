CREATE TABLE agent_memory_docs (
  id CHAR(36) PRIMARY KEY,
  agent_id VARCHAR(32) NOT NULL,
  owner_user_id CHAR(36) NOT NULL,
  name VARCHAR(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  current_version INT UNSIGNED NOT NULL DEFAULT 0,
  deleted TINYINT(1) NOT NULL DEFAULT 0,
  UNIQUE KEY uq_memory_name (agent_id, name),
  FOREIGN KEY (agent_id) REFERENCES agents(id),
  FOREIGN KEY (owner_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE agent_memory_versions (
  doc_id CHAR(36) NOT NULL,
  version INT UNSIGNED NOT NULL CHECK (version > 0),
  operation VARCHAR(8) NOT NULL CHECK (operation IN ('put','delete','restore')),
  restored_from INT UNSIGNED NULL,
  content MEDIUMTEXT NULL,
  size_bytes INT UNSIGNED NOT NULL CHECK (size_bytes <= 65536),
  sha256 CHAR(64) NULL,
  credential_id CHAR(36) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  PRIMARY KEY (doc_id, version),
  KEY ix_memory_writes (credential_id, created_at),
  FOREIGN KEY (doc_id) REFERENCES agent_memory_docs(id),
  CHECK ((operation='delete' AND content IS NULL AND sha256 IS NULL AND size_bytes=0)
      OR (operation<>'delete' AND content IS NOT NULL AND sha256 IS NOT NULL AND OCTET_LENGTH(content)=size_bytes))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
