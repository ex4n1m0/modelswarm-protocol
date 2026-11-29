-- Rollback for migration 0013 (machine rooms). Loses every machine's room
-- membership as its heartbeats reported it; the partial index goes with the
-- column. Run only after deleting the 0013 row from schema_migrations.
--
-- Not needed for a code rollback: the pre-rooms tracker ignores the extra
-- column, and its strict heartbeat schema answers 400 invalid_body to a
-- heartbeat that carries roomId — the app (ADR-019 step 2) then leaves the
-- key out for the rest of its run, so the machines are simply not grouped
-- until it is updated again.
ALTER TABLE account_machines DROP COLUMN room_id;
