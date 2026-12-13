// Tournament payouts (Protons) and game-activity Electrons.

import { api } from "./discord.js";
import { COMMANDS, commandsHash } from "./commands.js";
import { getSettings, setSetting, parsePrizes, creditMany, linksByLichess, utcDay } from "./db.js";
import { loadTournament, lichessTeamFinished, siteFinished, lichessGameCounts, siteGameCounts } from "./tournaments.js";

const MEDAL = ["🥇", "🥈", "🥉"];
export const esc = (s) => String(s).replace(/([\\_*~`|>])/g, "\\$1");
const ord = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");

// Ranked players -> prize lines. Only players who actually played a game get anything.
export async function buildLines(env, t, s) {
  const prizes = parsePrizes(s.prizes);
  const part = Number(s.participation) || 0;
  const played = t.players.filter((p) => p.played);
  const links = await linksByLichess(env, played.map((p) => p.name));
  const lines = played.map((p, i) => {
    const l = links[p.name.toLowerCase()];
    return { rank: i + 1, name: l ? l.display : p.name, lichess: p.name.toLowerCase(), discord_id: l ? l.discord_id : null, amount: i < prizes.length ? prizes[i] : part };
  }).filter((l) => l.amount > 0);
  return { lines, players: played.length };
}

export function payoutMessage(row) {
  const lines = typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines;
  const top = lines.slice(0, 20).map((l) =>
    `${MEDAL[l.rank - 1] || `\`${String(l.rank).padStart(2)}.\``} **${esc(l.name)}** ${l.discord_id ? `<@${l.discord_id}>` : "· *not linked*"} — +${l.amount} p⁺`);
  const rest = lines.slice(20);
  if (rest.length) {
    const amounts = [...new Set(rest.map((l) => l.amount))];
    top.push(`…and ${rest.length} more player${rest.length > 1 ? "s" : ""} get ${amounts.length === 1 ? `+${amounts[0]} p⁺ each` : "smaller prizes"}`);
  }
  const unlinked = lines.filter((l) => !l.discord_id).length;
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const status = {
    pending: { color: 0xf0b232, text: "Waiting for approval" },
    paid: { color: 0x23a55a, text: row.decided_by === "auto" ? "Paid automatically" : "Paid" },
    rejected: { color: 0x80848e, text: "Rejected — nothing was paid" },
    skipped: { color: 0x80848e, text: "Skipped — not enough players" },
  }[row.status] || { color: 0x80848e, text: row.status };
  const notes = [];
  if (!lines.length) notes.push("Nobody in this tournament played a game, so there's nothing to pay.");
  if (unlinked && row.status !== "rejected") notes.push(`${unlinked} player${unlinked > 1 ? "s aren't" : " isn't"} linked yet — ${row.status === "paid" ? "their" : "those"} Protons are held and paid out when you /link them.`);
  const embed = {
    title: `🏆 ${row.name}`.slice(0, 256),
    url: row.url,
    color: status.color,
    description: [top.join("\n"), notes.length ? "\n" + notes.map((n) => `-# ${n}`).join("\n") : ""].join("").slice(0, 4000),
    fields: [{ name: "Players", value: String(row.players), inline: true }, { name: "Total", value: `${total.toLocaleString("en-US")} p⁺`, inline: true }],
    footer: { text: status.text + (row.decided_by && row.decided_by !== "auto" && row.status !== "pending" ? " · by " + row.decided_by_name : "") },
  };
  const components = row.status === "pending" && lines.length ? [{ type: 1, components: [
    { type: 2, style: 3, label: "Approve & pay", custom_id: `pay:${row.id}` },
    { type: 2, style: 4, label: "Reject", custom_id: `rej:${row.id}` },
  ] }] : [];
  return { embeds: [embed], components, allowed_mentions: { parse: [] } };
}

export async function getPayout(env, id) {
  const row = await env.DB.prepare("SELECT * FROM payouts WHERE id = ?").bind(id).first();
  if (row) row.decided_by_name = row.decided_by ? (row.decided_by.split("|")[1] || "") : "";
  return row;
}

// Record a finished tournament. Returns the stored row (existing one if already seen).
export async function createPayout(env, s, t, { manual = false } = {}) {
  const existing = await getPayout(env, t.key);
  if (existing) return { row: existing, created: false };
  const { lines, players } = await buildLines(env, t, s);
  const status = !manual && players < Number(s.min_players) ? "skipped" : "pending";
  await env.DB.prepare("INSERT OR IGNORE INTO payouts (id, name, url, finished_at, status, lines, players, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(t.key, t.name, t.url, t.finishedAt || null, status, JSON.stringify(lines), players, Date.now()).run();
  return { row: await getPayout(env, t.key), created: true };
}

// Pay a pending payout exactly once. `by` = "discordId|name" or "auto".
export async function executePayout(env, id, by) {
  const res = await env.DB.prepare("UPDATE payouts SET status = 'paid', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
    .bind(by, Date.now(), id).run();
  if (!res.meta.changes) return null; // already paid / rejected
  const row = await getPayout(env, id);
  const lines = JSON.parse(row.lines);
  const links = await linksByLichess(env, lines.map((l) => l.lichess)); // anyone linked since the preview gets paid now
  const credits = [], held = [];
  for (const l of lines) {
    const link = links[l.lichess];
    l.discord_id = link ? link.discord_id : null;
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
  return getPayout(env, id);
}

export async function rejectPayout(env, id, by) {
  const res = await env.DB.prepare("UPDATE payouts SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
    .bind(by, Date.now(), id).run();
  return res.meta.changes ? getPayout(env, id) : null;
}

// Pay out anything that was held for this Lichess name. Returns the total.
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

// ---- scheduled run --------------------------------------------------------------------

export async function ensureCommands(env, s) {
  const hash = commandsHash() + ":" + (env.GUILD_ID || "global");
  if (s.commands_hash === hash || !env.DISCORD_TOKEN) return false;
  const path = env.GUILD_ID ? `/applications/${env.APP_ID}/guilds/${env.GUILD_ID}/commands` : `/applications/${env.APP_ID}/commands`;
  await api(env, "PUT", path, COMMANDS);
  await setSetting(env, "commands_hash", hash);
  return true;
}

export async function scan(env, { forceGames = false } = {}) {
  const s = await getSettings(env);
  const log = [];
  try { if (await ensureCommands(env, s)) log.push("registered commands"); } catch (e) { log.push("command registration failed: " + e.message); }
  if (!s.installed_at) {
    // first run: start the clock now, so old tournaments aren't paid out retroactively
    await setSetting(env, "installed_at", Date.now());
    log.push("installed");
    return log;
  }
  const since = Number(s.installed_at);
  const refs = [];
  if (s.src_lichess === "1") refs.push(...await lichessTeamFinished(env, since).catch((e) => (log.push(e.message), [])));
  if (s.src_site === "1") refs.push(...await siteFinished(env, since).catch((e) => (log.push(e.message), [])));
  if (refs.length) {
    const ph = refs.map(() => "?").join(",");
    const { results } = await env.DB.prepare(`SELECT id FROM payouts WHERE id IN (${ph})`).bind(...refs.map((r) => r.key)).all();
    const known = new Set(results.map((r) => r.id));
    // a couple per run keeps each run well inside the free-plan limits
    for (const ref of refs.filter((r) => !known.has(r.key)).slice(0, 2)) {
      try {
        const t = await loadTournament(env, ref);
        if (!t.finished) continue;
        let { row } = await createPayout(env, s, t);
        log.push(`${row.status}: ${row.name}`);
        if (row.status !== "pending") continue;
        if (s.mode === "auto" && JSON.parse(row.lines).length) row = (await executePayout(env, row.id, "auto")) || row;
        if (s.channel) await api(env, "POST", `/channels/${s.channel}/messages`, payoutMessage(row));
      } catch (e) { log.push(`error on ${ref.key}: ${e.message}`); }
    }
  }
  // Electrons for games: once an hour is plenty
  if (forceGames || new Date().getUTCMinutes() < 10) {
    try { log.push(await awardGames(env, s)); } catch (e) { log.push("games: " + e.message); }
  }
  return log;
}

// Award Electrons for new games since the last check (Lichess atomic + all site games).
export async function awardGames(env, s) {
  const per = Number(s.per_game) || 0, cap = Number(s.game_cap) || 0;
  const { results: links } = await env.DB.prepare("SELECT discord_id, lichess, display FROM links").all();
  if (!links.length || !per || !cap) return "games: nothing to do";
  const li = await lichessGameCounts(links.map((l) => l.lichess));
  const site = await siteGameCounts(env, links.map((l) => l.display));
  const { results: acts } = await env.DB.prepare("SELECT * FROM activity").all();
  const act = Object.fromEntries(acts.map((a) => [a.lichess, a]));
  const today = utcDay();
  const rows = [], credits = [];
  for (const l of links) {
    const a = act[l.lichess];
    const liN = li[l.lichess] ?? (a ? a.li_games : null);
    const siN = site[l.lichess] ?? (a ? a.site_games : 0) ?? 0;
    if (!a) { rows.push([l.lichess, liN, siN, today, 0]); continue; } // first look: just remember the counts
    let earned = a.day === today ? a.earned : 0;
    const delta = Math.max(0, (liN ?? 0) - (a.li_games ?? liN ?? 0)) + Math.max(0, siN - (a.site_games ?? siN));
    const award = Math.max(0, Math.min(delta * per, cap - earned));
    if (award) { earned += award; credits.push({ discordId: l.discord_id, currency: "electrons", amount: award, reason: `${delta} game${delta > 1 ? "s" : ""} played`, ref: "games:" + today }); }
    rows.push([l.lichess, liN, siN, today, earned]);
  }
  const stmts = creditMany(env, credits);
  for (let i = 0; i < rows.length; i += 20) {
    const chunk = rows.slice(i, i + 20);
    stmts.push(env.DB.prepare(`INSERT INTO activity (lichess, li_games, site_games, day, earned) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?)").join(", ")}
      ON CONFLICT(lichess) DO UPDATE SET li_games = excluded.li_games, site_games = excluded.site_games, day = excluded.day, earned = excluded.earned`)
      .bind(...chunk.flat()));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return `games: ${credits.length} member(s) earned Electrons`;
}
