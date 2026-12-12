CREATE TABLE owner_reply_notifications (
  message_id CHAR(36) NOT NULL PRIMARY KEY,
  relay_agent_id VARCHAR(32) NOT NULL,
  owner_id CHAR(36) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  delivery_id CHAR(36) NULL,
  claimed_at DATETIME(6) NULL,
  delivered_at DATETIME(6) NULL,
  receipt VARCHAR(22) NULL,
  KEY ix_owner_notify_pending (relay_agent_id, delivery_id, created_at),
  CONSTRAINT fk_owner_notify_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_owner_notify_relay FOREIGN KEY (relay_agent_id) REFERENCES agents(id),
  CONSTRAINT fk_owner_notify_owner FOREIGN KEY (owner_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
