-- 0015_chat_identity.sql — a machine publishes its chat identity (ADR-046;
-- ADR-019 step 3 in the app repo).
--
-- A direct message to a machine is a talk with that machine's agent, carried
-- by the OnlyHumans chat node the app runs. That node has an identity of its
-- own (a libp2p peer id, base58), which the other machines of the room must
-- know to address it. The signed heartbeat carries it as chatPeerId, under
-- the signaling mapping's rule (0011): present means set, a present null
-- clears, absent keeps the stored one. Only the machine itself can set it.
-- Not unique and not checked against the hub: the app refuses an identity
-- that two machines claim, and one that is not in the caller's room.
-- NULL on every fresh bind and re-bind, like the room: the node is started
-- again under a new binding and says its identity in its next heartbeat.
ALTER TABLE account_machines
  ADD COLUMN chat_peer_id varchar(64);
