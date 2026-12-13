// Electrons for chatting: every N messages a member sends in the server = 1 Electron.
// Discord only pushes messages to always-connected bots, so instead this reads each text
// channel's new messages every 10 minutes (needs Read Message History) and counts them.

import { api } from "./discord.js";
import { getSettings, setSetting, creditMany, utcDay } from "./db.js";

const MAX_CHANNELS_PER_RUN = 40; // stays inside the free plan's 50 requests per run

export async function scanChat(env) {
  const s = await getSettings(env);
  const per = Number(s.chat_per) || 0;
  if (!per || !env.DISCORD_TOKEN || env.DRY_RUN) return "chat: off";
  const guilds = String(env.GUILD_ID || "").split(",").map((g) => g.trim()).filter(Boolean);
  const cursors = JSON.parse(s.chat_cursors || "{}");
  const channels = [];
  for (const g of guilds) {
    const list = await api(env, "GET", `/guilds/${g}/channels`).catch(() => []);
    for (const c of list) if (c.type === 0 || c.type === 5) channels.push(c.id);
  }
  // oldest-checked first, so big servers rotate through every channel
  channels.sort((a, b) => (cursors["t:" + a] || 0) - (cursors["t:" + b] || 0));
  const counts = {};
  let fetched = 0;
  for (const ch of channels.slice(0, MAX_CHANNELS_PER_RUN)) {
    cursors["t:" + ch] = Date.now();
    const after = cursors[ch];
    try {
      if (!after) { // first look at a channel: start from now, don't count old history
        const [last] = await api(env, "GET", `/channels/${ch}/messages?limit=1`);
        cursors[ch] = last ? last.id : "0";
        continue;
      }
      const msgs = await api(env, "GET", `/channels/${ch}/messages?after=${after}&limit=100`);
      fetched++;
      let max = after;
      for (const m of msgs) {
        if (BigInt(m.id) > BigInt(max)) max = m.id;
        if (m.author.bot || m.webhook_id || ![0, 19].includes(m.type)) continue; // people only: normal messages + replies
        const c = (counts[m.author.id] = counts[m.author.id] || { n: 0, name: m.author.global_name || m.author.username });
        c.n++;
      }
      cursors[ch] = max;
    } catch (e) { cursors[ch] = cursors[ch] || "0"; } // no access to this channel: skip it
  }
  for (const k of Object.keys(cursors)) if (k.startsWith("t:") && !channels.includes(k.slice(2))) { delete cursors[k]; delete cursors[k.slice(2)]; }
  await setSetting(env, "chat_cursors", JSON.stringify(cursors));
  const res = await creditChat(env, s, counts);
  return `chat: ${fetched} channel(s), ${Object.keys(counts).length} member(s) chatted, ${res}`;
}

// counts: { discordId: { n: messages, name } } -> Electrons, carrying the remainder over.
export async function creditChat(env, s, counts) {
  const per = Number(s.chat_per) || 10, cap = Number(s.chat_cap) || 0;
  const ids = Object.keys(counts);
  if (!ids.length) return "0 Electrons";
  const today = utcDay();
  const ph = ids.map(() => "?").join(",");
  const [{ results: rows }, { results: links }] = await Promise.all([
    env.DB.prepare(`SELECT * FROM chat WHERE discord_id IN (${ph})`).bind(...ids).all(),
    env.DB.prepare(`SELECT discord_id, lichess, display FROM links WHERE discord_id IN (${ph})`).bind(...ids).all(),
  ]);
  const prev = Object.fromEntries(rows.map((r) => [r.discord_id, r]));
  const link = Object.fromEntries(links.map((l) => [l.discord_id, l]));
  const credits = [], upserts = [];
  let total = 0;
  for (const id of ids) {
    const p = prev[id] || { pending: 0, day: today, earned: 0 };
    const earnedToday = p.day === today ? p.earned : 0;
    const msgs = p.pending + counts[id].n;
    let gain = Math.floor(msgs / per);
    if (cap) gain = Math.max(0, Math.min(gain, cap - earnedToday));
    const pending = cap && gain === 0 && earnedToday >= cap ? 0 : msgs - Math.floor(msgs / per) * per;
    upserts.push([id, pending, today, earnedToday + gain]);
    if (!gain) continue;
    total += gain;
    const l = link[id];
    credits.push({ acct: l ? l.lichess : "d:" + id, display: l ? l.display : counts[id].name, currency: "electrons", amount: gain,
      reason: `${gain * per} messages in the Discord`, ref: "chat:" + today });
  }
  const stmts = creditMany(env, credits);
  for (let i = 0; i < upserts.length; i += 25) {
    const chunk = upserts.slice(i, i + 25);
    stmts.push(env.DB.prepare(`INSERT INTO chat (discord_id, pending, day, earned) VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")}
      ON CONFLICT(discord_id) DO UPDATE SET pending = excluded.pending, day = excluded.day, earned = excluded.earned`).bind(...chunk.flat()));
  }
  await env.DB.batch(stmts);
  return `${total} Electron(s)`;
}

// ---- daily Electrons summary ----------------------------------------------------------
// One post a day (instead of a message per game / chat Electron): who earned Electrons
// since the last summary and from what. Posted on the first run after `summary_hour` UTC.
export async function dailyElectronSummary(env, s, { force = false } = {}) {
  const ch = s.electron_channel;
  if (!ch) return "";
  const now = Date.now();
  const hour = Number(s.summary_hour ?? 6);
  const today = new Date(now); today.setUTCHours(hour, 0, 0, 0);
  const due = today.getTime() <= now ? today.getTime() : today.getTime() - 864e5; // latest summary time that has passed
  const last = Number(s.summary_last || 0);
  if (!force && last >= due) return "";
  const from = last || due - 864e5;
  const { results } = await env.DB.prepare(`SELECT l.acct, b.display, k.discord_id,
      SUM(CASE WHEN l.ref LIKE 'games:%' THEN l.amount ELSE 0 END) AS games,
      SUM(CASE WHEN l.ref LIKE 'chat:%' THEN l.amount ELSE 0 END) AS chat,
      SUM(CASE WHEN l.ref LIKE 'daily:%' THEN l.amount ELSE 0 END) AS daily,
      SUM(l.amount) AS total
    FROM ledger l LEFT JOIN balances b ON b.acct = l.acct LEFT JOIN links k ON k.lichess = l.acct
    WHERE l.currency = 'electrons' AND l.at >= ? AND l.at < ? AND l.amount > 0
      AND (l.ref LIKE 'games:%' OR l.ref LIKE 'chat:%' OR l.ref LIKE 'daily:%')
    GROUP BY l.acct ORDER BY total DESC LIMIT 25`).bind(from, due).all();
  if (!results.length) { await setSetting(env, "summary_last", String(due)); return "summary: nobody earned Electrons"; }
  const { SYM, fmt } = await import("./db.js");
  const sum = results.reduce((a, r) => a + r.total, 0);
  const name = (r) => r.acct.startsWith("d:") ? `<@${r.acct.slice(2)}>` : `**${(r.display || r.acct).replace(/([*_`~|])/g, "\\$1")}**${r.discord_id ? ` <@${r.discord_id}>` : ""}`;
  const parts = (r) => [r.games && `${r.games} games`, r.chat && `${r.chat} chat`, r.daily && `${r.daily} daily`].filter(Boolean).join(" · ");
  const medal = ["🥇", "🥈", "🥉"];
  const lines = results.map((r, i) => `${medal[i] || "•"} ${name(r)} +${r.total} ${SYM.electrons} *(${parts(r)})*`);
  const day = new Date(due - 864e5 / 2).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "America/Chicago" });
  await api(env, "POST", `/channels/${ch}/messages`, {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `Electrons earned · ${day}`,
      description: `${lines.join("\n")}\n\n**${results.length}** player${results.length === 1 ? "" : "s"} earned **${sum.toLocaleString("en-US")}** ${SYM.electrons} today.`.slice(0, 4000),
      color: 0x3b82f6,
      footer: { text: "Earn Electrons by playing on atomicchesstheory.com, chatting here, and /daily" },
    }],
  });
  await setSetting(env, "summary_last", String(due)); // only once it's actually posted, so a failed post is retried
  return `summary: posted (${results.length} players)`;
}
