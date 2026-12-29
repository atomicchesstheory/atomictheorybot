// Daily chip income: every spot in a game's ten biggest wins pays its holder once a day,
// 10 chips for #1 down to 1 chip for #10. Paid and posted at the start of a new day,
// together with the Electrons summary.

import { api } from "./discord.js";
import { setSetting, dayStart, nextDayStart, dayKey, SYM } from "./db.js";
import { topWins } from "./bets.js";

export const spotPays = (rank) => 11 - rank;
const GAME = { poker: "Poker", chain: "Chain Reaction", mines: "Minefield", blackjack: "Blackjack", roulette: "Roulette" };

// [1, 2, 3, 7] -> "#1–3 #7"
const ranks = (l) => l.reduce((a, r) => { const e = a[a.length - 1]; if (e && e[1] === r - 1) e[1] = r; else a.push([r, r]); return a; }, []).map(([a, b]) => `#${a}${b > a ? "–" + b : ""}`).join(" ");
// "Minefield #1–2 · Poker #4"
const spotsText = (spots) => Object.keys(GAME).filter((g) => spots.some((x) => x.game === g))
  .map((g) => `${GAME[g]} ${ranks(spots.filter((x) => x.game === g).map((x) => x.rank))}`).join(" · ");

// Who earns what from a set of top tens: [{ acct, name, chips, spots: [{ game, rank }] }], most first.
// Wins made before someone linked Lichess, or on an alt, count for the account they use now.
export async function incomeOf(env, top) {
  const wins = Object.keys(GAME).flatMap((game) => top[game].map((b, i) => ({ game, rank: i + 1, acct: b.acct, name: b.game === "poker" ? b.winners[0].name : b.name })));
  if (!wins.length) return [];
  const { results } = await env.DB.prepare(`SELECT v.value AS was, COALESCE(a.main, l.lichess, v.value) AS acct, COALESCE(a.main_display, l.display) AS name
    FROM json_each(?) v LEFT JOIN links l ON 'd:' || l.discord_id = v.value LEFT JOIN aliases a ON a.alt = COALESCE(l.lichess, v.value)`).bind(JSON.stringify([...new Set(wins.map((w) => w.acct))])).all();
  const now = Object.fromEntries(results.map((r) => [r.was, r])), by = {};
  for (const w of wins) {
    const { acct, name } = now[w.acct], p = by[acct] = by[acct] || { acct, name: name || w.name, chips: 0, spots: [] };
    p.chips += spotPays(w.rank); p.spots.push({ game: w.game, rank: w.rank });
  }
  return Object.values(by).sort((a, b) => b.chips - a.chips || (a.name < b.name ? -1 : 1));
}

// Pays one day's income exactly once: the day's row in chip_moves, the balances and the log
// all go in together, or not at all if the day was paid already.
export async function payIncome(env, day, before) {
  const id = "income:" + day;
  if (await env.DB.prepare("SELECT 1 FROM chip_moves WHERE id = ?").bind(id).first()) return false;
  const list = await incomeOf(env, (await topWins(env, before)).top);
  if (!list.length) return false;
  const rows = JSON.stringify(list.map((p) => ({ acct: p.acct, name: p.acct.startsWith("d:") ? null : p.name, chips: p.chips, why: spotsText(p.spots) }))), now = Date.now();
  const V = (k) => `json_extract(v.value, '$.${k}')`;
  const res = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO chip_moves (id, acct, amount, at) VALUES (?, '*', ?, ?)").bind(id, list.reduce((a, p) => a + p.chips, 0), now),
    env.DB.prepare(`INSERT INTO balances (acct, display, chips) SELECT ${V("acct")}, ${V("name")}, ${V("chips")} FROM json_each(?) v WHERE changes() = 1
      ON CONFLICT(acct) DO UPDATE SET chips = chips + excluded.chips`).bind(rows),
    env.DB.prepare(`INSERT INTO ledger (acct, currency, amount, reason, ref, at) SELECT ${V("acct")}, 'chips', ${V("chips")}, ${V("why")}, ?, ? FROM json_each(?) v WHERE changes() > 0`).bind(id, now, rows),
  ]);
  return res[0].meta.changes === 1;
}

// Posted once, ever: how the income works. Claimed before posting, so two runs can't both post it.
async function postIntro(env, s) {
  if (!s.income_channel || s.income_intro) return;
  const claim = await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('income_intro', 'posting')").run();
  if (!claim.meta.changes) return;
  const next = Math.floor(nextDayStart() / 1000);
  try {
    const m = await api(env, "POST", `/channels/${s.income_channel}/messages`, {
      allowed_mentions: { parse: [] },
      embeds: [{
        title: "How to earn daily chip income",
        url: "https://atomicchesstheory.com/bet-history",
        description: `Land one of the **10 biggest wins ever** in any of these games and you get free chips every day:
**Poker · Chain Reaction · Minefield · Blackjack · Roulette**

**What each spot pays per day**
🥇 #1: 10 ${SYM.chips}
🥈 #2: 9 ${SYM.chips}
🥉 #3: 8 ${SYM.chips}
…and so on, down to 1 ${SYM.chips} for #10

**How it works**
• Each game has its own top 10, and you're paid for **every** spot you hold.
• You keep earning from a spot until someone beats it.
• There's nothing to claim. Chips are added every day at <t:${next}:t>, and the results are posted here.

The first payout is <t:${next}:R>.

[Place a bet](https://atomicchesstheory.com/wagers) · [See the top 10s and who's earning right now](https://atomicchesstheory.com/bet-history)`,
        color: 0xf5a524,
      }],
    });
    await setSetting(env, "income_intro", (m && m.id) || "posted");
  } catch (e) { // let the next run try again
    await env.DB.prepare("DELETE FROM settings WHERE key = 'income_intro'").run();
    await setSetting(env, "income_error", "intro: " + String(e.message).slice(0, 480));
  }
}

export async function dailyChipIncome(env, s) {
  await postIntro(env, s);
  const due = dayStart(), last = Number(s.income_last || 0);
  if (last >= due) return "";
  if (!last) { // just switched on: the first payout is at the end of today
    await setSetting(env, "income_last", String(due));
    // "typing…" needs the same permission as posting, so a locked channel shows up now and not at midnight
    if (s.income_channel) await setSetting(env, "income_check", await api(env, "POST", `/channels/${s.income_channel}/typing`).then(() => "ok", (e) => String(e.message).slice(0, 300)));
    return "income: starts tonight";
  }
  const day = dayKey(due - 3600e3), paid = await payIncome(env, day, due);
  const { results } = await env.DB.prepare(`SELECT l.acct, l.amount, l.reason, b.display, k.discord_id FROM ledger l LEFT JOIN balances b ON b.acct = l.acct LEFT JOIN links k ON k.lichess = l.acct
    WHERE l.ref = ? AND l.at >= ? ORDER BY l.amount DESC, l.id`).bind("income:" + day, due).all();
  if (results.length && s.income_channel) {
    const name = (r) => r.acct.startsWith("d:") ? `<@${r.acct.slice(2)}>` : `**${(r.display || r.acct).replace(/([*_`~|])/g, "\\$1")}**${r.discord_id ? ` <@${r.discord_id}>` : ""}`;
    const lines = results.map((r, i) => `${["🥇", "🥈", "🥉"][i] || "•"} ${name(r)} +${r.amount} ${SYM.chips} *(${r.reason})*`);
    while (lines.join("\n").length > 3300) lines.pop();
    if (lines.length < results.length) lines.push(`…and ${results.length - lines.length} more`);
    await api(env, "POST", `/channels/${s.income_channel}/messages`, {
      allowed_mentions: { parse: [] },
      embeds: [{
        title: `Chip income · ${new Date(due - 3600e3).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "America/Chicago" })}`,
        url: "https://atomicchesstheory.com/bet-history",
        description: `${lines.join("\n")}\n\n**How to earn it:** land one of the 10 biggest wins ever in Poker, Chain Reaction, Minefield, Blackjack or Roulette. Every day, each #1 spot pays 10 ${SYM.chips}, #2 pays 9, down to 1 for #10. You're paid for every spot you hold until someone beats it.\n\n[See the full breakdown and live standings](https://atomicchesstheory.com/bet-history)`,
        color: 0xf5a524,
      }],
    });
  }
  await setSetting(env, "income_last", String(due)); // only once it's posted, so a failed post is retried (the chips are never paid twice)
  return `income: ${paid ? "paid" : "nothing new to pay"} (${results.length} players)`;
}

// GET /top: the biggest wins, and what everyone would be paid if the day ended now.
// Account ids stay here (someone who hasn't linked Lichess has their Discord id in it).
export async function topForSite(env) {
  const { now, top } = await topWins(env), income = await incomeOf(env, top);
  const open = ({ acct, ...rest }) => rest;
  return { now, next: nextDayStart(now), top: Object.fromEntries(Object.entries(top).map(([g, l]) => [g, l.map(open)])),
    income: income.map((p) => ({ ...open(p), name: /^d:\d+$/.test(p.name) ? "Discord player" : p.name })) };
}
