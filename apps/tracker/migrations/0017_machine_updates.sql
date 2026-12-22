-- 0017_machine_updates.sql — update orders between the machines of an
-- account (app repo ADR-026).
--
-- One row per machine: the app version its heartbeat last named, and the
-- update order waiting for it or its last one. The owner's ruling
-- (2026-12-22): any machine of the account may order an update for another,
-- and that machine updates at once, with nobody at it.
--
-- An order is data and nothing else — who ordered it, for which machine,
-- when, and the version the ordering machine had seen (shown, never used):
-- the machine that takes it installs what the site's manifest names and
-- checks by size and SHA-256, exactly as its own person's two presses do.
--
-- A separate table on purpose: the account's machines list — the query
-- every machine's window depends on — is left exactly as it was; the route
-- reads this table with a second query and joins in code. No key ties a row
-- to account_machines: the authorization (both machines active rows of ONE
-- account) is made in the statement that writes an order, against the
-- tables as they are; a row outlives its machine's binding harmlessly — the
-- directory only reads rows for machines it lists. ordered_at is null
-- until an order is made (a row exists from the first heartbeat that named
-- a version); taken_at is null until the machine reports "taken"; state,
-- note and reported_at are its last report.
CREATE TABLE account_machine_updates (
  installation_id  varchar(64) PRIMARY KEY,
  app_version      varchar(32),
  ordered_at       timestamptz,
  ordered_by       varchar(64),
  ordered_version  varchar(32),
  taken_at         timestamptz,
  state            varchar(16),
  note             varchar(200),
  reported_at      timestamptz
);
