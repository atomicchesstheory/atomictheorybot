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
