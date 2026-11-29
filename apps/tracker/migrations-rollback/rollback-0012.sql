-- Rollback for migration 0012 (D6 pairing). Renames the column back; every
-- row keeps its value, so an account that still holds its old address signs
-- in again under the previous code. An account created AFTER 0012 holds a
-- user name where that code expects an address, and its request validation
-- refuses one — rename such rows by hand first, or their owners re-create
-- their accounts. Run only after deleting the 0012 row from
-- schema_migrations.
ALTER TABLE account_users RENAME CONSTRAINT account_users_user_name_key TO account_users_email_key;
ALTER TABLE account_users RENAME COLUMN user_name TO email;
