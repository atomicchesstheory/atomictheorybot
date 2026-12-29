// Slash command and button handlers.

import { reply, editReply, RESPONSE, EPHEMERAL } from "./discord.js";
import { getSettings, setSetting, parsePrizes, creditMany, getBalance, fmt, SYM, NAME, utcDay, dayKey, dayStart, nextDayStart, acctOfMember, mergeStmts, isDiscordAcct, applyFloorStmts } from "./db.js";
import { parseLink, loadTournament, lichessUser } from "./tournaments.js";
import { parseLadder, laddersOf, titleFor } from "./titles.js";
import { exchange, WORTH, RATE, RPS, playRps, activeHand, getHand, dealHand, actHand, handValue } from "./chips.js";
import { croupier, rouletteBet, spinMessage, updateSpin, betName, WHEEL, buyTickets, lotteryInfo, lotteryPlayers, lotteryStats, potText, playerText, TICKET } from "./croupier.js";
import { createPayout, executePayout, rejectPayout, payoutMessage, getPayout, esc, backfillSummary } from "./payouts.js";

const isAdmin = (i) => {
  const p = BigInt((i.member && i.member.permissions) || 0);
  return (p & 0x20n) !== 0n || (p & 0x8n) !== 0n; // Manage Server or Administrator
};
const caller = (i) => (i.member && i.member.user) || i.user;
const callerTag = (i) => { const u = caller(i); return `${u.id}|${u.global_name || u.username}`; };
const opts = (list) => Object.fromEntries((list || []).filter((o) => o.type !== 1 && o.type !== 2).map((o) => [o.name, o.value]));
const ADMIN_ONLY = new Set(["link", "unlink", "links", "give", "take", "payout", "config", "backfill", "alt"]);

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
  await getSettings(env); // loads the currency emojis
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
    const who = await target(i, env, caller(i));
    const b = await getBalance(env, who.acct);
    const rank = async (c) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM balances WHERE ${c} > ? AND acct NOT LIKE 'd:%'`).bind(b[c]).first()).n + 1;
    const [rp, re] = await Promise.all([rank("protons"), rank("electrons")]);
    const ranked = !isDiscordAcct(who.acct);
    const lad = laddersOf(await getSettings(env));
    const titles = [titleFor(lad.protons, b.protons), titleFor(lad.electrons, b.electrons)].filter(Boolean);
    const head = isDiscordAcct(who.acct)
      ? `<@${who.discordId}> · *no Lichess account linked yet* — an admin can /link them` + (await (async () => {
          const f = await env.DB.prepare("SELECT protons, electrons FROM floors WHERE discord_id = ? AND applied_at IS NULL").bind(who.discordId).first();
          return f && (f.protons || f.electrons) ? `\n⏳ Old balance waiting: **${f.protons}** ${SYM.protons} · **${f.electrons}** ${SYM.electrons} (added when linked)` : "";
        })())
      : `**[${esc(b.display || who.display)}](https://lichess.org/@/${b.display || who.display})**${who.discordId ? ` · <@${who.discordId}>` : ""}`;
    return reply({ embeds: [{
      color: 0x5865f2,
      description: head,
      fields: [
        { name: "Protons", value: `${fmt(b.protons, "protons")}${ranked && b.protons ? ` · #${rp}` : ""}`, inline: true },
        { name: "Electrons", value: `${fmt(b.electrons, "electrons")}${ranked && b.electrons ? ` · #${re}` : ""}`, inline: true },
        { name: "Chips", value: fmt(b.chips, "chips"), inline: true },
        ...(titles.length ? [{ name: "🏅 Titles", value: titles.join(" · "), inline: false }] : []),
      ],
    }] });
  },

  async leaderboard(i, env) {
    const o = opts(i.data.options);
    return reply(await leaderboardMessage(env, o.currency || "protons", o.page || 1));
  },

  async daily(i, env) {
    const s = await getSettings(env);
    const me = caller(i);
    const today = dayKey(), yesterday = dayKey(dayStart() - 1);
    const d = await env.DB.prepare("SELECT * FROM daily WHERE discord_id = ?").bind(me.id).first();
    if (d && d.last_day === today) {
      const next = nextDayStart();
      return reply(`You already claimed today's Electrons. Next claim <t:${Math.floor(next / 1000)}:R> · streak ${d.streak} 🔥`, true);
    }
    const streak = d && d.last_day === yesterday ? d.streak + 1 : 1;
    const bonus = streak % 7 === 0 ? Number(s.streak_bonus) || 0 : 0;
    const amount = (Number(s.daily) || 0) + bonus;
    const a = await acctOfMember(env, me);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO daily (discord_id, last_day, streak) VALUES (?, ?, ?) ON CONFLICT(discord_id) DO UPDATE SET last_day = excluded.last_day, streak = excluded.streak")
        .bind(me.id, today, streak),
      ...creditMany(env, [{ acct: a.acct, display: a.display, currency: "electrons", amount, reason: bonus ? `daily + ${streak}-day streak bonus` : "daily", ref: "daily:" + today }]),
    ]);
    const b = await getBalance(env, a.acct);
    return reply(`+${amount} ${SYM.electrons}${bonus ? ` (includes a **${streak}-day streak** bonus!)` : ""} · streak ${streak} 🔥 · you now have ${fmt(b.electrons, "electrons")}`
      + (a.linked ? "" : "\n-# Ask an admin to link your Lichess account so these join the coins you earn from games and tournaments."));
  },

  async link(i, env, ctx) {
    const o = opts(i.data.options);
    return deferred(i, env, ctx, async () => {
      const u = await lichessUser(o.lichess.trim().replace(/^@/, ""));
      if (!u) return { content: `There's no Lichess account called **${esc(o.lichess)}**.` };
      const other = await env.DB.prepare("SELECT discord_id FROM links WHERE lichess = ?").bind(u.id).first();
      if (other && other.discord_id !== o.user) return { content: `**${esc(u.username)}** is already linked to <@${other.discord_id}>. /unlink them first.` };
      const before = await getBalance(env, "d:" + o.user);
      const du = (i.data.resolved && i.data.resolved.users && i.data.resolved.users[o.user]) || {};
      const dm = (i.data.resolved && i.data.resolved.members && i.data.resolved.members[o.user]) || {};
      const dname = dm.nick || du.global_name || du.username || null;
      await env.DB.batch([
        env.DB.prepare("INSERT INTO links (discord_id, lichess, display, linked_at, discord_name) VALUES (?, ?, ?, ?, ?) ON CONFLICT(discord_id) DO UPDATE SET lichess = excluded.lichess, display = excluded.display, linked_at = excluded.linked_at, discord_name = COALESCE(excluded.discord_name, links.discord_name)")
          .bind(o.user, u.id, u.username, Date.now(), dname),
        ...mergeStmts(env, "d:" + o.user, u.id, u.username),
      ]);
      const fl = await applyFloorStmts(env, o.user, u.id, u.username);
      if (fl.stmts.length) await env.DB.batch(fl.stmts);
      const b = await getBalance(env, u.id);
      let moved = before.protons || before.electrons ? ` Their Discord coins were added to it.` : "";
      if (fl.added && (fl.added.protons || fl.added.electrons)) moved += ` Topped up to their old balance (${fl.added.floor.protons} TC / ${fl.added.floor.electrons} SC): ${[fl.added.protons && `+${fl.added.protons} ${SYM.protons}`, fl.added.electrons && `+${fl.added.electrons} ${SYM.electrons}`].filter(Boolean).join(", ")}.`;
      else if (fl.added) moved += ` Already at or above their old balance (${fl.added.floor.protons} TC / ${fl.added.floor.electrons} SC).`;
      return { content: `🔗 <@${o.user}> is now linked to [${esc(u.username)}](https://lichess.org/@/${u.username}) — ${fmt(b.protons, "protons")} · ${fmt(b.electrons, "electrons")}.${moved}` };
    });
  },

  async unlink(i, env) {
    const o = opts(i.data.options);
    const r = await env.DB.prepare("DELETE FROM links WHERE discord_id = ?").bind(o.user).run();
    return reply(r.meta.changes ? `Unlinked <@${o.user}>. The coins stay with the Lichess account.` : `<@${o.user}> wasn't linked.`, true);
  },

  async links(i, env) {
    // plain names, no @mentions, so nobody gets highlighted or pinged
    const [linked, alts] = (await env.DB.batch([
      env.DB.prepare(`SELECT l.discord_id, l.lichess, l.display, COALESCE(l.discord_name, f.name) AS dname FROM links l
        LEFT JOIN floors f ON f.discord_id = l.discord_id ORDER BY l.display COLLATE NOCASE`),
      env.DB.prepare("SELECT alt, main, main_display FROM aliases ORDER BY main, alt"),
    ])).map((r) => r.results);
    const of = {}, mainOf = {};
    for (const a of alts) { (of[a.main] = of[a.main] || []).push(a.alt); mainOf[a.alt] = a.main_display || a.main; }
    const altText = (l) => `${l.length > 1 ? "alts" : "alt"}: ${l.map(esc).join(", ")}`;
    const lines = linked.map((r) => `${esc(r.dname || "member " + r.discord_id)} → **${esc(r.display)}**${of[r.lichess] ? ` (${altText(of[r.lichess])})` : ""}${mainOf[r.lichess] ? ` (alt of ${esc(mainOf[r.lichess])})` : ""}`);
    // alts whose main account has no Discord member linked
    const rest = [...new Set(alts.map((a) => a.main))].filter((m) => !linked.some((r) => r.lichess === m))
      .map((m) => `**${esc(alts.find((a) => a.main === m).main_display || m)}** (${altText(of[m])})`);
    if (!lines.length) lines.push("Nobody yet. Use /link.");
    if (rest.length) lines.push("", "**Alts of accounts with no linked member**", ...rest);
    const total = lines.length; // an embed holds 4,096 characters
    while (lines.join("\n").length > 3900) lines.pop();
    if (lines.length < total) lines.push(`…and ${total - lines.length} more lines`);
    return reply({ embeds: [{ color: 0x5865f2, title: `${linked.length} linked · ${alts.length} alt${alts.length === 1 ? "" : "s"}`, description: lines.join("\n") }] }, true);
  },

  async alt(i, env, ctx) {
    const o = opts(i.data.options);
    if (o.remove) {
      const r = await env.DB.prepare("DELETE FROM aliases WHERE alt = ?").bind(String(o.alt).trim().replace(/^@/, "").toLowerCase()).run();
      return reply(r.meta.changes ? `**${esc(o.alt)}** is no longer an alt. It earns for itself again.` : `**${esc(o.alt)}** wasn't set as an alt.`, true);
    }
    return deferred(i, env, ctx, async () => {
      const [m, a] = await Promise.all([lichessUser(String(o.main).replace(/^@/, "")), lichessUser(String(o.alt).replace(/^@/, ""))]);
      if (!m) return { content: `There's no Lichess account called **${esc(o.main)}**.` };
      if (!a) return { content: `There's no Lichess account called **${esc(o.alt)}**.` };
      if (m.id === a.id) return { content: "Those are the same account." };
      const mainIsAlt = await env.DB.prepare("SELECT main FROM aliases WHERE alt = ?").bind(m.id).first();
      if (mainIsAlt) return { content: `**${esc(m.username)}** is itself an alt of **${esc(mainIsAlt.main)}**. Use that as the main.` };
      const moved = await getBalance(env, a.id);
      await env.DB.batch([
        env.DB.prepare("INSERT OR REPLACE INTO aliases (alt, main, main_display) VALUES (?, ?, ?)").bind(a.id, m.id, m.username),
        env.DB.prepare("UPDATE aliases SET main = ?, main_display = ? WHERE main = ?").bind(m.id, m.username, a.id), // alts of the alt follow
        ...mergeStmts(env, a.id, m.id, m.username, a.username),
      ]);
      const b = await getBalance(env, m.id);
      return { content: `🔀 **${esc(a.username)}** is now an alt of **${esc(m.username)}**. Everything it earns goes to ${esc(m.username)}.` +
        (moved.protons || moved.electrons ? ` Moved its ${fmt(moved.protons, "protons")} · ${fmt(moved.electrons, "electrons")} over.` : "") +
        ` ${esc(m.username)} now has ${fmt(b.protons, "protons")} · ${fmt(b.electrons, "electrons")}.` };
    });
  },

  async exchange(i, env) {
    const o = opts(i.data.options), a = await acctOfMember(env, caller(i));
    const [from, to] = o.swap ? o.swap.split(":") : [o.to === "chips" ? "electrons" : "chips", o.to]; // `to` = the older version of this command
    if (from === "protons") { // one-way, so ask first
      const b = await getBalance(env, a.acct);
      if (b.protons < o.amount) return reply(`You only have ${fmt(b.protons, "protons")}.`, true);
      const btn = (label, style, id) => ({ type: 2, style, label, custom_id: id });
      return reply({ content: `Swap ${fmt(o.amount, "protons")} for ${fmt((o.amount * WORTH.protons) / WORTH[to], to)}?\n**Protons can't be bought back,** and your Proton title may drop.`,
        components: [{ type: 1, components: [btn("Swap them", 3, `px:yes:${to}:${o.amount}`), btn("Cancel", 2, "px:no")] }] }, true);
    }
    const r = await exchange(env, a, from, to, o.amount, "Discord");
    if (r.error) return reply(r.balance ? `You only have ${fmt(r.balance[from], from)}.` : r.error, true);
    return reply(swapText(r, o.amount));
  },

  async rps(i, env) {
    const o = opts(i.data.options);
    const a = await acctOfMember(env, caller(i));
    const r = await playRps(env, a.acct, o.bet, o.pick);
    const b = await getBalance(env, a.acct);
    if (!r) return reply(noChips(b), true);
    const head = r.delta > 0 ? `**You win ${r.delta.toLocaleString("en-US")} ${SYM.chips}!**` : r.delta < 0 ? `**You lose ${(-r.delta).toLocaleString("en-US")} ${SYM.chips}.**` : "**Tie.** Your bet is returned.";
    return reply({ embeds: [{ color: r.delta > 0 ? 0x23a55a : r.delta < 0 ? 0xda373c : 0x80848e, title: "Rock paper scissors",
      description: `<@${caller(i).id}> ${RPS[o.pick]} vs ${RPS[r.bot]} Bot\n${head}\nYou have ${fmt(b.chips, "chips")}.` }] });
  },

  async blackjack(i, env) {
    const me = caller(i), a = await acctOfMember(env, me);
    const open = await activeHand(env, me.id);
    if (open) return reply({ content: "You already have a hand going. Finish this one first:", ...(await handMessage(env, open)) });
    const hand = await dealHand(env, crypto.randomUUID().slice(0, 13), me.id, a.acct, opts(i.data.options).bet);
    if (!hand) return reply(noChips(await getBalance(env, a.acct)), true);
    return reply(await handMessage(env, hand));
  },

  async roulette(i, env, ctx) {
    const o = opts(i.data.options), me = caller(i), num = o.number == null ? null : String(o.number).trim();
    if (!!o.on === (num != null)) return reply("Pick one thing to bet on: either `on` (red, black, odd...) or a `number`. You can bet again for a second pick.", true);
    if (num != null && !WHEEL.includes(num)) return reply("The wheel has 0, 00 and 1 to 36.", true);
    const a = await acctOfMember(env, me), pick = num != null ? "n" + num : o.on;
    const r = await rouletteBet(env, { channel: i.channel_id || "test", token: i.token, user: me.id, acct: a.acct, name: a.display, pick, amount: o.bet });
    if (r.error) return reply(r.error === "chips" ? noChips(await getBalance(env, a.acct)) : r.error, true);
    if (r.opened) return reply(await spinMessage(env, r.spin));
    ctx.waitUntil(updateSpin(env, r.spin));
    return reply(`You're in: ${fmt(o.bet, "chips")} on **${betName(pick)}**. The wheel spins <t:${Math.ceil(r.spin.closes_at / 1000)}:R>.`, true);
  },

  async lottery(i, env) {
    const sub = i.data.options[0], me = caller(i), a = await acctOfMember(env, me), draws = Math.floor(nextDayStart() / 1000);
    if (sub.name === "buy") {
      const count = opts(sub.options).tickets;
      if (!(await buyTickets(env, { acct: a.acct, name: a.display, discordId: me.id }, count))) return reply(noChips(await getBalance(env, a.acct)) + ` Tickets are ${TICKET} each.`, true);
      const n = await lotteryInfo(env, undefined, a.acct);
      return reply(`🎟️ <@${me.id}> bought **${count}** ticket${count === 1 ? "" : "s"} and now has **${n.mine}** of ${n.tickets}. Pot: ${fmt(n.pot, "chips")}. Drawing <t:${draws}:R>.`);
    }
    const safe = (x) => String(x).replace(/[\\*_~`|<>]/g, "\\$&");
    if (sub.name === "stats") {
      const s = await lotteryStats(env), num = (x) => x.toLocaleString("en-US");
      const date = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
      return reply({ embeds: [{ title: "🎟️ Lottery stats", color: 0x5865f2, description: s.draws ? `**${num(s.draws)}** drawing${s.draws === 1 ? "" : "s"} · ${fmt(s.paid, "chips")} won in total · biggest win ${fmt(s.best, "chips")}` : "No drawings yet.",
        fields: s.draws ? [
          { name: "Most won", value: s.top.map((p, k) => `${k + 1}. **${safe(p.name)}**: ${num(p.won)} chips, ${p.wins} win${p.wins === 1 ? "" : "s"}`).join("\n").slice(0, 1024) },
          { name: s.draws > 10 ? "Last 10 lotteries" : "Past lotteries", value: s.past.map((d) => `${date(d.day)}: **${safe(d.name)}** won ${num(d.prize)} (${d.won_with} of ${num(d.tickets)} tickets, ${d.players} player${d.players === 1 ? "" : "s"})`).join("\n").slice(0, 1024) },
        ] : [] }] });
    }
    const [n, who] = await Promise.all([lotteryInfo(env), lotteryPlayers(env)]);
    return reply({ embeds: [{ title: "🎟️ Daily lottery", color: 0x5865f2, description: `${potText(n)}

${playerText(who, n.tickets)}

Drawing <t:${draws}:R>. Buy tickets with \`/lottery buy\` (${TICKET} each).` }] });
  },

  async pay(i, env) {
    const o = opts(i.data.options);
    if (!o.user && !o.lichess) return reply("Pick who to pay: a Discord member (user) or a Lichess username (lichess).", true);
    const me = caller(i);
    const from = await acctOfMember(env, me);
    const to = await target(i, env, null);
    if (!to || to.acct === from.acct) return reply("You can't pay yourself.", true);
    const amount = Math.floor(o.amount);
    const c = o.currency === "electrons" ? "electrons" : "protons";
    // move the Protons in one statement batch; the guard stops overspending even if two /pay run at once
    const ref = "transfer:" + i.id;
    const res = await env.DB.prepare(`UPDATE balances SET ${c} = ${c} - ? WHERE acct = ? AND ${c} >= ?`).bind(amount, from.acct, amount).run();
    if (!res.meta.changes) {
      const b = await getBalance(env, from.acct);
      return reply(`You only have ${fmt(b[c], c)}.`, true);
    }
    const note = o.note ? `: ${String(o.note).slice(0, 100)}` : "";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(from.acct, c, -amount, `paid to ${to.display}${note}`, ref, Date.now()),
      ...creditMany(env, [{ acct: to.acct, display: to.display, currency: c, amount, reason: `from ${from.display}${note}`, ref }]),
    ]);
    const label = to.discordId ? `<@${to.discordId}>` : `**${esc(to.display)}**`;
    const b = await getBalance(env, from.acct);
    return reply(`💸 <@${me.id}> sent ${fmt(amount, c)} to ${label}${o.note ? ` · "${esc(o.note)}"` : ""}. You have ${fmt(b[c], c)} left.`);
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
    if (sub.name === "lottery") {
      await setSetting(env, "lottery_channel", o.channel);
      await croupier(env, "lottery").fetch("https://do/lottery?now=1");
      return reply(`The daily lottery will be announced and drawn in <#${o.channel}>. The opening post is on its way; if it doesn't show up, give the bot permission to view and send messages there.`, true);
    }
    if (sub.name === "income") { await setSetting(env, "income_channel", o.channel); return reply(`Daily chip income will be posted in <#${o.channel}>.`, true); }
    if (sub.name === "prizes") {
      const list = parsePrizes(o.places);
      await setSetting(env, "prizes", o.places.replace(/\s+/g, ""));
      if (o.participation != null) await setSetting(env, "participation", o.participation);
      return reply(`Prizes set: ${summarizePrizes(list)} · everyone else who played: ${o.participation ?? s.participation} ${SYM.protons}`, true);
    }
    if (sub.name === "mode") {
      await setSetting(env, "mode", o.mode);
      return reply(o.mode === "auto" ? "Payouts now happen automatically when a tournament ends." : "Each payout now waits for an admin to press **Approve & pay**.", true);
    }
    if (sub.name === "titles") {
      for (const k of ["protons", "electrons"]) if (o[k] != null) {
        if (!parseLadder(o[k]).length) return reply(`Couldn't read the ${k} ladder. Use amount:name pairs, e.g. 10:Quark,50:Proton`, true);
        await setSetting(env, "titles_" + k, o[k]);
      }
      if (o.on != null) await setSetting(env, "titles_on", o.on ? "1" : "0");
    }
    if (sub.name === "electrons" || sub.name === "sources") {
      const map = { lichess: "src_lichess", site: "src_site", only_tc: "only_tc", summary_channel: "electron_channel" };
      for (const [k, v] of Object.entries(o)) await setSetting(env, map[k] || k, typeof v === "boolean" ? (v ? "1" : "0") : v);
    }
    const s2 = await getSettings(env), y = new Date().getUTCFullYear();
    const { printedInYear } = await import("./payouts.js");
    const [a, b] = await Promise.all([printedInYear(env, y), printedInYear(env, y + 1)]);
    return reply(settingsText(s2) + `\nPrinted: ${y} **${a.toLocaleString("en-US")}** · ${y + 1} **${b.toLocaleString("en-US")}** Protons`, true);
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
    `Lottery channel: ${s.lottery_channel ? `<#${s.lottery_channel}>` : "*not set: /config lottery*"}`,
    `Chip income channel: ${s.income_channel ? `<#${s.income_channel}>` : "*not set: /config income*"}`,
    `Payout mode: **${s.mode}**`,
    `Default prize table (${SYM.protons}): ${summarizePrizes(parsePrizes(s.prizes))}${Number(s.participation) ? ` · played but unplaced: ${s.participation}` : ""}`,
    `Tracking: Lichess team ${s.src_lichess === "1" ? "✅" : "❌"} · atomicchesstheory.com ${s.src_site === "1" ? "✅" : "❌"} · min ${s.min_players} players`,
    `Electrons: /daily ${s.daily}${Number(s.streak_bonus) ? ` (+${s.streak_bonus} every 7th day in a row)` : ""} · atomicchesstheory.com games: win ${s.win}, draw ${s.draw}, loss ${s.loss}, up to ${s.game_cap}/day · ${Number(s.chat_per) ? `1 per ${s.chat_per} Discord messages${Number(s.chat_cap) ? ` (up to ${s.chat_cap}/day)` : ""}` : "chat: off"}`,
    `Tournaments: ${s.only_tc === "1" ? `only ones with TC prizes in the description (1 TC = 1 ${SYM.protons})` : "all (TC prizes when listed, otherwise the default table)"}`,
    `Titles: ${s.titles_on === "1" ? "on" : "off"} · Protons ${parseLadder(s.titles_protons).map((t) => `${t.at} ${t.name}`).join(", ")} · Electrons ${parseLadder(s.titles_electrons).map((t) => `${t.at} ${t.name}`).join(", ")}`,
    `Yearly Proton limit: ${Number(s.proton_cap) ? Number(s.proton_cap).toLocaleString("en-US") : "none"}`,
    s.installed_at ? `Tracking tournaments that ended after <t:${Math.floor(Number(s.installed_at) / 1000)}:f>` : "",
  ].filter(Boolean).join("\n");
}

// Who a command is about: the "user" option (Discord member), the "lichess" option
// (any Lichess name, linked or not), or the fallback member.
async function target(i, env, fallback) {
  const o = opts(i.data.options);
  if (o.lichess) {
    const name = String(o.lichess).trim().replace(/^@/, "");
    const id = name.toLowerCase();
    const link = await env.DB.prepare("SELECT discord_id, display FROM links WHERE lichess = ?").bind(id).first();
    return { acct: id, display: link ? link.display : name, discordId: link ? link.discord_id : null };
  }
  const user = o.user ? (i.data.resolved && i.data.resolved.users && i.data.resolved.users[o.user]) || { id: o.user } : fallback;
  if (!user) return null;
  const a = await acctOfMember(env, user);
  return { acct: a.acct, display: a.display, discordId: user.id };
}

async function adjust(i, env, sign) {
  const o = opts(i.data.options);
  if (!o.user && !o.lichess) return reply("Pick a member (user) or type a Lichess name (lichess).", true);
  const who = await target(i, env, null);
  const label = who.discordId ? `<@${who.discordId}>` : `**${esc(who.display)}**`;
  let amount = o.amount;
  if (sign < 0) {
    const b = await getBalance(env, who.acct);
    amount = Math.min(amount, b[o.currency]);
    if (!amount) return reply(`${label} has no ${NAME[o.currency]} to take.`, true);
  }
  const me = caller(i);
  await env.DB.batch(creditMany(env, [{ acct: who.acct, display: who.display, currency: o.currency, amount: sign * amount,
    reason: `${sign > 0 ? "given" : "taken"} by ${me.global_name || me.username}${o.reason ? ": " + o.reason : ""}`, ref: "admin" }]));
  const b = await getBalance(env, who.acct);
  return reply(`${sign > 0 ? "Gave" : "Took"} ${amount} ${SYM[o.currency]} ${sign > 0 ? "to" : "from"} ${label}${o.reason ? ` (${esc(o.reason)})` : ""}. They now have ${fmt(b[o.currency], o.currency)}.`);
}

const noChips = (b) => `You only have ${fmt(b.chips, "chips")}. Get more with \`/exchange\` (1 ${SYM.electrons} = ${RATE} ${SYM.chips}, 1 ${SYM.protons} = ${WORTH.protons} ${SYM.chips}).`;

const BJ_RESULT = {
  blackjack: "Blackjack!", win: "You win!", dealer_bust: "Dealer busts, you win!",
  push: "Push. Your bet is returned.", lose: "Dealer wins.", bust: "Bust!", dealer_blackjack: "Dealer has blackjack.",
};
async function handMessage(env, h) {
  const live = h.status === "active";
  const show = (cards) => cards.map((c) => `\`${c}\``).join(" ");
  const b = await getBalance(env, h.acct);
  const net = h.payout - h.stake;
  const outcome = live ? "" : `\n\n**${BJ_RESULT[h.result]}** ${net > 0 ? `+${net.toLocaleString("en-US")} ${SYM.chips}.` : net < 0 ? `-${(-net).toLocaleString("en-US")} ${SYM.chips}.` : ""}\nYou have ${fmt(b.chips, "chips")}.`;
  const btn = (action, label, style, disabled = false) => ({ type: 2, style, label, custom_id: `bj:${action}:${h.id}:${h.step}`, disabled });
  return {
    embeds: [{
      title: `Blackjack · bet ${h.stake.toLocaleString("en-US")} ${SYM.chips}`,
      color: live ? 0x5865f2 : net > 0 ? 0x23a55a : net < 0 ? 0xda373c : 0x80848e,
      description: `<@${h.discord_id}>: ${show(h.player)} (**${handValue(h.player).total}**)\nDealer: ${live ? `${show(h.dealer.slice(0, 1))} \`??\`` : `${show(h.dealer)} (**${handValue(h.dealer).total}**)`}${outcome}`,
    }],
    components: live ? [{ type: 1, components: [
      btn("hit", "Hit", 1), btn("stand", "Stand", 2),
      ...(h.player.length === 2 ? [btn("double", "Double", 2, b.chips < h.stake)] : []),
    ] }] : [],
  };
}

function swapText(r, asked) {
  const kept = r.spent < asked ? `\n-# ${SYM.chips} convert in ${RATE}s, so the extra ${asked - r.spent} stayed with you.` : "";
  return `🔄 ${fmt(r.spent, r.from)} → ${fmt(r.got, r.to)}. You now have ${r.from === "protons" ? fmt(r.balance.protons, "protons") + ", " : ""}${fmt(r.balance.electrons, "electrons")} and ${fmt(r.balance.chips, "chips")}.${kept}`;
}

// The Yes / Cancel buttons on a Proton swap (only the person who asked can see them).
async function protonButton(i, env, [answer, to, amount]) {
  const done = (content) => ({ type: RESPONSE.UPDATE, data: { content, components: [] } });
  if (answer !== "yes") return done("Cancelled. Your Protons are safe.");
  const r = await exchange(env, await acctOfMember(env, caller(i)), "protons", to, Number(amount), "Discord");
  return done(r.error ? (r.balance ? `You only have ${fmt(r.balance.protons, "protons")}.` : r.error) : swapText(r, r.spent));
}

async function blackjackButton(i, env, [action, id, step]) {
  const hand = await getHand(env, id);
  if (!hand) return reply("That hand no longer exists.", true);
  if (hand.discord_id !== caller(i).id) return reply("That's not your hand. Start your own with `/blackjack`.", true);
  // an old copy of the message, or a double-click: just show where the hand really is
  if (hand.status !== "active" || String(hand.step) !== step || !["hit", "stand", "double"].includes(action)) return { type: RESPONSE.UPDATE, data: await handMessage(env, hand) };
  const r = await actHand(env, hand, action);
  if (r.error) return reply(r.error, true);
  return { type: RESPONSE.UPDATE, data: await handMessage(env, r.hand) };
}

// One page of the leaderboard, with ◀ ▶ buttons anyone can press.
const PER_PAGE = 15;
async function leaderboardMessage(env, c, page) {
  if (c !== "protons" && c !== "electrons") c = "protons";
  const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM balances WHERE ${c} > 0 AND acct NOT LIKE 'd:%'`).first();
  const pages = Math.max(1, Math.ceil(n / PER_PAGE));
  page = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  const { results } = await env.DB.prepare(`SELECT b.acct, b.display, b.${c} AS v, l.discord_id FROM balances b LEFT JOIN links l ON l.lichess = b.acct
    WHERE b.${c} > 0 AND b.acct NOT LIKE 'd:%' ORDER BY b.${c} DESC, b.acct LIMIT ? OFFSET ?`).bind(PER_PAGE, (page - 1) * PER_PAGE).all();
  const medal = ["🥇", "🥈", "🥉"];
  const lines = results.map((r, k) => { const rank = (page - 1) * PER_PAGE + k + 1;
    return `${medal[rank - 1] || `\`${String(rank).padStart(2)}.\``} **${esc(r.display || r.acct)}**${r.discord_id ? ` <@${r.discord_id}>` : ""} — ${fmt(r.v, c)}`; });
  return {
    embeds: [{ title: `${NAME[c]} leaderboard`, url: `${env.SITE_URL}/currencies.html#${c}`, color: c === "protons" ? 0xf0b232 : 0x5865f2,
      description: lines.join("\n") || `Nobody has any ${NAME[c]} yet.`,
      footer: { text: `Page ${page} of ${pages} · ${n} player${n === 1 ? "" : "s"}` } }],
    components: pages > 1 ? [{ type: 1, components: [
      { type: 2, style: 2, label: "◀", custom_id: `lb:${c}:${page - 1}`, disabled: page <= 1 },
      { type: 2, style: 2, label: `${page} / ${pages}`, custom_id: `lbx:${c}`, disabled: true },
      { type: 2, style: 2, label: "▶", custom_id: `lb:${c}:${page + 1}`, disabled: page >= pages },
    ] }] : [],
  };
}

async function button(i, env) {
  const [action, ...rest] = i.data.custom_id.split(":");
  const id = rest.join(":");
  if (action === "px") return protonButton(i, env, rest);
  if (action === "bj") return blackjackButton(i, env, rest); // only the player whose hand it is
  if (action === "lb") return { type: RESPONSE.UPDATE, data: await leaderboardMessage(env, rest[0], Number(rest[1])) }; // anyone can page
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
