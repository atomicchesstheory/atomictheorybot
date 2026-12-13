-- Atomic Theory bot — D1 (SQLite) schema. Safe to run more than once.
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Discord member <-> Lichess account (same name is used on atomicchesstheory.com)
CREATE TABLE IF NOT EXISTS links (
  discord_id TEXT PRIMARY KEY,
  lichess    TEXT NOT NULL UNIQUE,   -- lowercase id
  display    TEXT NOT NULL,          -- proper-case username
  linked_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS balances (
  discord_id TEXT PRIMARY KEY,
  protons    INTEGER NOT NULL DEFAULT 0,
  electrons  INTEGER NOT NULL DEFAULT 0
);

-- every coin movement, for auditing
CREATE TABLE IF NOT EXISTS ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id TEXT NOT NULL,
  currency   TEXT NOT NULL,
  amount     INTEGER NOT NULL,
  reason     TEXT,
  ref        TEXT,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_user ON ledger (discord_id, at);

-- one row per tournament the bot has seen; the id makes double payouts impossible
CREATE TABLE IF NOT EXISTS payouts (
  id          TEXT PRIMARY KEY,      -- e.g. li-arena:JnxehJVX, site:<uuid>
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,
  finished_at INTEGER,
  status      TEXT NOT NULL,         -- pending | paid | rejected | skipped
  lines       TEXT NOT NULL,         -- JSON [{rank,name,lichess,discord_id,amount}]
  players     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  decided_by  TEXT,
  decided_at  INTEGER,
  basis       TEXT,                  -- where the prize amounts came from
  batch       TEXT                   -- 'backfill' for past tournaments imported by /backfill
);

-- prizes won by players who weren't linked yet; paid out when they get linked
CREATE TABLE IF NOT EXISTS unclaimed (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  lichess   TEXT NOT NULL,
  currency  TEXT NOT NULL,
  amount    INTEGER NOT NULL,
  reason    TEXT,
  ref       TEXT,
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS unclaimed_name ON unclaimed (lichess);

CREATE TABLE IF NOT EXISTS daily (
  discord_id TEXT PRIMARY KEY,
  last_day   TEXT NOT NULL,
  streak     INTEGER NOT NULL DEFAULT 0
);

-- Electrons earned from site games today (for the daily cap)
CREATE TABLE IF NOT EXISTS activity (
  lichess    TEXT PRIMARY KEY,
  day        TEXT,
  earned     INTEGER NOT NULL DEFAULT 0
);
