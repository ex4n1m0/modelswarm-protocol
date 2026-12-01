-- Rollback for migration 0015 (machine chat identities). Loses every
-- machine's published chat identity. Run only after deleting the 0015 row
-- from schema_migrations.
--
-- Not needed for a code rollback: the pre-identity tracker ignores the extra
-- columns, and its strict heartbeat schema answers 400 invalid_body to a
-- heartbeat that carries chatPeerId — the app then sends that heartbeat
-- again without the field, and leaves it out for a while.
ALTER TABLE account_machines
  DROP COLUMN chat_peer_id,
  DROP COLUMN chat_peer_proof;
