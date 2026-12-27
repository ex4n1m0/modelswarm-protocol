-- Rollback for migration 0018 (a browser's chat identity on the website
-- session). Loses every signed-in browser's identity: each browser registers
-- again at its next ask, under the tracker that keeps them. Run only after
-- deleting the 0018 row from schema_migrations.
--
-- Not needed for a code rollback: the pre-browser tracker ignores the extra
-- columns — its statements into user_sessions name their columns, and the
-- new ones are nullable — and so the index: it never writes the column the
-- index is on, so on its rows the index stays empty.
--
-- The index goes first, by name: dropping chat_peer_id would take it away
-- unnamed, and a rollback names everything it undoes.
DROP INDEX IF EXISTS user_sessions_chat_peer_id_uq;
ALTER TABLE user_sessions
  DROP COLUMN chat_peer_id,
  DROP COLUMN chat_public_key_b64,
  DROP COLUMN chat_name,
  DROP COLUMN chat_room_id,
  DROP COLUMN chat_proof_at,
  DROP COLUMN chat_proof_sig_b64,
  DROP COLUMN chat_seen_at;
