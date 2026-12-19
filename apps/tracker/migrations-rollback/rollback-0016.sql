-- Rollback for migration 0016 (the agent proxy's daily spend cap). Loses
-- every account's stored day counts — a fresh day starts with a full
-- allowance. Run only after deleting the 0016 row from schema_migrations.
--
-- Not needed for a code rollback: the pre-proxy tracker never reads the
-- table, and the proxy route is additive.
DROP TABLE agent_allowance;