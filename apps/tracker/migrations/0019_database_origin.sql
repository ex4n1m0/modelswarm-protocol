-- 0019_database_origin.sql — one row says that this database's data was
-- COPIED, and when. The account database moved on 2026-12-27: from Neon
-- (whose free plan stops a project after 100 compute-hours a month) to the
-- owner's own machine. scripts/copy-account-database.mjs made the new
-- database from the old one, and wrote a row here as its signature.
--
-- The table is the copy's own guard. The copy may only run against a
-- database that never served: it empties the tables first (so a build that
-- failed half-way can simply run again) and that is only safe where nothing
-- has been written yet. A row here means "a copy has been made, and this
-- database has been the account database since" — so the copy refuses, and
-- the deployment's ACCOUNT_COPY_LEGACY flag has to go.
--
-- No address is kept: `copied_from` names the variable the copy read, and
-- nothing in this table can become a way in.
CREATE TABLE account_database_origin (
  singleton   boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  copied_from varchar(64) NOT NULL,
  copied_at   timestamptz NOT NULL
);
