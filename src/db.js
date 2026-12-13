// Database helpers (Cloudflare D1).

export const DEFAULTS = {
  channel: "",
  // Protons come from the "1st: 15 TC" lines in each tournament description (1 TC = 1 p⁺).
  // `prizes` is only the fallback: Lichess swiss events (their API leaves the description
  // out) and /payout on a tournament that lists no TC prizes.
  prizes: "15,12,10,8,6,5,4,3,2,1",
  participation: "0",
  only_tc: "1",          // automatic tracking only pays tournaments that list TC prizes
  mode: "approve",
  daily: "5",
  streak_bonus: "0",
  win: "3",              // Electrons per atomicchesstheory.com game
  draw: "2",
  loss: "1",
  game_cap: "15",        // most Electrons from site games per day
  min_players: "2",
  src_lichess: "1",
  src_site: "1",
  installed_at: "",
  commands_hash: "",
  games_since: "",       // ISO time the game scan has covered up to
  games_seen: "{}",      // recently credited game ids, so no game counts twice
  backfill: "",          // "" | scanning | review | paying
};

export const CURRENCIES = ["protons", "electrons"];
export const SYM = { protons: "p⁺", electrons: "e⁻" };
export const NAME = { protons: "Protons", electrons: "Electrons" };
export const fmt = (n, cur) => `**${Number(n).toLocaleString("en-US")}** ${SYM[cur]}`;

export async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const s = { ...DEFAULTS };
  for (const r of results) s[r.key] = r.value;
  return s;
}

export function setSetting(env, key, value) {
  return env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, String(value)).run();
}

// "100,60,40,15x7" -> [100,60,40,15,15,15,15,15,15,15]
export function parsePrizes(text) {
  const out = [];
  for (const part of String(text).split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)\s*(?:x\s*(\d+))?$/i);
    if (!m) throw new Error(`Couldn't read "${part}". Use numbers like 100,60,40,15x7.`);
    const n = Math.min(Number(m[2] || 1), 500);
    for (let i = 0; i < n; i++) out.push(Number(m[1]));
  }
  if (!out.length) throw new Error("Give at least one prize.");
  return out;
}

function cur(c) {
  if (!CURRENCIES.includes(c)) throw new Error("bad currency " + c);
  return c;
}

// Statements that add coins (amount may be negative) and log each movement.
// D1 allows 100 bound values per statement and ~50 statements per run, so rows are
// packed into multi-row statements.
// entries: [{ discordId, currency, amount, reason, ref }]
export function creditMany(env, entries) {
  const stmts = [];
  for (const c of CURRENCIES) {
    const rows = entries.filter((e) => cur(e.currency) === c && e.amount);
    const sum = {};
    for (const e of rows) sum[e.discordId] = (sum[e.discordId] || 0) + e.amount;
    const ids = Object.keys(sum);
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      stmts.push(env.DB.prepare(`INSERT INTO balances (discord_id, ${c}) VALUES ${chunk.map(() => "(?, ?)").join(", ")} ON CONFLICT(discord_id) DO UPDATE SET ${c} = ${c} + excluded.${c}`)
        .bind(...chunk.flatMap((id) => [id, sum[id]])));
    }
  }
  const now = Date.now();
  const log = entries.filter((e) => e.amount);
  for (let i = 0; i < log.length; i += 16) {
    const chunk = log.slice(i, i + 16);
    stmts.push(env.DB.prepare(`INSERT INTO ledger (discord_id, currency, amount, reason, ref, at) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`)
      .bind(...chunk.flatMap((e) => [e.discordId, e.currency, e.amount, e.reason || null, e.ref || null, now])));
  }
  return stmts;
}

export const creditStmts = (env, discordId, currency, amount, reason, ref) => creditMany(env, [{ discordId, currency, amount, reason, ref }]);

export async function getBalance(env, discordId) {
  const row = await env.DB.prepare("SELECT protons, electrons FROM balances WHERE discord_id = ?").bind(discordId).first();
  return row || { protons: 0, electrons: 0 };
}

export async function linksByLichess(env, names) {
  const map = {};
  const ids = [...new Set(names.map((n) => n.toLowerCase()))];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await env.DB.prepare(`SELECT discord_id, lichess, display FROM links WHERE lichess IN (${chunk.map(() => "?").join(",")})`)
      .bind(...chunk).all();
    for (const r of results) map[r.lichess] = r;
  }
  return map;
}

export const utcDay = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
