-- 0013_machine_room.sql — machines are grouped by room (ADR-046; ADR-019
-- step 2 in the app repo).
--
-- After signing into an account a machine joins a ROOM by a room word:
-- machines that share the word see and trust each other, machines of the
-- same account in different rooms do not. The word stays with the app. It
-- derives room_id from the word off-line (Argon2id + hash; 32 lowercase hex
-- chars) and reports ONLY that id, in the signed heartbeat; room_id is that
-- derived id, stored so the machine directory can be answered scoped to the
-- caller's room.
--
-- Nullable: NULL = the machine is in no room (it never heartbeated one, or
-- its last heartbeat carried roomId: null — it left). The heartbeat is the
-- only writer, under the signaling mapping's rule (0011): present means set,
-- present null clears, absent keeps the stored one. Deliberately NOT unique
-- and NOT tied to one account: every machine of a room shares the value, and
-- the schema does not say which account a room id belongs to — the directory
-- always narrows to the caller's ACCOUNT first and matches the room only
-- inside it. The partial index serves that lookup and stays empty while no
-- machine has reported a room.
ALTER TABLE account_machines
  ADD COLUMN room_id varchar(64);

CREATE INDEX account_machines_room_idx
  ON account_machines (room_id) WHERE room_id IS NOT NULL;
