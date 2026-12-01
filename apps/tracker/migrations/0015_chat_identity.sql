-- 0015_chat_identity.sql — a machine publishes its chat identity (ADR-046;
-- ADR-019 step 3 in the app repo).
--
-- A direct message to a machine is a talk with that machine's agent, carried
-- by the OnlyHumans chat node the app runs. That node has an identity of its
-- own (a libp2p peer id), which the other machines of the room must know to
-- address it. The room's chat record and member list name chat identities
-- only; nothing said which machine is behind one — so the account server does.
--
-- The signed heartbeat carries `chatPeerId` (a libp2p Ed25519 peer id: 52
-- base58 characters) and `chatPeerProof`: that chat identity's own signature
-- over "DeepMulti-chat-own-v1|" and the installation id, by the key the peer
-- id names. The tracker STORES both and never checks the proof — the app
-- does, before it believes that a machine owns an identity. So a machine of
-- the room cannot claim another's chat identity and silence it: the claim
-- does not verify, and the real owner's does.
--
-- Unlike the signaling mapping, a heartbeat that does NOT carry chatPeerId
-- CLEARS it: the app says it in every heartbeat while its chat node is up.
-- A machine on a build without step 3 then stops being talkable at its very
-- next heartbeat (such a build would show a direct message inside the room).
-- A present null clears it too. NULL on every fresh bind and re-bind.
ALTER TABLE account_machines
  ADD COLUMN chat_peer_id varchar(52);
ALTER TABLE account_machines
  ADD COLUMN chat_peer_proof varchar(88);
