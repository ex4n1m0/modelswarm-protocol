-- Rollback for migration 0013 (machine rooms). Loses every machine's room
-- membership as its heartbeats reported it. Run only after deleting the
-- 0013 row from schema_migrations.
--
-- Not needed for a code rollback: the pre-rooms tracker ignores the extra
-- column, and its strict heartbeat schema answers 400 invalid_body to a
-- heartbeat that carries roomId — the app (ADR-019 step 2) then sends that
-- heartbeat again without the key and leaves the key out for a while, so
-- the machines are simply not grouped until the tracker is updated again.
ALTER TABLE account_machines DROP COLUMN room_id;
