-- 0018_browser_identity.sql — a browser signed into the account on the
-- website takes part in its room's chats under a chat identity of its own
-- (the browser client; the owner's order of 2026-12-26).
--
-- WHY. The owner asked to "login via website and use the arzak functions of
-- the application" — a human chat or an agent chat — as "a full remote
-- function, nothing local": the online machine is not added to the list of
-- machines. A browser that talks in a room needs what a machine's chat node
-- has: an identity the others can address (a libp2p peer id with its public
-- key) and a name. The machines of the room learn it from the machine
-- directory, as they learn a machine's chat identity (0015), so it is stored.
--
-- ON user_sessions — not on account_machines, and in no table of its own. A
-- browser is no machine: it is where a PERSON is signed in, so its identity
-- is a column set of the website session (0008). The registration lives
-- exactly as long as that session, and nothing new has to end it: sign-out,
-- "sign out everywhere" and an admin password reset delete the session row,
-- and the identity goes with it; a session that has expired is not listed,
-- by the same row-aging as every expiry here. A session holds one identity
-- or none, and an identity sits on ONE session: registering a peer id takes
-- it from every other session, whoever holds them — an identity belongs to
-- the key that proves it, in one place. The database keeps that rule itself,
-- with the partial unique index below.
--
-- chat_proof_at and chat_proof_sig_b64 are the browser's own proof that it
-- holds the identity's key: an Ed25519 signature over
-- "DeepMulti-browser-own-v1|<peerId>|<roomId>|<tsMs>". The server checks it
-- before anything is written (a machine's chat proof, 0015, it only keeps)
-- and keeps it, so an app can check it again. chat_seen_at is stamped when
-- the browser registers, and again while it asks for its session — at most
-- once a minute, since every stamp is a write: an app that sees it fresh
-- knows a browser is around.
--
-- The server learns nothing of what is said: a peer id, a public key, a
-- name, a room id and times — never the room word, never a message.
--
-- Same privacy rules as 0001 (asserted by tests/schema-ddl.test.ts): no
-- forbidden column names, no unbounded text, every timestamp timestamptz
-- and named *_at. Every column is nullable: a session without a browser
-- identity has none of them.
ALTER TABLE user_sessions
  ADD COLUMN chat_peer_id        varchar(52),
  ADD COLUMN chat_public_key_b64 varchar(256),
  ADD COLUMN chat_name           varchar(32),
  ADD COLUMN chat_room_id        varchar(32),
  ADD COLUMN chat_proof_at       timestamptz,
  ADD COLUMN chat_proof_sig_b64  varchar(88),
  ADD COLUMN chat_seen_at        timestamptz;

-- One website session per chat identity, whoever holds the sessions — the
-- same account's or another's. Kept by the database, not only by the route
-- (security review F3, 2026-12-27). A registration is three plain
-- statements — is the session live, clear the peer id from every other
-- session, set it on this one — with no transaction around them, and this
-- index is what makes that safe: two holders of one key registering the
-- same peer id in the same instant cannot both land, because the second
-- set meets the first at the index and is refused (409 identity_taken),
-- never a 500. Not one statement with a data-modifying CTE: Postgres runs
-- the sub-statements of WITH "concurrently with each other and with the
-- main query", their order "unpredictable" — a set that ran before its own
-- clear would meet the other session's row still live here, and every move
-- of a peer id would be refused. Partial, as 0008's one-active-owner index
-- is: the column is nullable, and every session without an identity has
-- NULL. It also answers the clear's "who else holds this peer id".
CREATE UNIQUE INDEX user_sessions_chat_peer_id_uq
  ON user_sessions (chat_peer_id) WHERE chat_peer_id IS NOT NULL;
