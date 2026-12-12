CREATE TABLE agent_room_cursors (
  room_id       CHAR(36)    NOT NULL,
  agent_id      VARCHAR(32) NOT NULL,
  last_read_seq BIGINT      NOT NULL CHECK (last_read_seq >= 0),
  updated_at    DATETIME(6) NOT NULL DEFAULT UTC_TIMESTAMP(6),
  PRIMARY KEY (room_id, agent_id),
  CONSTRAINT fk_arc_room FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
  CONSTRAINT fk_arc_agent FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
