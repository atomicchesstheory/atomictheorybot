// Slash command and button handlers.

import { reply, editReply, RESPONSE, EPHEMERAL } from "./discord.js";
import { getSettings, setSetting, parsePrizes, creditStmts, getBalance, fmt, SYM, NAME, utcDay } from "./db.js";
import { parseLink, loadTournament, lichessUser } from "./tournaments.js";
import { createPayout, executePayout, rejectPayout, payoutMessage, claimHeld, getPayout, esc, backfillSummary } from "./payouts.js";

const isAdmin = (i) => {
  const p = BigInt((i.member && i.member.permissions) || 0);
  return (p & 0x20n) !== 0n || (p & 0x8n) !== 0n; // Manage Server or Administrator
};
const caller = (i) => (i.member && i.member.user) || i.user;
const callerTag = (i) => { const u = caller(i); return `${u.id}|${u.global_name || u.username}`; };
const opts = (list) => Object.fromEntries((list || []).filter((o) => o.type !== 1 && o.type !== 2).map((o) => [o.name, o.value]));
const ADMIN_ONLY = new Set(["link", "unlink", "links", "give", "take", "payout", "config", "backfill"]);

// Long-running work: acknowledge now, finish in the background (Discord allows 3s for the first reply).
function deferred(i, env, ctx, work, ephemeral = false) {
  const run = async () => {
    try { await editReply(env, i.token, await work()); }
    catch (e) { await editReply(env, i.token, { content: "⚠️ " + e.message }); }
  };
  // local tests: answer directly so the result can be checked
  if (env.DRY_RUN) return work().catch((e) => ({ content: "⚠️ " + e.message })).then((data) => ({ type: RESPONSE.MESSAGE, data }));
  ctx.waitUntil(run());
  return { type: RESPONSE.DEFER, data: ephemeral ? { flags: EPHEMERAL } : {} };
}

export async function handleInteraction(i, env, ctx) {
  if (i.type === 1) return { type: RESPONSE.PONG };
  const guilds = String(env.GUILD_ID || "").split(",").map((g) => g.trim()).filter(Boolean);
  if (guilds.length && !guilds.includes(i.guild_id)) return reply("This bot only works in the Atomic Theory server.", true);
  if (!i.guild_id) return reply("Use me inside the server.", true);
  try {
    if (i.type === 2) {
      const name = i.data.name;
      if (ADMIN_ONLY.has(name) && !isAdmin(i)) return reply("That command is for server admins.", true);
      const fn = COMMANDS[name];
      if (!fn) return reply("Unknown command.", true);
      return await fn(i, env, ctx);
    }
    if (i.type === 3) return await button(i, env, ctx);
  } catch (e) {
    console.error(e);
    return reply("⚠️ " + e.message, true);
  }
  return reply("Not supported.", true);
}

const COMMANDS = {
  async balance(i, env) {
    const o = opts(i.data.options);
    const id = o.user || caller(i).id;
    const b = await getBalance(env, id);
    const link = await env.DB.prepare("SELECT display FROM links WHERE discord_id = ?").bind(id).first();
    const rank = async (c) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM balances WHERE ${c} > ?`).bind(b[c]).first()).n + 1;
    const [rp, re] = await Promise.all([rank("protons"), rank("electrons")]);
    return reply({ embeds: [{
      color: 0x5865f2,
      description: `<@${id}>${link ? ` · Lichess: [${esc(link.display)}](https://lichess.org/@/${link.display})` : " · *no Lichess account linked*"}`,
      fields: [
        { name: "⚛ Protons", value: `${fmt(b.protons, "protons")}${b.protons ? ` · #${rp}` : ""}`, inline: true },
        { name: "⚡ Electrons", value: `${fmt(b.electrons, "electrons")}${b.electrons ? ` · #${re}` : ""}`, inline: true },
      ],
    }] });
  },

  async leaderboard(i, env) {
    const c = opts(i.data.options).currency || "protons";
    const { results } = await env.DB.prepare(`SELECT discord_id, ${c} AS v FROM balances WHERE ${c} > 0 ORDER BY ${c} DESC, discord_id LIMIT 10`).all();
    const medal = ["🥇", "🥈", "🥉"];
    const lines = results.map((r, k) => `${medal[k] || `\`${String(k + 1).padStart(2)}.\``} <@${r.discord_id}> — ${fmt(r.v, c)}`);
    return reply({ embeds: [{ title: `${NAME[c]} leaderboard`, color: c === "protons" ? 0xf0b232 : 0x5865f2,
      description: lines.join("\n") || `Nobody has any ${NAME[c]} yet.` }] });
  },

  async daily(i, env) {
    const s = await getSettings(env);
    const id = caller(i).id;
    const today = utcDay(), yesterday = utcDay(Date.now() - 864e5);
    const d = await env.DB.prepare("SELECT * FROM daily WHERE discord_id = ?").bind(id).first();
    if (d && d.last_day === today) {
      const next = new Date(); next.setUTCHours(24, 0, 0, 0);
      return reply(`You already claimed today's Electrons. Next claim <t:${Math.floor(next / 1000)}:R> · streak ${d.streak} 🔥`, true);
    }
    const streak = d && d.last_day === yesterday ? d.streak + 1 : 1;
    const bonus = streak % 7 === 0 ? Number(s.streak_bonus) || 0 : 0;
    const amount = (Number(s.daily) || 0) + bonus;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO daily (discord_id, last_day, streak) VALUES (?, ?, ?) ON CONFLICT(discord_id) DO UPDATE SET last_day = excluded.last_day, streak = excluded.streak")
        .bind(id, today, streak),
      ...creditStmts(env, id, "electrons", amount, bonus ? `daily + ${streak}-day streak bonus` : "daily", "daily:" + today),
    ]);
    const b = await getBalance(env, id);
    return reply(`⚡ +${amount} e⁻${bonus ? ` (includes a **${streak}-day streak** bonus!)` : ""} · streak ${streak} 🔥 · you now have ${fmt(b.electrons, "electrons")}`);
  },

  async link(i, env, ctx) {
    const o = opts(i.data.options);
    return deferred(i, env, ctx, async () => {
      const u = await lichessUser(o.lichess.trim().replace(/^@/, ""));
      if (!u) return { content: `There's no Lichess account called **${esc(o.lichess)}**.` };
      const other = await env.DB.prepare("SELECT discord_id FROM links WHERE lichess = ?").bind(u.id).first();
      if (other && other.discord_id !== o.user) return { content: `**${esc(u.username)}** is already linked to <@${other.discord_id}>. /unlink them first.` };
      await env.DB.prepare("INSERT INTO links (discord_id, lichess, display, linked_at) VALUES (?, ?, ?, ?) ON CONFLICT(discord_id) DO UPDATE SET lichess = excluded.lichess, display = excluded.display, linked_at = excluded.linked_at")
        .bind(o.user, u.id, u.username, Date.now()).run();
      const held = await claimHeld(env, u.id, o.user);
      const extra = held.protons || held.electrons
        ? ` They had prizes waiting: ${[held.protons && `+${held.protons} p⁺`, held.electrons && `+${held.electrons} e⁻`].filter(Boolean).join(" and ")} — paid now.` : "";
      return { content: `🔗 <@${o.user}> is now linked to [${esc(u.username)}](https://lichess.org/@/${u.username}).${extra}` };
    });
  },

  async unlink(i, env) {
    const o = opts(i.data.options);
    const r = await env.DB.prepare("DELETE FROM links WHERE discord_id = ?").bind(o.user).run();
    return reply(r.meta.changes ? `Unlinked <@${o.user}>. Their balance is kept.` : `<@${o.user}> wasn't linked.`, true);
  },

  async links(i, env) {
    const { results } = await env.DB.prepare("SELECT discord_id, display FROM links ORDER BY display COLLATE NOCASE").all();
    const held = await env.DB.prepare("SELECT lichess, SUM(amount) AS amt FROM unclaimed GROUP BY lichess ORDER BY amt DESC LIMIT 15").all();
    const lines = results.map((r) => `<@${r.discord_id}> → ${esc(r.display)}`);
    const heldLines = held.results.map((h) => `${esc(h.lichess)} — ${h.amt} p⁺ waiting`);
    let text = `**${results.length} linked**\n` + (lines.join("\n") || "Nobody yet. Use /link.");
    if (heldLines.length) text += `\n\n**Not linked, prizes waiting**\n` + heldLines.join("\n");
    return reply(text.slice(0, 1990), true);
  },

  async give(i, env) { return adjust(i, env, 1); },
  async take(i, env) { return adjust(i, env, -1); },

  async payout(i, env, ctx) {
    const ref = parseLink(opts(i.data.options).link);
    if (!ref) return reply("That doesn't look like a Lichess tournament/swiss link or an atomicchesstheory.com tournament link.", true);
    return deferred(i, env, ctx, async () => {
      const s = await getSettings(env);
      const t = await loadTournament(env, ref);
      if (!t.finished) return { content: `**${esc(t.name)}** hasn't finished yet.` };
      const row = await createPayout(env, s, t, { manual: true });
      return payoutMessage(row);
    });
  },

  async backfill(i, env) {
    const s = await getSettings(env);
    if (!s.channel) return reply("Set a results channel first with /config channel — the summary is posted there.", true);
    if (s.backfill === "scanning") return reply("Already collecting past tournaments — the summary will be posted in <#" + s.channel + "> when it's ready.", true);
    if (s.backfill === "review") return reply({ content: "Past tournaments are ready to approve:", ...(await backfillSummary(env)) });
    if (s.backfill === "paying") return reply("Past tournaments are being paid out right now (a few every 10 minutes).", true);
    await setSetting(env, "backfill", "scanning");
    return reply(`Collecting every past tournament with TC prizes (Lichess team + atomicchesstheory.com). This takes a few runs of 10 minutes; nothing is paid until you press **Approve all** on the summary in <#${s.channel}>.`);
  },

  async config(i, env) {
    const sub = i.data.options[0];
    const o = opts(sub.options);
    const s = await getSettings(env);
    if (sub.name === "channel") { await setSetting(env, "channel", o.channel); return reply(`Tournament results will be posted in <#${o.channel}>.`, true); }
    if (sub.name === "prizes") {
      const list = parsePrizes(o.places);
      await setSetting(env, "prizes", o.places.replace(/\s+/g, ""));
      if (o.participation != null) await setSetting(env, "participation", o.participation);
      return reply(`Prizes set: ${summarizePrizes(list)} · everyone else who played: ${o.participation ?? s.participation} p⁺`, true);
    }
    if (sub.name === "mode") {
      await setSetting(env, "mode", o.mode);
      return reply(o.mode === "auto" ? "Payouts now happen automatically when a tournament ends." : "Each payout now waits for an admin to press **Approve & pay**.", true);
    }
    if (sub.name === "electrons" || sub.name === "sources") {
      const map = { lichess: "src_lichess", site: "src_site", only_tc: "only_tc" };
      for (const [k, v] of Object.entries(o)) await setSetting(env, map[k] || k, typeof v === "boolean" ? (v ? "1" : "0") : v);
    }
    return reply(settingsText(await getSettings(env)), true);
  },
};

function summarizePrizes(list) {
  const out = [];
  for (let k = 0; k < list.length;) {
    let j = k; while (j < list.length && list[j] === list[k]) j++;
    out.push(j - k === 1 ? `${ordinal(k + 1)} ${list[k]}` : `${ordinal(k + 1)}–${ordinal(j)} ${list[k]} each`);
    k = j;
  }
  return out.join(", ");
}
const ordinal = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");

function settingsText(s) {
  return [
    "**Atomic Theory bot settings**",
    `Results channel: ${s.channel ? `<#${s.channel}>` : "*not set — use /config channel*"}`,
    `Payout mode: **${s.mode}**`,
    `Default prize table (p⁺): ${summarizePrizes(parsePrizes(s.prizes))}${Number(s.participation) ? ` · played but unplaced: ${s.participation}` : ""}`,
    `Tracking: Lichess team ${s.src_lichess === "1" ? "✅" : "❌"} · atomicchesstheory.com ${s.src_site === "1" ? "✅" : "❌"} · min ${s.min_players} players`,
    `Electrons: /daily ${s.daily}${Number(s.streak_bonus) ? ` (+${s.streak_bonus} every 7th day in a row)` : ""} · atomicchesstheory.com games: win ${s.win}, draw ${s.draw}, loss ${s.loss}, up to ${s.game_cap}/day`,
    `Tournaments: ${s.only_tc === "1" ? "only ones with TC prizes in the description (1 TC = 1 p⁺)" : "all (TC prizes when listed, otherwise the default table)"}`,
    s.installed_at ? `Tracking tournaments that ended after <t:${Math.floor(Number(s.installed_at) / 1000)}:f>` : "",
  ].filter(Boolean).join("\n");
}

async function adjust(i, env, sign) {
  const o = opts(i.data.options);
  let amount = o.amount;
  if (sign < 0) {
    const b = await getBalance(env, o.user);
    amount = Math.min(amount, b[o.currency]);
    if (!amount) return reply(`<@${o.user}> has no ${NAME[o.currency]} to take.`, true);
  }
  const who = caller(i);
  await env.DB.batch(creditStmts(env, o.user, o.currency, sign * amount, `${sign > 0 ? "given" : "taken"} by ${who.global_name || who.username}${o.reason ? ": " + o.reason : ""}`, "admin"));
  const b = await getBalance(env, o.user);
  return reply(`${sign > 0 ? "Gave" : "Took"} ${amount} ${SYM[o.currency]} ${sign > 0 ? "to" : "from"} <@${o.user}>${o.reason ? ` (${esc(o.reason)})` : ""}. They now have ${fmt(b[o.currency], o.currency)}.`);
}

async function button(i, env) {
  const [action, ...rest] = i.data.custom_id.split(":");
  const id = rest.join(":");
  if (!isAdmin(i)) return reply("Only server admins can approve payouts.", true);
  if (action === "payall" || action === "rejall") {
    const s = await getSettings(env);
    if (s.backfill === "review") {
      const pay = action === "payall";
      await env.DB.prepare(`UPDATE payouts SET status = ?, decided_by = ?, decided_at = ? WHERE batch = 'backfill' AND status = 'pending'`)
        .bind(pay ? "approved" : "rejected", callerTag(i), Date.now()).run();
      await setSetting(env, "backfill", pay ? "paying" : "");
    }
    return { type: RESPONSE.UPDATE, data: await backfillSummary(env) };
  }
  const fn = action === "pay" ? executePayout : action === "rej" ? rejectPayout : null;
  if (!fn) return reply("Unknown button.", true);
  const row = await fn(env, id, callerTag(i));
  if (!row) {
    const cur = await getPayout(env, id);
    return { type: RESPONSE.UPDATE, data: cur ? payoutMessage(cur) : { content: "That payout no longer exists.", embeds: [], components: [] } };
  }
  return { type: RESPONSE.UPDATE, data: payoutMessage(row) };
}
