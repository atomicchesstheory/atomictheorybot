// Tournament payouts (Protons, from the TC prizes in each description) and Electrons for
// games played on atomicchesstheory.com. Coins go to the player's Lichess account, linked
// in Discord or not; links only decide who gets @-mentioned / shown in Discord.
//
// Free-plan budget per run: ~50 outgoing requests and ~50 database queries, so work is
// done a few tournaments at a time and anything left continues on the next run.

import { api } from "./discord.js";
import { COMMANDS, commandsHash } from "./commands.js";
import { getSettings, setSetting, parsePrizes, creditMany, linksByLichess, utcDay, dayKey, SYM } from "./db.js";
import { loadTournament, lichessTeamFinished, siteFinished, siteFinishedGames, parseTC } from "./tournaments.js";
import { laddersOf, titleFor } from "./titles.js";
import { dailyElectronSummary } from "./chat.js";
import { dailyChipIncome } from "./income.js";
import { dailyGraphs } from "./graphs.js";
import { croupier } from "./croupier.js";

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
  const lines = played.map((p, i) => ({ rank: i + 1, name: p.name, lichess: p.name.toLowerCase(), amount: i < prizes.length ? prizes[i] : part }))
    .filter((l) => l.amount > 0);
  await attachMentions(env, lines);
  return { lines, players: played.length };
}

// Add the linked Discord member (for display only) to each line.
async function attachMentions(env, lines) {
  const links = await linksByLichess(env, lines.map((l) => l.lichess));
  for (const l of lines) l.discord_id = links[l.lichess] ? links[l.lichess].discord_id : null;
}

const STATUS = {
  pending: { color: 0xf0b232, text: "Waiting for approval" },
  approved: { color: 0x5865f2, text: "Approved — paying shortly" },
  paid: { color: 0x23a55a, text: "Paid" },
  rejected: { color: 0x80848e, text: "Rejected — nothing was paid" },
  skipped: { color: 0x80848e, text: "Skipped" },
};

// ---- yearly Proton cap ----------------------------------------------------------------
// At most `proton_cap` Protons may be printed per calendar year. Counted: tournament payouts
// (by the year the tournament ended, or payouts.cap_year when set), AOC prizes, /give, and
// starting-balance top-ups from the old TC: the ones applied before FLOOR_CUTOFF count in 2026;
// links after that count toward 2027 at the earliest (or the year they happen, if later).
const FLOOR_CUTOFF = 1797139052000;
export async function printedInYear(env, year) {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(l.amount), 0) AS n FROM ledger l LEFT JOIN payouts p ON p.id = l.ref
    WHERE l.currency = 'protons' AND l.amount > 0 AND (l.ref IS NULL OR l.ref NOT LIKE 'transfer:%')
      AND (CASE WHEN l.ref LIKE 'floor:%' THEN (CASE WHEN l.at < ${FLOOR_CUTOFF} THEN 2026
             ELSE MAX(2027, CAST(strftime('%Y', l.at / 1000, 'unixepoch') AS INTEGER)) END)
           ELSE COALESCE(p.cap_year, CAST(strftime('%Y', COALESCE(p.finished_at, l.at) / 1000, 'unixepoch') AS INTEGER)) END) = ?`).bind(year).first();
  return row.n;
}
export const yearOf = (row) => row.cap_year || new Date(row.finished_at || row.created_at || Date.now()).getUTCFullYear();

export function payoutMessage(row, extraNotes = []) {
  const lines = typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines;
  const top = lines.slice(0, 20).map((l) =>
    `${MEDAL[l.rank - 1] || `\`${String(l.rank).padStart(2)}.\``} **${esc(l.name)}**${l.discord_id ? ` <@${l.discord_id}>` : ""} — +${l.amount} ${SYM.protons}`);
  const rest = lines.slice(20);
  if (rest.length) top.push(`…and ${rest.length} more player${rest.length > 1 ? "s" : ""}`);
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const st = STATUS[row.status] || STATUS.skipped;
  const notes = [];
  if (row.basis) notes.push(`Prizes: ${row.basis}.`);
  notes.push(...extraNotes);
  if (!lines.length) notes.push("Nobody who played is in the prize places, so there's nothing to pay.");
  const by = row.decided_by === "auto" ? " automatically" : row.decided_by && row.status !== "pending" ? " · by staff" : "";
  return {
    embeds: [{
      title: `🏆 ${row.name}`.slice(0, 256),
      url: row.url,
      color: st.color,
      description: (top.join("\n") + (notes.length ? "\n\n" + notes.map((n) => `-# ${n}`).join("\n") : "")).slice(0, 4000),
      fields: [{ name: "Players", value: String(row.players), inline: true }, { name: "Total", value: `${total.toLocaleString("en-US")} ${SYM.protons}`, inline: true }],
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
  await attachMentions(env, lines); // show anyone linked since the preview
  const stmts = creditMany(env, lines.map((l) => ({ acct: l.lichess, display: l.name, currency: "protons", amount: l.amount, reason: `${ord(l.rank)} in ${row.name}`, ref: id })));
  stmts.push(env.DB.prepare("UPDATE payouts SET lines = ? WHERE id = ?").bind(JSON.stringify(lines), id));
  await env.DB.batch(stmts);
  return { ...row, lines: JSON.stringify(lines) };
}

export async function rejectPayout(env, id, by) {
  const res = await env.DB.prepare("UPDATE payouts SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
    .bind(by, Date.now(), id).run();
  return res.meta.changes ? getPayout(env, id) : null;
}

// ---- backfill: every past tournament with TC prizes, approved in one go ------------------

export async function backfillSummary(env) {
  const { results } = await env.DB.prepare("SELECT id, name, url, status, lines, players FROM payouts WHERE batch = 'backfill' ORDER BY finished_at").all();
  const pend = results.filter((r) => ["pending", "approved", "paid"].includes(r.status));
  const total = pend.reduce((a, r) => a + JSON.parse(r.lines).reduce((x, l) => x + l.amount, 0), 0);
  const people = new Set(pend.flatMap((r) => JSON.parse(r.lines).map((l) => l.lichess)));
  const state = pend.some((r) => r.status === "pending") ? "pending" : pend.some((r) => r.status === "approved") ? "approved" : "paid";
  const list = pend.map((r) => `• [${esc(r.name)}](${r.url}) — ${JSON.parse(r.lines).reduce((x, l) => x + l.amount, 0)} ${SYM.protons}`);
  const skipped = results.length - pend.length;
  const desc = [
    `Converting every past TC tournament into **Protons** (1 TC = 1 ${SYM.protons}).`,
    "",
    list.join("\n").slice(0, 3300),
    "",
    `**${pend.length} tournaments · ${total.toLocaleString("en-US")} ${SYM.protons} to ${people.size} players.**${skipped ? ` ${skipped} other tournaments had no TC prizes and are left out.` : ""}`,
    "-# Protons go to each player's Lichess account, linked in Discord or not. You can check any single tournament with /payout first.",
  ].join("\n");
  return {
    embeds: [{ title: "Past tournaments → Protons", color: state === "paid" ? 0x23a55a : state === "approved" ? 0x5865f2 : 0xf0b232, description: desc,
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
  try { const e = await ensureEmojis(env, s); if (e) log.push(e); } catch (e) { log.push("emoji upload failed: " + e.message); await setSetting(env, "emoji_error", String(e.message).slice(0, 500)); }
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

  if (env.BACKFILL_ONLY) return log; // one-off local backfill runs: leave live tracking to the cron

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
        // yearly cap: a payout that would take the year past the limit waits for an admin
        const cap = Number(s.proton_cap) || 0, year = yearOf(row);
        const total = JSON.parse(row.lines).reduce((a, l) => a + l.amount, 0);
        const before = cap ? await printedInYear(env, year) : 0;
        const over = cap && before + total > cap;
        const notes = cap ? [over
          ? `⚠️ Held: paying this would print ${(before + total).toLocaleString("en-US")} Protons in ${year}, over the ${cap.toLocaleString("en-US")} yearly limit (${before.toLocaleString("en-US")} printed so far). An admin can still approve it.`
          : `${year}: ${(before + total).toLocaleString("en-US")} / ${cap.toLocaleString("en-US")} Protons printed after this payout.`] : [];
        if (s.mode === "auto" && !over && JSON.parse(row.lines).length) row = (await executePayout(env, row.id, "auto")) || row;
        if (s.channel) await api(env, "POST", `/channels/${s.channel}/messages`, payoutMessage(row, notes)).catch(async (e) => { await setSetting(env, "post_error", String(e.message).slice(0, 500)); throw e; });
      } catch (e) { log.push(`error on ${ref.key}: ${e.message}`); }
    }
  }

  // 6. make sure the lottery's clock is running
  try { await croupier(env, "lottery").fetch("https://do/lottery?ch=" + (s.lottery_channel || "")); } catch (e) { log.push("lottery: " + e.message); }

  // 5. once a day: Electrons summary post
  try { const r = await dailyElectronSummary(env, s); if (r) log.push(r); } catch (e) { log.push("summary: " + e.message); await setSetting(env, "summary_error", String(e.message).slice(0, 500)); }

  // … and chip income for the biggest wins
  try { const r = await dailyChipIncome(env, s); if (r) log.push(r); } catch (e) { log.push("income: " + e.message); await setSetting(env, "income_error", String(e.message).slice(0, 500)); }

  // … and the Currencies page's graphs
  try { const r = await dailyGraphs(env, s); if (r) log.push(r); } catch (e) { log.push("graphs: " + e.message); }

  // 4. Electrons for site games
  { // every run (every 10 minutes)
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
  const today = dayKey(now);
  const { results: acts } = await env.DB.prepare("SELECT * FROM activity").all();
  const earned = Object.fromEntries(acts.filter((a) => a.day === today).map((a) => [a.lichess, a.earned]));
  const gain = {}, count = {}, display = {};
  for (const g of games) {
    seen[g.id] = now;
    for (const [name, { res, name: shown }] of Object.entries(g.players)) {
      display[name] = shown;
      const room = cap - (earned[name] || 0) - (gain[name] || 0);
      const add = Math.max(0, Math.min(pts[res], room));
      if (add) { gain[name] = (gain[name] || 0) + add; count[name] = (count[name] || 0) + 1; }
    }
  }
  const who = Object.keys(gain);
  const stmts = creditMany(env, who.map((n) => ({ acct: n, display: display[n], currency: "electrons", amount: gain[n],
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
  return `games: ${games.length} new game(s), ${who.length} player(s) earned Electrons`;
}

// Public leaderboard data for the website (every Lichess account with coins).
export async function leaderboardData(env) {
  const q = (c) => env.DB.prepare(`SELECT COALESCE(display, acct) AS name, ${c} AS amount FROM balances WHERE ${c} > 0 AND acct NOT LIKE 'd:%' ORDER BY ${c} DESC, acct LIMIT 100`).all();
  const [p, e, s] = await Promise.all([q("protons"), q("electrons"), getSettings(env)]);
  const lad = laddersOf(s);
  for (const r of p.results) r.title = titleFor(lad.protons, r.amount);
  for (const r of e.results) r.title = titleFor(lad.electrons, r.amount);
  const year = new Date().getUTCFullYear(), next = year + 1;
  const [py, pn] = await Promise.all([printedInYear(env, year), printedInYear(env, next)]);
  const printed = { cap: Number(s.proton_cap) || 0, years: { [year]: py, [next]: pn } };
  return { protons: p.results, electrons: e.results, titles: lad, printed, updated: Date.now() };
}

// Public breakdown of one Lichess account: every Proton entry (with the tournament link)
// and Electrons grouped by source.
export async function historyData(env, name) {
  const acct = String(name).trim().toLowerCase().slice(0, 40);
  if (!acct || acct.startsWith("d:")) return { name, protons: [], electrons: {} };
  const [bal, prot, elec] = await Promise.all([
    env.DB.prepare("SELECT display, protons, electrons, chips FROM balances WHERE acct = ?").bind(acct).first(),
    env.DB.prepare(`SELECT l.amount, l.reason, l.at, p.url, p.finished_at FROM ledger l LEFT JOIN payouts p ON p.id = l.ref
      WHERE l.acct = ? AND l.currency = 'protons' ORDER BY COALESCE(p.finished_at, l.at) DESC LIMIT 200`).bind(acct).all(),
    env.DB.prepare(`SELECT CASE WHEN ref LIKE 'daily:%' THEN 'daily' WHEN ref LIKE 'chat:%' THEN 'chat' WHEN ref LIKE 'games:%' THEN 'games' WHEN ref LIKE 'exchange:%' THEN 'exchange'
        WHEN ref LIKE 'transfer:%' THEN CASE WHEN amount < 0 THEN 'sent' ELSE 'received' END WHEN ref LIKE 'floor:%' THEN 'start' WHEN ref = 'admin' THEN 'admin' ELSE 'other' END AS src,
      SUM(amount) AS amount FROM ledger WHERE acct = ? AND currency = 'electrons' GROUP BY src`).bind(acct).all(),
  ]);
  return {
    name: bal ? bal.display || acct : name,
    titles: await (async () => { const lad = laddersOf(await getSettings(env)); return bal ? [titleFor(lad.protons, bal.protons), titleFor(lad.electrons, bal.electrons)].filter(Boolean) : []; })(),
    protons_total: bal ? bal.protons : 0,
    electrons_total: bal ? bal.electrons : 0,
    chips_total: bal ? bal.chips : 0,
    protons: prot.results.map((r) => ({ amount: r.amount, reason: r.reason, url: r.url || null, at: r.finished_at || r.at })),
    electrons: Object.fromEntries(elec.results.map((r) => [r.src, r.amount])),
  };
}

// Upload the proton/electron/chip icons (from the website) as the bot's own app emojis,
// usable in every server without taking server emoji slots. Runs once; ids kept in settings.
const EMOJI_FILES = { protons: ["proton", "/assets/proton.png"], electrons: ["electron", "/assets/electron.png"], chips: ["chip", "/assets/chip.png"] };
async function ensureEmojis(env, s) {
  if (!env.DISCORD_TOKEN || env.DRY_RUN) return "";
  const todo = Object.keys(EMOJI_FILES).filter((c) => !s["emoji_" + c]);
  if (!todo.length) return "";
  const existing = await api(env, "GET", `/applications/${env.APP_ID}/emojis`);
  const done = [];
  for (const c of todo) {
    const [name, path] = EMOJI_FILES[c];
    let e = (existing.items || []).find((x) => x.name === name);
    if (!e) {
      const r = await fetch(env.SITE_URL + path);
      if (!r.ok) throw new Error(`${path} -> ${r.status}`);
      const bytes = new Uint8Array(await r.arrayBuffer());
      let bin = ""; for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      e = await api(env, "POST", `/applications/${env.APP_ID}/emojis`, { name, image: "data:image/png;base64," + btoa(bin) });
    }
    const tag = `<:${name}:${e.id}>`;
    await setSetting(env, "emoji_" + c, tag);
    SYM[c] = tag;
    done.push(tag);
  }
  return "emojis: " + done.join(" ");
}
