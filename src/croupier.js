// Roulette and the daily lottery. The money side is plain database code; Croupier (a
// Durable Object) is the clock that closes the betting window, runs the drawing on time
// and animates the messages.

import { api } from "./discord.js";
import { getSettings, getBalance, dayKey, dayStart, nextDayStart, fmt } from "./db.js";
import { randInt } from "./chips.js";

const esc = (s) => String(s).replace(/([*_`~|\\])/g, "\\$1");
const n = (x) => Number(x).toLocaleString("en-US");
const wait = (env, ms) => new Promise((r) => setTimeout(r, env.DRY_RUN ? 5 : ms));
export const croupier = (env, name) => env.CROUPIER.get(env.CROUPIER.idFromName(name));

// ---- roulette: American wheel (0 and 00), everyone in the channel bets on the same spin -----

export const WINDOW_MS = 30000, ROULETTE_MAX = 500;
export const WHEEL = ["0", "00", ...Array.from({ length: 36 }, (_, i) => String(i + 1))];
const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
export const BETS = { red: "🔴 Red", black: "⚫ Black", odd: "Odd", even: "Even", low: "1-18", high: "19-36", d1: "1st dozen", d2: "2nd dozen", d3: "3rd dozen" };
export const pocket = (r) => `${r === "0" || r === "00" ? "🟢" : RED.has(Number(r)) ? "🔴" : "⚫"} ${r}`;
export const betName = (pick) => BETS[pick] || pocket(pick.slice(1));

// What a pick returns on result r, as a multiple of the bet (0 = lost). Straight up pays 35:1.
export function rouletteReturn(pick, r) {
  if (pick[0] === "n") return pick.slice(1) === r ? 36 : 0;
  const v = Number(r);
  if (!v) return 0; // 0 and 00 lose every outside bet
  const win = { red: RED.has(v), black: !RED.has(v), odd: v % 2 === 1, even: v % 2 === 0, low: v <= 18, high: v > 18, d1: v <= 12, d2: v > 12 && v <= 24, d3: v > 24 }[pick];
  return win ? (pick[0] === "d" ? 3 : 2) : 0;
}

const spinBets = async (env, id) => (await env.DB.prepare("SELECT * FROM roulette_bets WHERE spin_id = ? ORDER BY id").bind(id).all()).results;

// Place a bet, opening a new spin if the channel has none. Returns { spin, opened } or { error }.
export async function rouletteBet(env, { channel, token, user, acct, name, pick, amount }) {
  const now = Date.now();
  let spin = await env.DB.prepare("SELECT * FROM roulette_spins WHERE channel = ? AND status = 'open'").bind(channel).first();
  if (spin && spin.closes_at <= now + 300) {
    if (now - spin.closes_at > 30000) await croupier(env, "spin:" + spin.id).fetch("https://do/spin?at=" + (now + 100) + "&id=" + spin.id); // it got stuck: finish it now
    return { error: "The wheel is already spinning. Bet on the next one in a few seconds." };
  }
  const opened = !spin;
  if (opened) {
    if ((await getBalance(env, acct)).chips < amount) return { error: "chips" };
    spin = { id: crypto.randomUUID(), channel, token, closes_at: now + (env.DRY_RUN ? 2500 : WINDOW_MS) };
    const made = await env.DB.prepare("INSERT OR IGNORE INTO roulette_spins (id, channel, token, status, closes_at) VALUES (?, ?, ?, 'open', ?)").bind(spin.id, channel, token, spin.closes_at).run();
    if (!made.meta.changes) return rouletteBet(env, { channel, token, user, acct, name, pick, amount }); // someone else opened one at the same instant: join it
    await croupier(env, "spin:" + spin.id).fetch("https://do/spin?at=" + spin.closes_at + "&id=" + spin.id);
  }
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE balances SET chips = chips - ? WHERE acct = ? AND chips >= ?
      AND EXISTS (SELECT 1 FROM roulette_spins WHERE id = ? AND status = 'open' AND closes_at > ?)`).bind(amount, acct, amount, spin.id, now),
    env.DB.prepare("INSERT INTO roulette_bets (spin_id, discord_id, acct, name, pick, amount, payout) SELECT ?, ?, ?, ?, ?, ?, 0 WHERE changes() = 1")
      .bind(spin.id, user, acct, name, pick, amount),
  ]);
  return res[1].meta.changes ? { spin, opened } : { error: "chips" };
}

// Spin once and pay everyone in one transaction. Safe to call again after a crash.
export async function settleSpin(env, id) {
  await env.DB.prepare("UPDATE roulette_spins SET status = 'closing', result = ? WHERE id = ? AND status = 'open'").bind(WHEEL[randInt(WHEEL.length)], id).run();
  const spin = await env.DB.prepare("SELECT * FROM roulette_spins WHERE id = ?").bind(id).first();
  if (!spin || spin.status !== "closing") return spin;
  const r = spin.result, now = Date.now();
  const pays = (m) => ["red", "black", "odd", "even", "low", "high", "d1", "d2", "d3", "n" + r].filter((p) => rouletteReturn(p, r) === m);
  const list = (m) => pays(m).map((p) => `'${p}'`).join(",") || "''";
  const open = "EXISTS (SELECT 1 FROM roulette_spins WHERE id = ? AND status = 'closing')";
  await env.DB.batch([
    env.DB.prepare(`UPDATE roulette_bets SET payout = amount * CASE WHEN pick IN (${list(2)}) THEN 2 WHEN pick IN (${list(3)}) THEN 3 WHEN pick IN (${list(36)}) THEN 36 ELSE 0 END WHERE spin_id = ?`).bind(id),
    env.DB.prepare(`UPDATE balances SET chips = chips + (SELECT SUM(payout) FROM roulette_bets WHERE spin_id = ? AND acct = balances.acct)
      WHERE acct IN (SELECT acct FROM roulette_bets WHERE spin_id = ?) AND ${open}`).bind(id, id, id),
    env.DB.prepare(`INSERT INTO ledger (acct, currency, amount, reason, ref, at) SELECT acct, 'chips', SUM(payout) - SUM(amount), 'roulette', ?, ? FROM roulette_bets
      WHERE spin_id = ? AND ${open} GROUP BY acct HAVING SUM(payout) <> SUM(amount)`).bind("roulette:" + id, now, id, id),
    env.DB.prepare("UPDATE roulette_spins SET status = 'done' WHERE id = ? AND status = 'closing'").bind(id),
  ]);
  return env.DB.prepare("SELECT * FROM roulette_spins WHERE id = ?").bind(id).first();
}

export async function spinMessage(env, spin, state = "open", ball = "") {
  const bets = await spinBets(env, spin.id);
  const total = bets.reduce((a, b) => a + b.amount, 0);
  const line = (b) => `<@${b.discord_id}> ${n(b.amount)} on **${betName(b.pick)}**${state === "done" ? (b.payout ? ` → **won ${n(b.payout - b.amount)}** ✅` : " → lost") : ""}`;
  const shown = bets.slice(0, 30).map(line).join("\n") + (bets.length > 30 ? `\n…and ${bets.length - 30} more` : "");
  const head = state === "open" ? `Bets close <t:${Math.ceil(spin.closes_at / 1000)}:R>. Join with \`/roulette\`.`
    : state === "spinning" ? `No more bets. The wheel is spinning…\n# ${ball}` : `# ${pocket(spin.result)}`;
  return { embeds: [{ title: "🎡 Roulette", color: state === "open" ? 0x5865f2 : state === "spinning" ? 0xf0b232 : 0x23a55a, description: `${head}\n\n${shown}`.slice(0, 4000), footer: { text: `${bets.length} bet${bets.length === 1 ? "" : "s"} · ${n(total)} chips on the table` } }] };
}

const API = "https://discord.com/api/v10";
// Messages tied to the command that opened the spin (no channel permissions needed).
async function hook(env, method, token, path, body) {
  if (env.DRY_RUN) { console.log(`[dry] hook ${method} ${path} ${JSON.stringify(body).slice(0, 1500)}`); return { id: "dry" }; }
  const r = await fetch(`${API}/webhooks/${env.APP_ID}/${token}${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ allowed_mentions: { parse: [] }, ...body }) });
  return r.ok ? r.json().catch(() => ({})) : null;
}
export const updateSpin = async (env, spin) => hook(env, "PATCH", spin.token, "/messages/@original", await spinMessage(env, spin));

async function runSpin(env, id) {
  await getSettings(env); // loads the chip emoji
  const spin = await settleSpin(env, id); // money first; the animation is just for show
  if (!spin) return;
  if (!(await spinBets(env, id)).length) return;
  const step = async (state, ball) => hook(env, "PATCH", spin.token, "/messages/@original", await spinMessage(env, spin, state, ball));
  for (const gap of [900, 1100, 1400, 1800]) { await step("spinning", pocket(WHEEL[randInt(WHEEL.length)])); await wait(env, gap); }
  await step("done");
}

// ---- daily lottery ---------------------------------------------------------------------------
// Tickets go on sale at midnight Central and one ticket is drawn at the next midnight.
// The winner takes the pot minus a 3% rake (rounded down), and a free ticket for the next day.
// If only one person entered there's no rake.

export const TICKET = 5, MAX_TICKETS = 500, LOSS_SHARE = 0.01, RAKE = 0.03;
export const lotteryPrize = (pot, players) => pot - (players > 1 ? Math.floor(pot * RAKE + 1e-9) : 0);

// A day's pot: every ticket bought, plus 1% of the chips lost that day in the four games
// against the house. Losses come from the ledger, so the pot can always be recounted.
export async function lotteryInfo(env, day = dayKey(), acct = null) {
  const from = dayStart(Date.parse(day + "T18:00:00Z")), to = nextDayStart(from);
  const [t, l] = await env.DB.batch([
    env.DB.prepare(`SELECT COALESCE(SUM(tickets), 0) AS tickets, COUNT(DISTINCT acct) AS players, COALESCE(SUM(CASE WHEN acct = ? THEN tickets END), 0) AS mine
      FROM lottery_tickets WHERE day = ?`).bind(acct, day),
    env.DB.prepare(`SELECT COALESCE(SUM(-amount), 0) AS lost FROM ledger WHERE currency = 'chips' AND amount < 0
      AND reason IN ('roulette', 'blackjack', 'Minefield', 'Chain Reaction') AND at >= ? AND at < ?`).bind(from, to),
  ]);
  const r = t.results[0], { lost } = l.results[0], bonus = Math.floor(lost * LOSS_SHARE + 1e-9), sold = r.tickets * TICKET;
  return { ...r, sold, lost, bonus, pot: sold + bonus, prize: lotteryPrize(sold + bonus, r.players) };
}
// The pot in words, the same everywhere.
export const potText = (i) => `Pot: ${fmt(i.pot, "chips")}
Tickets: **${n(i.sold)}** (${n(i.tickets)} from ${n(i.players)} player${i.players === 1 ? "" : "s"})
Bets: **${n(i.bonus)}** (1% of the ${n(i.lost)} chips lost today in roulette, blackjack, Minefield and Chain Reaction)${i.players > 1 ? `\nWinner gets: **${n(i.prize)}** after the 3% rake` : ""}`;

export async function buyTickets(env, { acct, name, discordId }, count) {
  const now = Date.now(), cost = count * TICKET, day = dayKey(now);
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE balances SET chips = chips - ? WHERE acct = ? AND chips >= ?").bind(cost, acct, cost),
    env.DB.prepare("INSERT INTO lottery_tickets (day, acct, name, discord_id, tickets, at) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1").bind(day, acct, name, discordId, count, now),
    env.DB.prepare("INSERT INTO ledger (acct, currency, amount, reason, ref, at) SELECT ?, 'chips', ?, 'lottery tickets', ?, ? WHERE changes() = 1").bind(acct, -cost, "lottery:" + day, now),
  ]);
  return res[1].meta.changes === 1;
}

// Everyone in, with their tickets and chance: the same list in /lottery info and the channel.
export const playerText = (who, tickets) => "**Players**\n" + (who.slice(0, 40).map((p) => `${String(p.name).replace(/[\\*_~`|<>]/g, "\\$&")}: **${n(p.tickets)}** ticket${p.tickets === 1 ? "" : "s"}, **${Math.round((1000 * p.tickets) / tickets) / 10}%** chance`).join("\n")
  + (who.length > 40 ? `\nand ${who.length - 40} more` : "") || "No tickets sold yet today.");

// Past draws and who has won the most.
export async function lotteryStats(env) {
  const [all, past, top] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS draws, COALESCE(SUM(prize), 0) AS paid, COALESCE(MAX(prize), 0) AS best FROM lottery_draws"),
    env.DB.prepare("SELECT d.day, d.prize, d.players, d.tickets, d.won_with, COALESCE(b.display, d.name) AS name FROM lottery_draws d LEFT JOIN balances b ON b.acct = d.acct ORDER BY d.day DESC LIMIT 10"),
    env.DB.prepare("SELECT COALESCE(b.display, MAX(d.name)) AS name, SUM(d.prize) AS won, COUNT(*) AS wins FROM lottery_draws d LEFT JOIN balances b ON b.acct = d.acct GROUP BY d.acct ORDER BY won DESC, wins DESC LIMIT 10"),
  ]);
  return { ...all.results[0], past: past.results, top: top.results };
}

// Everyone holding tickets, most first.
export const lotteryPlayers = async (env, day = dayKey()) =>
  (await env.DB.prepare("SELECT MAX(name) AS name, SUM(tickets) AS tickets FROM lottery_tickets WHERE day = ? GROUP BY acct ORDER BY tickets DESC, name").bind(day).all()).results;

// Draw one finished day. The day is the primary key, so it can only ever be paid once.
export async function drawDay(env, day) {
  const { results } = await env.DB.prepare("SELECT acct, MAX(name) AS name, MAX(discord_id) AS discord_id, SUM(tickets) AS tickets FROM lottery_tickets WHERE day = ? GROUP BY acct ORDER BY acct").bind(day).all();
  const tickets = results.reduce((a, r) => a + r.tickets, 0);
  if (!tickets) return null;
  let k = randInt(tickets), win = results[0];
  for (const r of results) { if (k < r.tickets) { win = r; break; } k -= r.tickets; }
  const { pot, prize } = await lotteryInfo(env, day), now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO lottery_draws (day, acct, name, discord_id, won_with, tickets, players, pot, prize, posted, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)")
      .bind(day, win.acct, win.name, win.discord_id, win.tickets, tickets, results.length, pot, prize, now), // fails (and pays nothing) if this day was already drawn
    env.DB.prepare("INSERT INTO balances (acct, display, chips) VALUES (?, ?, ?) ON CONFLICT(acct) DO UPDATE SET chips = chips + excluded.chips").bind(win.acct, win.name, prize),
    env.DB.prepare("INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES (?, 'chips', ?, 'won the lottery', ?, ?)").bind(win.acct, prize, "lottery:" + day, now),
    // the winner starts the new day with a free ticket (the house puts its chips in the pot). Not for a
    // lone player, or one free ticket would keep winning itself another every day.
    ...(results.length > 1 ? [env.DB.prepare("INSERT INTO lottery_tickets (day, acct, name, discord_id, tickets, at) VALUES (?, ?, ?, ?, 1, ?)").bind(dayKey(now), win.acct, win.name, win.discord_id, now)] : []),
  ]);
  return true;
}

const stamp = (ms, f) => `<t:${Math.floor(ms / 1000)}:${f}>`;
const embed = (title, description, color) => ({ allowed_mentions: { parse: [] }, embeds: [{ title, description, color }] });

async function postDraw(env, ch, d) {
  const { results: names } = await env.DB.prepare("SELECT DISTINCT name FROM lottery_tickets WHERE day = ? LIMIT 40").bind(d.day).all();
  const head = `**${n(d.tickets)}** ticket${d.tickets === 1 ? "" : "s"} from **${d.players}** player${d.players === 1 ? "" : "s"} · pot ${fmt(d.pot, "chips")}${d.pot > d.tickets * TICKET ? ` (**${n(d.pot - d.tickets * TICKET)}** from bets)` : ""}`;
  const msg = await api(env, "POST", `/channels/${ch}/messages`, embed("🎟️ Lottery drawing", `${head}\n\nDrawing in **3**…`, 0xf0b232));
  const edit = (title, text, color) => api(env, "PATCH", `/channels/${ch}/messages/${msg.id}`, embed(title, text, color));
  try { // the countdown and spinning names are for show, so a hiccup here doesn't matter
    for (const c of [2, 1]) { await wait(env, 1200); await edit("🎟️ Lottery drawing", `${head}\n\nDrawing in **${c}**…`, 0xf0b232); }
    for (const gap of [900, 1100, 1300, 1600, 2000]) { await wait(env, gap); await edit("🎟️ Lottery drawing", `${head}\n\n🎰 **${esc(names[randInt(names.length)].name)}**`, 0xf0b232); }
    await wait(env, 2200);
  } catch (e) { console.error("lottery animation", e.message); }
  const odds = (100 * d.won_with) / d.tickets, rake = d.pot - d.prize;
  await edit("🎉 Lottery winner", `${head}\n\n🏆 **${esc(d.name)}**${d.discord_id ? ` <@${d.discord_id}>` : ""} wins ${fmt(d.prize, "chips")}!\n-# ${n(d.won_with)} ticket${d.won_with === 1 ? "" : "s"}, a ${odds < 1 ? odds.toFixed(1) : Math.round(odds)}% chance${rake ? ` · 3% rake: ${n(rake)}` : ""}${d.players > 1 ? "\n🎟️ Plus a free ticket for the next lottery" : ""}`, 0x23a55a);
}

// Pot updates go out every 6 hours, then 30 and 5 minutes before the drawing.
export const updateTimes = (now) => { const a = dayStart(now), z = nextDayStart(now); return [a + 6 * 3600e3, a + 12 * 3600e3, a + 18 * 3600e3, z - 30 * 60e3, z - 5 * 60e3]; };
const RULES = 2; // goes up when the rules change: the channel gets one message about it

// Do whatever is due, and return when to wake up next.
async function lotteryTick(env, storage, now = Date.now()) {
  const s = await getSettings(env), ch = s.lottery_channel, today = dayKey(now), next = nextDayStart(now);
  let retry = false;
  const { results: due } = await env.DB.prepare("SELECT DISTINCT day FROM lottery_tickets WHERE day < ? AND day NOT IN (SELECT day FROM lottery_draws)").bind(today).all();
  for (const { day } of due) try { await drawDay(env, day); } catch (e) { console.error("draw " + day, e); retry = true; }
  if (ch) {
    const say = async (what, fn) => { try { await fn(); return true; } catch (e) { console.error(what, e.message); await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('lottery_error', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(e.message.slice(0, 300)).run(); retry = true; return false; } };
    const { results: draws } = await env.DB.prepare("SELECT * FROM lottery_draws WHERE posted = 0 ORDER BY day").all();
    for (const d of draws) if (now - d.at > 864e5 || (await say("lottery result", () => postDraw(env, ch, d)))) await env.DB.prepare("UPDATE lottery_draws SET posted = 1 WHERE day = ?").bind(d.day).run();
    const times = updateTimes(now), due = times.filter((t) => t <= now).length; // how many updates should be out by now
    const rules = `- **1% of all chips lost** that day in roulette, blackjack, Minefield and Chain Reaction is added to the pot.
- The rake is **3%** of the pot, the same as the house edge in Chain Reaction and Minefield. The winner gets the rest.
- The winner also gets a free ticket for the next day.
- The pot is posted here every 6 hours, and 30 and 5 minutes before the drawing.`;
    const isOpen = (await storage.get("opened")) === today + ch;
    if (isOpen && (await storage.get("rules")) !== RULES && (await say("lottery rules", async () => {
      await api(env, "POST", `/channels/${ch}/messages`, embed("📢 New lottery rules, starting with today's drawing", `${rules}\n\n${potText(await lotteryInfo(env, today))}\n\nTickets are still ${fmt(TICKET, "chips")} each: \`/lottery buy\`. See who's in with \`/lottery info\` and past winners with \`/lottery stats\`.\nDrawing ${stamp(next, "R")} (${stamp(next, "t")}).`, 0x5865f2));
    }))) { await storage.put("rules", RULES); await storage.put("updates", today + ":" + due); }
    if (!isOpen && (await say("lottery open", async () => {
      await api(env, "POST", `/channels/${ch}/messages`, embed("🎟️ The daily lottery is open", `Tickets are ${fmt(TICKET, "chips")} each: \`/lottery buy\`. One ticket wins, so more tickets means better odds.\n${rules}\n\n${potText(await lotteryInfo(env, today))}\n\nDrawing ${stamp(next, "R")} (${stamp(next, "t")}).`, 0x5865f2));
    }))) { await storage.put("opened", today + ch); await storage.put("rules", RULES); await storage.put("updates", today + ":" + due); }
    const [day, sent] = String((await storage.get("updates")) || "").split(":");
    if (due > (day === today ? Number(sent) : 0) && (await say("lottery update", async () => { // only the latest one, if some were missed
      const i = await lotteryInfo(env, today), who = await lotteryPlayers(env, today), mins = { 4: 30, 5: 5 }[due];
      await api(env, "POST", `/channels/${ch}/messages`, embed(mins ? `⏰ Lottery closes in ${mins} minutes` : "🎟️ Lottery pot update", `${potText(i)}\n\n${playerText(who, i.tickets)}\n\n${mins ? "Last chance" : "Buy tickets"}: \`/lottery buy\`\nDrawing ${stamp(next, "R")}.`, mins ? 0xf0b232 : 0x5865f2));
    }))) await storage.put("updates", today + ":" + due);
  }
  const wake = updateTimes(now).find((t) => t > now) || next + 2000, t = now;
  return retry ? Math.min(wake, t + 5 * 60000) : wake;
}

export class Croupier {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/spin") { await this.ctx.storage.put("spin", url.searchParams.get("id")); await this.ctx.storage.setAlarm(Number(url.searchParams.get("at"))); }
    else if (url.pathname === "/lottery") { // called every 10 minutes by the bot, and when the channel changes
      const ch = url.searchParams.get("ch"), moved = ch && ch !== (await this.ctx.storage.get("channel"));
      if (moved) await this.ctx.storage.put("channel", ch); // new channel: post the opening there right away
      if (this.env.DRY_RUN && url.searchParams.get("old")) await this.ctx.storage.delete(["rules", "clock", "updates"]); // local tests only: as before the rules changed
      const fresh = (await this.ctx.storage.get("clock")) !== RULES; // the timetable changed: don't sleep until the old alarm
      if (fresh) await this.ctx.storage.put("clock", RULES);
      if (this.env.DRY_RUN && url.searchParams.get("t")) await this.ctx.storage.put("testnow", Number(url.searchParams.get("t"))); // local tests only
      if (moved || fresh || url.searchParams.get("now") || !(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 100);
    }
    return new Response("ok");
  }
  async alarm() {
    const spin = await this.ctx.storage.get("spin");
    if (spin) { await runSpin(this.env, spin); await this.ctx.storage.deleteAll(); return; }
    let wake = Date.now() + 5 * 60000;
    try { 
      const t = this.env.DRY_RUN ? await this.ctx.storage.get("testnow") : undefined;
      if (t) await this.ctx.storage.delete("testnow");
      wake = await lotteryTick(this.env, this.ctx.storage, t);
    } catch (e) { console.error("lottery", e); }
    await this.ctx.storage.setAlarm(wake);
  }
}
