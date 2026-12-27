-- Rollback for migration 0019 (the row that says a copy made this database).
-- Loses only that signature — and with it one of the copy's two guards. A
-- tracker from before 0019 never reads the table, so a CODE rollback needs
-- none of this. Run only after deleting the 0019 row from schema_migrations,
-- and never on the database that is the account database: as long as it is,
-- the row is what keeps the one-time copy (scripts/copy-account-database.mjs)
-- away from it — the other being that the copy takes only a database whose
-- tables are empty.
DROP TABLE IF EXISTS account_database_origin;
