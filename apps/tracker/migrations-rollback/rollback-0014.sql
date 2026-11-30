-- Rollback for migration 0014 (room moves). Loses the move counters: every
-- machine has a full allowance again. Run only after deleting the 0014 row
-- from schema_migrations.
--
-- Not needed for a code rollback: the pre-0014 tracker ignores the extra
-- columns, and its heartbeat writes room_id unconditionally — so a machine
-- can move as often as it likes again until the tracker is updated. The
-- limit lives in the heartbeat's code; the columns only carry its count.
ALTER TABLE account_machines
  DROP COLUMN IF EXISTS room_moves,
  DROP COLUMN IF EXISTS room_window_started_at;
