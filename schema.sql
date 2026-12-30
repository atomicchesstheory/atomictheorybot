-- Atomic Theory bot — D1 (SQLite) schema. Safe to run more than once.
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Discord member <-> Lichess account (same name is used on atomicchesstheory.com)
CREATE TABLE IF NOT EXISTS links (
  discord_id TEXT PRIMARY KEY,
  lichess    TEXT NOT NULL UNIQUE,   -- lowercase id
  display    TEXT NOT NULL,          -- proper-case username
  linked_at  INTEGER NOT NULL,
  discord_name TEXT                  -- name shown in /links (no @mentions)
);

-- coins per Lichess account (lowercase name); "d:<discordId>" = a Discord member who
-- isn't linked yet (merged into their Lichess account on /link)
CREATE TABLE IF NOT EXISTS balances (
  acct       TEXT PRIMARY KEY,
  display    TEXT,
  protons    INTEGER NOT NULL DEFAULT 0,
  electrons  INTEGER NOT NULL DEFAULT 0,
  chips      INTEGER NOT NULL DEFAULT 0   -- play money for games: 1 Electron = 3 chips
);

-- every coin movement, for auditing
CREATE TABLE IF NOT EXISTS ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  acct       TEXT NOT NULL,
  currency   TEXT NOT NULL,
  amount     INTEGER NOT NULL,
  reason     TEXT,
  ref        TEXT,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_acct ON ledger (acct, at);

-- one row per tournament the bot has seen; the id makes double payouts impossible
CREATE TABLE IF NOT EXISTS payouts (
  id          TEXT PRIMARY KEY,      -- e.g. li-arena:JnxehJVX, site:<uuid>
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,
  finished_at INTEGER,
  status      TEXT NOT NULL,         -- pending | paid | rejected | skipped
  lines       TEXT NOT NULL,         -- JSON [{rank,name,lichess,amount}]
  players     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  decided_by  TEXT,
  decided_at  INTEGER,
  basis       TEXT,                  -- where the prize amounts came from
  batch       TEXT,                  -- 'backfill' for past tournaments imported by /backfill
  cap_year    INTEGER                -- year this payout counts toward for the yearly Proton cap (default: year it ended)
);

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

-- chat Electrons: messages counted toward the next Electron, and today's chat total
CREATE TABLE IF NOT EXISTS chat (
  discord_id TEXT PRIMARY KEY,
  pending    INTEGER NOT NULL DEFAULT 0,
  day        TEXT,
  earned     INTEGER NOT NULL DEFAULT 0
);

-- alt accounts: anything earned by `alt` (lowercase Lichess name) is credited to `main`
CREATE TABLE IF NOT EXISTS aliases (
  alt          TEXT PRIMARY KEY,
  main         TEXT NOT NULL,
  main_display TEXT NOT NULL
);

-- title roles the bot has given (so it only ever removes roles it gave); role_name '*' = not in that server
CREATE TABLE IF NOT EXISTS titles (
  guild      TEXT NOT NULL,
  discord_id TEXT NOT NULL,
  role_name  TEXT NOT NULL,
  absent_at  INTEGER,
  PRIMARY KEY (guild, discord_id, role_name)
);

-- starting balances from the old currency bot (TC -> Protons, SC -> Electrons), per Discord
-- member; applied once on /link as "at least this much"
CREATE TABLE IF NOT EXISTS floors (
  discord_id TEXT PRIMARY KEY,
  name       TEXT,
  protons    INTEGER NOT NULL DEFAULT 0,
  electrons  INTEGER NOT NULL DEFAULT 0,
  applied_at INTEGER
);

-- blackjack hands (vs the bot); step guards against acting twice on the same state
CREATE TABLE IF NOT EXISTS blackjack (
  id         TEXT PRIMARY KEY,
  discord_id TEXT NOT NULL,
  acct       TEXT NOT NULL,
  stake      INTEGER NOT NULL,       -- already taken from the player's chips
  deck       TEXT NOT NULL,          -- JSON, undealt cards
  player     TEXT NOT NULL,
  dealer     TEXT NOT NULL,          -- second card stays hidden until the hand is done
  status     TEXT NOT NULL,          -- active | done
  result     TEXT,
  payout     INTEGER NOT NULL DEFAULT 0,
  step       INTEGER NOT NULL DEFAULT 0,
  at         INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS blackjack_active ON blackjack (discord_id) WHERE status = 'active';

-- website games against the house (Chain Reaction, Minefield); step guards against acting twice
CREATE TABLE IF NOT EXISTS rounds (
  id TEXT PRIMARY KEY, acct TEXT NOT NULL, game TEXT NOT NULL, bet INTEGER NOT NULL,
  state TEXT NOT NULL, status TEXT NOT NULL, payout INTEGER NOT NULL DEFAULT 0, step INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS rounds_recent ON rounds (game, done_at);
CREATE UNIQUE INDEX IF NOT EXISTS rounds_active ON rounds (acct, game) WHERE status = 'active';

-- chips moved on and off poker tables; the id makes every move happen exactly once
CREATE TABLE IF NOT EXISTS chip_moves (id TEXT PRIMARY KEY, acct TEXT NOT NULL, amount INTEGER NOT NULL, at INTEGER NOT NULL);

-- roulette in Discord: one open spin per channel
CREATE TABLE IF NOT EXISTS roulette_spins (
  id TEXT PRIMARY KEY, channel TEXT NOT NULL, token TEXT NOT NULL, status TEXT NOT NULL, result TEXT, closes_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS roulette_open ON roulette_spins (channel) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS roulette_bets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, spin_id TEXT NOT NULL, discord_id TEXT NOT NULL, acct TEXT NOT NULL, name TEXT,
  pick TEXT NOT NULL, amount INTEGER NOT NULL, payout INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS roulette_bets_spin ON roulette_bets (spin_id);

-- daily lottery (day = US Central date); one draw per day, so it can't pay twice
CREATE TABLE IF NOT EXISTS lottery_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, acct TEXT NOT NULL, name TEXT, discord_id TEXT, tickets INTEGER NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lottery_tickets_day ON lottery_tickets (day);
CREATE TABLE IF NOT EXISTS lottery_draws (
  day TEXT PRIMARY KEY, acct TEXT NOT NULL, name TEXT, discord_id TEXT, won_with INTEGER NOT NULL, tickets INTEGER NOT NULL, players INTEGER NOT NULL,
  pot INTEGER NOT NULL, prize INTEGER NOT NULL, posted INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
);

-- history on the Wagers page: finished poker hands, and reactions to hands and bets
CREATE TABLE IF NOT EXISTS poker_hands (id TEXT PRIMARY KEY, tbl INTEGER NOT NULL, info TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS poker_hands_at ON poker_hands (at);
CREATE TABLE IF NOT EXISTS bet_reactions (bet_id TEXT NOT NULL, acct TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY (bet_id, acct, emoji));

-- biggest wins on the Bet History page: only winning bets are indexed, so losing ones cost nothing extra
CREATE INDEX IF NOT EXISTS rounds_top ON rounds (game, payout - bet) WHERE payout > bet;
CREATE INDEX IF NOT EXISTS poker_hands_top ON poker_hands (json_extract(info, '$.winners[0].won'));
-- a player's own biggest pot (betting stats on their profile)
CREATE INDEX IF NOT EXISTS poker_hands_winner ON poker_hands (lower(json_extract(info, '$.winners[0].name')), json_extract(info, '$.winners[0].won'));
CREATE INDEX IF NOT EXISTS blackjack_top ON blackjack (payout - stake) WHERE payout > stake;
CREATE INDEX IF NOT EXISTS roulette_bets_top ON roulette_bets (payout - amount) WHERE payout > amount;

-- things worked out once a day and only read after that (the Graphs tab on the Currencies page)
CREATE TABLE IF NOT EXISTS snapshots (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
