-- 0016_agent_allowance.sql — the DeepClaw agent proxy's durable per-account
-- daily spend cap (POST /account/agent/completions).
--
-- WHY. The public app's agent calls the owner's ONE paid model API (Venice
-- AI) through the account server, so the key never reaches the client. The
-- in-memory rate limiter is per-warm-lambda and explicitly not for exact
-- quota accounting (lib/ratelimit.ts); a spend cap on a paid key must hold
-- across every concurrent serverless instance. This table is that durable
-- bound: one row per (account, UTC day), counting the completions taken.
--
-- The route takes one unit BEFORE calling the paid upstream, with a single
-- atomic upsert-increment (INSERT .. ON CONFLICT DO UPDATE SET used = used+1
-- RETURNING used). The row lock serializes concurrent takes, so exactly
-- `limit` of them return a count <= limit — no overshoot, and no
-- read-modify-write a second instance could slip between. Refused attempts
-- still increment (a refused try is still a try, as with room moves in 0014);
-- the cap is on the takes allowed through, not on the counter's ceiling.
--
-- COUNT ONLY. No message, tool spec, screenshot or completion text is ever
-- stored — the tracker stays content-blind (ADR-001; the forbidden-column
-- and no-unbounded-text rules of tests/schema-ddl.test.ts hold here too).
-- `day` is a varchar(10) UTC date key (YYYY-MM-DD), not a timestamp: it
-- buckets, it does not expire. Past-day rows are pruned at WRITE time
-- (T5, row-aging against the injected clock — no timers).
CREATE TABLE agent_allowance (
  user_id  varchar(64)  NOT NULL REFERENCES account_users (user_id),
  day      varchar(10)  NOT NULL,
  used     integer      NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);