-- 0012_account_user_name.sql — an account is identified by a USER NAME.
--
-- The owner asked for "user name and password" accounts on 2026-11-29
-- ("let's make it simple without email first"), so the account_users column
-- that held the email address becomes the user name. A rename is all it
-- takes: user_name keeps the old column's type (varchar(254)), NOT NULL and
-- UNIQUE constraint, so a name still identifies one account. The unique
-- constraint is renamed with it (Postgres does not do that on a column
-- rename), so nothing in the schema still speaks of an email.
--
-- Existing rows keep their value — an address stays exactly as it was
-- stored, lower-cased. The user-name rule (3-32 characters out of letters,
-- digits, '.', '_', '-'; a letter or a digit first and last; stored
-- lower-cased, so "Alice" and "alice" are one account) is enforced where
-- every request body is validated, not by a CHECK here. So a row that
-- still holds an address does not match the rule: that account cannot
-- sign in, on the website or from a device, until an operator renames it
-- by hand (UPDATE account_users SET user_name = ... WHERE user_id = ...).
-- That is a decision per row — two addresses can share a local part —
-- which is why nothing is rewritten here.
--
-- Same privacy rules as 0001 (asserted by tests/schema-ddl.test.ts): no
-- forbidden column names, no unbounded text, every timestamp timestamptz
-- and named *_at. This migration defines no column.

ALTER TABLE account_users RENAME COLUMN email TO user_name;
ALTER TABLE account_users RENAME CONSTRAINT account_users_email_key TO account_users_user_name_key;
