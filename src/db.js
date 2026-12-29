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
  chat_per: "10",        // Discord messages per Electron (0 = off)
  chat_cap: "10",        // most chat Electrons per day (0 = no limit) — first 100 messages
  chat_cursors: "{}",
  titles_on: "1",
  proton_cap: "1000",    // most Protons printed per calendar year (0 = no limit)
  lottery_channel: "",   // where the daily lottery is announced and drawn
  income_channel: "1587533390955942030", // where the daily chip income is posted
  electron_channel: "",  // where the daily Electrons summary is posted
  summary_hour: "6",     // UTC hour of the daily summary (6 = midnight US Central)
  titles_protons: "10:Wood Proton,50:Bronze Proton,100:Silver Proton,250:Gold Proton,500:Platinum Proton,1000:Diamond Proton",
  titles_electrons: "50:Wood Electron,250:Bronze Electron,500:Silver Electron,1250:Gold Electron,2500:Platinum Electron,5000:Diamond Electron",    // last message read in each channel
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
export const SYM = { protons: "p⁺", electrons: "e⁻", chips: "chips" };
export const NAME = { protons: "Protons", electrons: "Electrons", chips: "chips" };
export const fmt = (n, cur) => `**${Number(n).toLocaleString("en-US")}** ${SYM[cur] === "chips" && Number(n) === 1 ? "chip" : SYM[cur]}`;

export async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const s = { ...DEFAULTS };
  for (const r of results) s[r.key] = r.value;
  // custom atom emojis (uploaded by the bot as app emojis) replace the p⁺ / e⁻ text
  if (s.emoji_protons) SYM.protons = s.emoji_protons;
  if (s.emoji_electrons) SYM.electrons = s.emoji_electrons;
  if (s.emoji_chips) SYM.chips = s.emoji_chips;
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

// Coins belong to a Lichess account (key = lowercase Lichess name), so everyone who
// plays earns them whether or not they're linked in Discord. A Discord member who isn't
// linked yet gets a temporary "d:<discordId>" account (for /daily, /give) that is merged
// into their Lichess account when an admin links them.
export const isDiscordAcct = (acct) => acct.startsWith("d:");

// The account a Discord member's coins live in, and the name to show for it.
export async function acctOfMember(env, user) {
  const link = await env.DB.prepare("SELECT COALESCE(a.main, l.lichess) AS lichess, COALESCE(a.main_display, l.display) AS display FROM links l LEFT JOIN aliases a ON a.alt = l.lichess WHERE l.discord_id = ?").bind(user.id).first();
  return link ? { acct: link.lichess, display: link.display, linked: true }
    : { acct: "d:" + user.id, display: user.global_name || user.username || "member", linked: false };
}

// Alt accounts: coins earned on an alt go to the main account (aliases table).
const MAIN = "COALESCE((SELECT main FROM aliases WHERE alt = ?), ?)";
const MAIN_NAME = "COALESCE((SELECT main_display FROM aliases WHERE alt = ?), ?)";

// Statements that add coins (amount may be negative) and log each movement.
// D1 allows 100 bound values per statement and ~50 statements per run, so rows are
// packed into multi-row statements.
// entries: [{ acct, display, currency, amount, reason, ref }]
export function creditMany(env, entries) {
  const stmts = [];
  for (const c of CURRENCIES) {
    const sum = {}, name = {};
    for (const e of entries) {
      if (cur(e.currency) !== c || !e.amount) continue;
      sum[e.acct] = (sum[e.acct] || 0) + e.amount;
      if (e.display) name[e.acct] = e.display;
    }
    const ids = Object.keys(sum);
    for (let i = 0; i < ids.length; i += 20) {
      const chunk = ids.slice(i, i + 20);
      stmts.push(env.DB.prepare(`INSERT INTO balances (acct, display, ${c}) VALUES ${chunk.map(() => `(${MAIN}, ${MAIN_NAME}, ?)`).join(", ")}
        ON CONFLICT(acct) DO UPDATE SET ${c} = ${c} + excluded.${c}, display = COALESCE(excluded.display, balances.display)`)
        .bind(...chunk.flatMap((id) => [id, id, id, name[id] || null, sum[id]])));
    }
  }
  const now = Date.now();
  const log = entries.filter((e) => e.amount);
  // coins earned on an alt are logged on the main account as "… (as AltName)"
  const REASON = "COALESCE(?, '') || COALESCE((SELECT ' (as ' || ? || ')' FROM aliases WHERE alt = ?), '')";
  for (let i = 0; i < log.length; i += 11) {
    const chunk = log.slice(i, i + 11);
    stmts.push(env.DB.prepare(`INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES ${chunk.map(() => `(${MAIN}, ?, ?, ${REASON}, ?, ?)`).join(", ")}`)
      .bind(...chunk.flatMap((e) => [e.acct, e.acct, e.currency, e.amount, e.reason || null, e.display || e.acct, e.acct, e.ref || null, now])));
  }
  return stmts;
}

export async function getBalance(env, acct) {
  const row = await env.DB.prepare("SELECT display, protons, electrons, chips FROM balances WHERE acct = ?").bind(acct).first();
  return row || { display: null, protons: 0, electrons: 0, chips: 0 };
}

// Starting balances carried over from the old TC/SC currency bot, per Discord member.
// Applied once when the member is linked: their Lichess account is topped up to at least
// this much (coins they already earned count toward it, so nothing is paid twice).
export async function applyFloorStmts(env, discordId, acct, display) {
  const f = await env.DB.prepare("SELECT * FROM floors WHERE discord_id = ? AND applied_at IS NULL").bind(discordId).first();
  if (!f) return { stmts: [], added: null };
  const b = await getBalance(env, acct);
  const dp = Math.max(0, f.protons - b.protons), de = Math.max(0, f.electrons - b.electrons);
  const stmts = creditMany(env, [
    { acct, display, currency: "protons", amount: dp, reason: `starting balance: ${f.protons} TC from the old bot`, ref: "floor:" + discordId },
    { acct, display, currency: "electrons", amount: de, reason: `starting balance: ${f.electrons} SC from the old bot`, ref: "floor:" + discordId },
  ]);
  stmts.push(env.DB.prepare("UPDATE floors SET applied_at = ? WHERE discord_id = ?").bind(Date.now(), discordId));
  return { stmts, added: { protons: dp, electrons: de, floor: f } };
}

// Move a temporary Discord account's coins into a Lichess account (on /link).
export function mergeStmts(env, fromAcct, toAcct, display, asName = null) {
  return [
    env.DB.prepare(`INSERT INTO balances (acct, display, protons, electrons, chips) SELECT ?, ?, protons, electrons, chips FROM balances WHERE acct = ?
      ON CONFLICT(acct) DO UPDATE SET protons = balances.protons + excluded.protons, electrons = balances.electrons + excluded.electrons, chips = balances.chips + excluded.chips, display = excluded.display`)
      .bind(toAcct, display, fromAcct),
    env.DB.prepare("INSERT INTO balances (acct, display) VALUES (?, ?) ON CONFLICT(acct) DO UPDATE SET display = excluded.display").bind(toAcct, display),
    env.DB.prepare("DELETE FROM balances WHERE acct = ?").bind(fromAcct),
    env.DB.prepare("UPDATE blackjack SET acct = ? WHERE acct = ? AND status = 'active'").bind(toAcct, fromAcct), // a hand in progress pays the new account
    env.DB.prepare("UPDATE roulette_bets SET acct = ? WHERE acct = ? AND spin_id IN (SELECT id FROM roulette_spins WHERE status <> 'done')").bind(toAcct, fromAcct),
    env.DB.prepare("UPDATE lottery_draws SET acct = ? WHERE acct = ?").bind(toAcct, fromAcct),
    env.DB.prepare("UPDATE lottery_tickets SET acct = ? WHERE acct = ? AND day NOT IN (SELECT day FROM lottery_draws)").bind(toAcct, fromAcct),
    env.DB.prepare("UPDATE OR IGNORE rounds SET acct = ? WHERE acct = ? AND status = 'active'").bind(toAcct, fromAcct),
    asName
      ? env.DB.prepare("UPDATE ledger SET acct = ?, reason = COALESCE(reason, '') || ? WHERE acct = ?").bind(toAcct, ` (as ${asName})`, fromAcct)
      : env.DB.prepare("UPDATE ledger SET acct = ? WHERE acct = ?").bind(toAcct, fromAcct),
  ];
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

// The Electron "day" runs midnight to midnight US Central (DST-aware): /daily, the daily
// game/chat limits and the daily summary post all reset together.
export const TZ = "America/Chicago";
const DAY_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const TIME_FMT = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const dayKey = (t = Date.now()) => DAY_FMT.format(new Date(t)); // "2026-12-13"
// when the current Central day started (ms)
const wall = (t) => { // seconds since midnight on a Central clock
  const p = Object.fromEntries(TIME_FMT.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return (Number(p.hour) % 24) * 3600 + Number(p.minute) * 60 + Number(p.second);
};
export function dayStart(t = Date.now()) {
  const r = t - wall(t) * 1000 - (t % 1000), off = wall(r); // off is an hour when the clocks changed earlier today
  return off ? r + (off > 43200 ? 86400 - off : -off) * 1000 : r;
}
export const nextDayStart = (t = Date.now()) => dayStart(dayStart(t) + 30 * 3600e3);
