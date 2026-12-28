-- Rollback for migration 0020 (invitation codes for creating an account,
-- ADR-053). Loses every code, used or not: codes already given to people
-- stop working, and the sign-up route of a build that knows them answers
-- with an error on the missing table. Run only after deleting the 0020 row
-- from schema_migrations.
--
-- Not needed for a code rollback: the pre-0020 tracker never names the
-- table, so it keeps working with it in place.
DROP TABLE IF EXISTS account_invites;
