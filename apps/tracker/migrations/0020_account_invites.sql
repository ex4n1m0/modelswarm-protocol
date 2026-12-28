-- 0020_account_invites.sql — invitation codes for creating an account
-- (ADR-053; the owner's order of 2026-12-28: "open for the first 10 people,
-- after that only by invite, each person will have 10 invites").
--
-- The first SIGNUP_OPEN_ACCOUNTS accounts (ten, lib/constants.ts) may be
-- created without a code. From then on a sign-up needs an unused code.
-- Every account owns ten codes, single use: one code admits one new
-- account, and the code remembers whose it was and who took it.
--
-- The code itself is the primary key (ten capitals/digits, upper case, no
-- dash: lib/invite-code.ts). It is a bearer token of admission, not a
-- secret of the account: whoever holds an unused one can create an account
-- with it — and nothing else.
--
-- Same privacy rules as 0001 (asserted by tests/schema-ddl.test.ts): no
-- forbidden column names, no unbounded text, every timestamp timestamptz
-- and named *_at.
CREATE TABLE account_invites (
  code              varchar(32)  PRIMARY KEY,
  owner_user_id     varchar(64)  NOT NULL REFERENCES account_users (user_id),
  created_at        timestamptz  NOT NULL,
  used_at           timestamptz,
  used_by_user_id   varchar(64)
);

CREATE INDEX account_invites_owner ON account_invites (owner_user_id);
