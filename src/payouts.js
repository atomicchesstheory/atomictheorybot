// Tournament payouts (Protons, from the TC prizes in each description) and Electrons for
// games played on atomicchesstheory.com.
//
// Free-plan budget per run: ~50 outgoing requests and ~50 database queries, so work is
// done a few tournaments at a time and anything left continues on the next run.

import { api } from "./discord.js";
import { COMMANDS, commandsHash } from "./commands.js";
import { getSettings, setSetting, parsePrizes, creditMany, linksByLichess, utcDay } from "./db.js";
import { loadTournament, lichessTeamFinished, siteFinished, siteFinishedGames, parseTC } from "./tournaments.js";

const MEDAL = ["🥇", "🥈", "🥉"];
export const esc = (s) => String(s).replace(/([\\_*~`|>])/g, "\\$1");
export const ord = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");
const PER_RUN = 4;

// Which prizes a tournament pays: the TC lines in its description, else (for Lichess
// swiss, whose description the API doesn't give us) the standard table.
export function prizesFor(t, s) {
  const tc = parseTC(t.description);
  if (tc) return { prizes: tc, basis: `TC prizes from the description${/\b(doubled?|tripled?)\b/i.test(t.description) ? " (multiplied as it says)" : ""}`, tc: true };
  if (t.description === null) return { prizes: parsePrizes(s.prizes), basis: "standard TC prizes (Lichess doesn't share swiss descriptions)", tc: true };
  return { prizes: parsePrizes(s.prizes), basis: "no TC prizes in the description — using the default table", tc: false };
}

// Ranked players -> prize lines. Only players who actually played a game get anything.
export async function buildLines(env, t, prizes, s) {
  const part = Number(s.participation) || 0;
  const played = t.players.filter((p) => p.played);
  const links = await linksByLichess(env, played.map((p) => p.name));
  const lines = played.map((p, i) => {
    const l = links[p.name.toLowerCase()];
    return { rank: i + 1, name: l ? l.display : p.name, lichess: p.name.toLowerCase(), discord_id: l ? l.discord_id : null, amount: i < prizes.length ? prizes[i] : part };
  }).filter((l) => l.amount > 0);
  return { lines, players: played.length };
}

const STATUS = {
  pending: { color: 0xf0b232, text: "Waiting for approval" },
  approved: { color: 0x5865f2, text: "Approved — paying shortly" },
  paid: { color: 0x23a55a, text: "Paid" },
  rejected: { color: 0x80848e, text: "Rejected — nothing was paid" },
  skipped: { color: 0x80848e, text: "Skipped" },
};

export function payoutMessage(row) {
  const lines = typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines;
  const top = lines.slice(0, 20).map((l) =>
    `${MEDAL[l.rank - 1] || `\`${String(l.rank).padStart(2)}.\``} **${esc(l.name)}** ${l.discord_id ? `<@${l.discord_id}>` : "· *not linked*"} — +${l.amount} p⁺`);
  const rest = lines.slice(20);
  if (rest.length) top.push(`…and ${rest.length} more player${rest.length > 1 ? "s" : ""}`);
  const unlinked = lines.filter((l) => !l.discord_id).length;
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const st = STATUS[row.status] || STATUS.skipped;
  const notes = [];
  if (row.basis) notes.push(`Prizes: ${row.basis}.`);
  if (!lines.length) notes.push("Nobody who played is in the prize places, so there's nothing to pay.");
  if (unlinked && row.status !== "rejected") notes.push(`${unlinked} player${unlinked > 1 ? "s aren't" : " isn't"} linked yet — their Protons are held and paid out when you /link them.`);
  const by = row.decided_by === "auto" ? " automatically" : row.decided_by && row.status !== "pending" ? ` · by ${row.decided_by.split("|")[1] || "an admin"}` : "";
  return {
    embeds: [{
      title: `🏆 ${row.name}`.slice(0, 256),
      url: row.url,
      color: st.color,
      description: (top.join("\n") + (notes.length ? "\n\n" + notes.map((n) => `-# ${n}`).join("\n") : "")).slice(0, 4000),
      fields: [{ name: "Players", value: String(row.players), inline: true }, { name: "Total", value: `${total.toLocaleString("en-US")} p⁺`, inline: true }],
      footer: { text: st.text + by },
    }],
    components: row.status === "pending" && lines.length ? [{ type: 1, components: [
      { type: 2, style: 3, label: "Approve & pay", custom_id: `pay:${row.id}` },
      { type: 2, style: 4, label: "Reject", custom_id: `rej:${row.id}` },
    ] }] : [],
    allowed_mentions: { parse: [] },
  };
}

export const getPayout = (env, id) => env.DB.prepare("SELECT * FROM payouts WHERE id = ?").bind(id).first();

// Record a finished tournament (once). manual = /payout, which pays even without TC prizes.
export async function createPayout(env, s, t, { manual = false, batch = null } = {}) {
  const existing = await getPayout(env, t.key);
  if (existing) return existing;
  const { prizes, basis, tc } = prizesFor(t, s);
  const { lines, players } = await buildLines(env, t, prizes, s);
  let status = "pending", why = basis;
  if (!manual && !tc && s.only_tc === "1") { status = "skipped"; why = "no TC prizes in the description"; }
  else if (!manual && players < Number(s.min_players)) { status = "skipped"; why = `only ${players} player${players === 1 ? "" : "s"}`; }
  await env.DB.prepare("INSERT OR IGNORE INTO payouts (id, name, url, finished_at, status, lines, players, created_at, basis, batch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(t.key, t.name, t.url, t.finishedAt || null, status, JSON.stringify(lines), players, Date.now(), why, batch).run();
  return getPayout(env, t.key);
}

// Pay a pending/approved payout exactly once. `by` = "discordId|name" or "auto".
export async function executePayout(env, id, by) {
  const res = await env.DB.prepare("UPDATE payouts SET status = 'paid', decided_by = COALESCE(?, decided_by), decided_at = ? WHERE id = ? AND status IN ('pending', 'approved')")
    .bind(by, Date.now(), id).run();
  if (!res.meta.changes) return null; // already paid / rejected
  const row = await getPayout(env, id);
  const lines = JSON.parse(row.lines);
  const links = await linksByLichess(env, lines.map((l) => l.lichess)); // anyone linked since the preview gets paid now
  const credits = [], held = [];
  for (const l of lines) {
    const link = links[l.lichess];
    l.discord_id = link ? link.discord_id : null;
    if (link) l.name = link.display;
    const reason = `${ord(l.rank)} in ${row.name}`;
    if (l.discord_id) credits.push({ discordId: l.discord_id, currency: "protons", amount: l.amount, reason, ref: id });
    else held.push(l);
  }
  const stmts = creditMany(env, credits);
  for (let i = 0; i < held.length; i += 16) {
    const chunk = held.slice(i, i + 16);
    stmts.push(env.DB.prepare(`INSERT INTO unclaimed (lichess, currency, amount, reason, ref, at) VALUES ${chunk.map(() => "(?, 'protons', ?, ?, ?, ?)").join(", ")}`)
      .bind(...chunk.flatMap((l) => [l.lichess, l.amount, `${ord(l.rank)} in ${row.name}`, id, Date.now()])));
  }
  stmts.push(env.DB.prepare("UPDATE payouts SET lines = ? WHERE id = ?").bind(JSON.stringify(lines), id));
  await env.DB.batch(stmts);
  return { ...row, lines: JSON.stringify(lines) };
}

export async function rejectPayout(env, id, by) {
  const res = await env.DB.prepare("UPDATE payouts SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
    .bind(by, Date.now(), id).run();
  return res.meta.changes ? getPayout(env, id) : null;
}

// Pay out anything that was held for this Lichess name. Returns the totals.
export async function claimHeld(env, lichess, discordId) {
  const { results } = await env.DB.prepare("SELECT * FROM unclaimed WHERE lichess = ?").bind(lichess).all();
  if (!results.length) return { protons: 0, electrons: 0 };
  const stmts = creditMany(env, results.map((u) => ({ discordId, currency: u.currency, amount: u.amount, reason: u.reason, ref: u.ref })));
  stmts.push(env.DB.prepare("DELETE FROM unclaimed WHERE lichess = ?").bind(lichess));
  await env.DB.batch(stmts);
  const sum = { protons: 0, electrons: 0 };
  for (const u of results) sum[u.currency] += u.amount;
  return sum;
}

// ---- backfill: every past tournament with TC prizes, approved in one go ------------------

export async function backfillSummary(env) {
  const { results } = await env.DB.prepare("SELECT id, name, url, status, lines, players FROM payouts WHERE batch = 'backfill' ORDER BY finished_at").all();
  const pend = results.filter((r) => ["pending", "approved", "paid"].includes(r.status));
  const total = pend.reduce((a, r) => a + JSON.parse(r.lines).reduce((x, l) => x + l.amount, 0), 0);
  const people = new Set(pend.flatMap((r) => JSON.parse(r.lines).map((l) => l.lichess)));
  const state = pend.some((r) => r.status === "pending") ? "pending" : pend.some((r) => r.status === "approved") ? "approved" : "paid";
  const list = pend.map((r) => `• [${esc(r.name)}](${r.url}) — ${JSON.parse(r.lines).reduce((x, l) => x + l.amount, 0)} p⁺`);
  const skipped = results.length - pend.length;
  const desc = [
    `Converting every past TC tournament into **Protons** (1 TC = 1 p⁺).`,
    "",
    list.join("\n").slice(0, 3300),
    "",
    `**${pend.length} tournaments · ${total.toLocaleString("en-US")} p⁺ to ${people.size} players.**${skipped ? ` ${skipped} other tournaments had no TC prizes and are left out.` : ""}`,
    "-# Players who aren't linked yet keep their Protons waiting until you /link them. You can check any single one with /payout first.",
  ].join("\n");
  return {
    embeds: [{ title: "⚛ Past tournaments → Protons", color: state === "paid" ? 0x23a55a : state === "approved" ? 0x5865f2 : 0xf0b232, description: desc,
      footer: { text: state === "pending" ? "Waiting for approval" : state === "approved" ? "Approved — paying a few tournaments every 10 minutes" : "All paid" } }],
    components: state === "pending" && pend.length ? [{ type: 1, components: [
      { type: 2, style: 3, label: `Approve all ${pend.length}`, custom_id: "payall:backfill" },
      { type: 2, style: 4, label: "Cancel", custom_id: "rejall:backfill" },
    ] }] : [],
    allowed_mentions: { parse: [] },
  };
}

// ---- scheduled run ---------------------------------------------------------------------

export async function ensureCommands(env, s) {
  const hash = commandsHash() + ":" + (env.GUILD_ID || "global");
  if (s.commands_hash === hash || !env.DISCORD_TOKEN) return false;
  const guilds = String(env.GUILD_ID || "").split(",").map((g) => g.trim()).filter(Boolean);
  if (!guilds.length) await api(env, "PUT", `/applications/${env.APP_ID}/commands`, COMMANDS);
  for (const g of guilds) await api(env, "PUT", `/applications/${env.APP_ID}/guilds/${g}/commands`, COMMANDS);
  await setSetting(env, "commands_hash", hash);
  return true;
}

async function candidates(env, s, since, max) {
  const refs = [];
  if (s.src_lichess === "1") refs.push(...await lichessTeamFinished(env, since, max).catch(() => []));
  if (s.src_site === "1") refs.push(...await siteFinished(env, since, max).catch(() => []));
  if (!refs.length) return [];
  const known = new Set();
  for (let i = 0; i < refs.length; i += 90) {
    const chunk = refs.slice(i, i + 90);
    const { results } = await env.DB.prepare(`SELECT id FROM payouts WHERE id IN (${chunk.map(() => "?").join(",")})`).bind(...chunk.map((r) => r.key)).all();
    results.forEach((r) => known.add(r.id));
  }
  return refs.filter((r) => !known.has(r.key));
}

export async function scan(env, { forceGames = false } = {}) {
  const s = await getSettings(env);
  const log = [];
  try { if (await ensureCommands(env, s)) log.push("registered commands"); } catch (e) { log.push("command registration failed: " + e.message); }
  if (!s.installed_at) {
    // first run: start the clock now (past tournaments come in through /backfill instead)
    await setSetting(env, "installed_at", Date.now());
    await setSetting(env, "games_since", new Date().toISOString());
    log.push("installed");
    return log;
  }
  let budget = PER_RUN;

  // 1. pay approved payouts (from "Approve all")
  const { results: approved } = await env.DB.prepare("SELECT id FROM payouts WHERE status = 'approved' ORDER BY finished_at LIMIT ?").bind(budget).all();
  for (const a of approved) { await executePayout(env, a.id, null); budget--; log.push("paid " + a.id); }
  if (s.backfill === "paying" && approved.length < PER_RUN) {
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM payouts WHERE status = 'approved'").first();
    if (!left.n) {
      await setSetting(env, "backfill", "");
      if (s.channel) await api(env, "POST", `/channels/${s.channel}/messages`, await backfillSummary(env));
      log.push("backfill paid");
    }
  }

  // 2. backfill: collect past tournaments quietly, then post one summary to approve
  if (s.backfill === "scanning" && budget > 0) {
    const todo = await candidates(env, s, 0, 100);
    for (const ref of todo.slice(0, budget)) {
      try {
        const t = await loadTournament(env, ref);
        if (!t.finished) { await skip(env, t, "not finished"); continue; }
        const row = await createPayout(env, s, t, { batch: "backfill" });
        log.push(`backfill ${row.status}: ${row.name}`);
      } catch (e) { log.push(`error on ${ref.key}: ${e.message}`); }
      budget--;
    }
    if (todo.length <= PER_RUN && budget >= 0) {
      const after = await candidates(env, s, 0, 100);
      if (!after.length) {
        await setSetting(env, "backfill", "review");
        if (s.channel) await api(env, "POST", `/channels/${s.channel}/messages`, await backfillSummary(env));
        log.push("backfill ready for review");
      }
    }
  }

  // 3. newly finished tournaments
  if (budget > 0) {
    const todo = await candidates(env, s, Number(s.installed_at), 30);
    for (const ref of todo.slice(0, budget)) {
      try {
        const t = await loadTournament(env, ref);
        if (!t.finished) continue;
        let row = await createPayout(env, s, t);
        log.push(`${row.status}: ${row.name}`);
        if (row.status !== "pending") continue;
        if (s.mode === "auto" && JSON.parse(row.lines).length) row = (await executePayout(env, row.id, "auto")) || row;
        if (s.channel) await api(env, "POST", `/channels/${s.channel}/messages`, payoutMessage(row));
      } catch (e) { log.push(`error on ${ref.key}: ${e.message}`); }
    }
  }

  // 4. Electrons for site games
  if (forceGames || new Date().getUTCMinutes() < 10 || new Date().getUTCMinutes() >= 30 && new Date().getUTCMinutes() < 40) {
    try { log.push(await awardGames(env, s)); } catch (e) { log.push("games: " + e.message); }
  }
  return log;
}

// A tournament we never want to look at again (unfinished ones are retried later).
async function skip(env, t, why) {
  if (why === "not finished") return;
  await env.DB.prepare("INSERT OR IGNORE INTO payouts (id, name, url, status, lines, players, created_at, basis) VALUES (?, ?, ?, 'skipped', '[]', 0, ?, ?)")
    .bind(t.key, t.name, t.url, Date.now(), why).run();
}

// Electrons for finished games on atomicchesstheory.com: win/draw/loss points, capped per day.
export async function awardGames(env, s) {
  const pts = { win: Number(s.win) || 0, draw: Number(s.draw) || 0, loss: Number(s.loss) || 0 };
  const cap = Number(s.game_cap) || 0;
  const now = Date.now();
  // look back a few hours past the last scan: a game counts once it's finished, which
  // can be well after it was created; the seen-list keeps each game to one award
  const since = new Date(Math.max(Date.parse(s.games_since || new Date(now).toISOString()) - 6 * 3600e3, now - 48 * 3600e3)).toISOString();
  const seen = JSON.parse(s.games_seen || "{}");
  const games = (await siteFinishedGames(env, since)).filter((g) => !seen[g.id]);
  for (const id of Object.keys(seen)) if (now - seen[id] > 60 * 3600e3) delete seen[id];
  if (!games.length || !cap) {
    await setSetting(env, "games_seen", JSON.stringify(seen));
    await setSetting(env, "games_since", new Date(now).toISOString());
    return "games: none new";
  }
  const names = [...new Set(games.flatMap((g) => Object.keys(g.players)))];
  const links = await linksByLichess(env, names);
  const today = utcDay(now);
  const { results: acts } = await env.DB.prepare("SELECT * FROM activity").all();
  const earned = Object.fromEntries(acts.filter((a) => a.day === today).map((a) => [a.lichess, a.earned]));
  const gain = {}, count = {};
  for (const g of games) {
    seen[g.id] = now;
    for (const [name, res] of Object.entries(g.players)) {
      if (!links[name]) continue;
      const room = cap - (earned[name] || 0) - (gain[name] || 0);
      const add = Math.max(0, Math.min(pts[res], room));
      if (add) { gain[name] = (gain[name] || 0) + add; count[name] = (count[name] || 0) + 1; }
    }
  }
  const who = Object.keys(gain);
  const stmts = creditMany(env, who.map((n) => ({ discordId: links[n].discord_id, currency: "electrons", amount: gain[n],
    reason: `${count[n]} game${count[n] > 1 ? "s" : ""} on atomicchesstheory.com`, ref: "games:" + today })));
  for (let i = 0; i < who.length; i += 30) {
    const chunk = who.slice(i, i + 30);
    stmts.push(env.DB.prepare(`INSERT INTO activity (lichess, day, earned) VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")}
      ON CONFLICT(lichess) DO UPDATE SET earned = CASE WHEN activity.day = excluded.day THEN activity.earned + excluded.earned ELSE excluded.earned END, day = excluded.day`)
      .bind(...chunk.flatMap((n) => [n, today, gain[n]])));
  }
  stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('games_seen', ?), ('games_since', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(seen), new Date(now).toISOString()));
  await env.DB.batch(stmts);
  return `games: ${games.length} new game(s), ${who.length} member(s) earned Electrons`;
}

// Public leaderboard data for the website (linked players only, by Lichess name).
export async function leaderboardData(env) {
  const q = (c) => env.DB.prepare(`SELECT l.display AS name, b.${c} AS amount FROM balances b JOIN links l ON l.discord_id = b.discord_id WHERE b.${c} > 0 ORDER BY b.${c} DESC, l.display LIMIT 100`).all();
  const [p, e] = await Promise.all([q("protons"), q("electrons")]);
  return { protons: p.results, electrons: e.results, updated: Date.now() };
}
