-- Scope newest-first call pages to one room and authenticated caller.
ALTER TABLE jobs ADD KEY ix_jobs_outgoing_calls (room_id, created_by_type, created_by_id, id);
