ALTER TABLE messages
  ADD COLUMN edited_at DATETIME(6) NULL,
  ADD COLUMN deleted_at DATETIME(6) NULL,
  ADD KEY ix_msg_author_window (room_id, sender_type, sender_id, created_at);

CREATE TABLE message_reactions (
  message_id     CHAR(36)     NOT NULL,
  principal_type VARCHAR(8)   NOT NULL CHECK (principal_type IN ('user','agent')),
  principal_id   VARCHAR(36)  NOT NULL,
  emoji          VARCHAR(8)   CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (message_id, principal_type, principal_id, emoji),
  CONSTRAINT fk_reaction_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
