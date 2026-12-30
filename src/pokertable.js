// One live poker table (a Cloudflare Durable Object): holds the hand, the clock and the
// players' connections. The rules live in poker.js. Chips leave a balance when someone sits
// down and come back when they get up; both moves are recorded under a unique id
// (chip_moves), so a crash or retry can never pay twice or lose a stack.

import { newTable, newSeat, startHand, act, foldOut, viewOf, canDeal, showCards, clearLast, stakes, SEATS } from "./poker.js";
import { readSession } from "./session.js";
import { getBalance } from "./db.js";
import { recordHand } from "./bets.js";
import { EMOTES, Limits, sendAll, tidy, addMessage, SLOW } from "./room.js";

export const TABLES = [1, 2, 3];
const TURN_MS = 30000, AWAY_MS = 180000, LAST_MS = 60000; // a finished hand stays up for a minute if no new one starts

// Move chips between a balance and a table exactly once per id. Returns true if it happened now.
export async function moveChips(env, id, acct, amount, reason) {
  const main = "COALESCE((SELECT main FROM aliases WHERE alt = ?), ?)";
  const now = Date.now();
  const res = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO chip_moves (id, acct, amount, at) SELECT ?, ?, ?, ?
      WHERE ? >= 0 OR EXISTS (SELECT 1 FROM balances WHERE acct = ${main} AND chips >= ?)`).bind(id, acct, amount, now, amount, acct, acct, -amount),
    env.DB.prepare(`INSERT INTO balances (acct, chips) SELECT ${main}, ? WHERE changes() = 1
      ON CONFLICT(acct) DO UPDATE SET chips = chips + excluded.chips`).bind(acct, acct, amount),
    env.DB.prepare(`INSERT INTO ledger (acct, currency, amount, reason, ref, at) SELECT ${main}, 'chips', ?, ?, ?, ? WHERE changes() = 1`).bind(acct, acct, amount, reason, "poker:" + id, now),
  ]);
  return res[0].meta.changes === 1;
}

export class PokerTable {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.limits = new Limits();
    this.speed = env.DRY_RUN ? Number(env.POKER_SPEED || 0.1) : 1; // local tests run on a faster clock
    ctx.blockConcurrencyWhile(async () => {
      this.t = (await ctx.storage.get("t")) || newTable();
      this.chat = (await ctx.storage.get("chat")) || [];
      this.m = (await ctx.storage.get("m")) || { deadline: 0, forTurn: -1, nextAt: 0, owed: {}, buys: {} };
      // a buy-in that was cut off mid-way: if the chips were taken, give them back
      for (const [id, b] of Object.entries(this.m.buys)) {
        if (await env.DB.prepare("SELECT 1 FROM chip_moves WHERE id = ?").bind(id).first()) this.m.owed[id + ":back"] = { acct: b.acct, amount: b.amount };
        delete this.m.buys[id];
      }
    });
  }

  async fetch(request) {
    const n = Number(new URL(request.url).pathname.match(/(\d+)$/)?.[1]); // which table this is: sets the stakes, and labels the hand history
    if (n) { this.m.n = n; this.t.level = n; }
    if (new URL(request.url).pathname.startsWith("/info")) {
      const seats = this.t.seats.filter(Boolean);
      const acct = new URL(request.url).searchParams.get("acct"); // one player's chips on this table, bets in the current hand included
      if (acct) return Response.json({ chips: seats.filter((s) => s.acct === acct).reduce((a, s) => a + s.stack + (this.t.hand ? s.total : 0), 0)
        + Object.values(this.m.owed).filter((x) => x.acct === acct).reduce((a, x) => a + x.amount, 0) });
      return Response.json({ players: seats.map((s) => ({ name: s.name, stack: s.stack })), seats: SEATS, playing: !!this.t.hand, stakes: stakes(this.t.level) });
    }
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a websocket", { status: 426 });
    if (this.ctx.getWebSockets().length > 200) return new Response("Table is full of watchers", { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    if (this.lastIsOld()) await this.update();
    this.sendView(server);
    try { server.send(JSON.stringify({ t: "chat", all: this.chat })); } catch {}
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- messages from players
  async webSocketMessage(ws, raw) {
    let msg;
    try { if (typeof raw !== "string" || raw.length > 2000) return; msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "ping") { ws.send('{"t":"pong"}'); return; }
    if (msg.t === "auth") {
      const who = await readSession(this.env, msg.pass);
      if (!who) return this.err(ws, "Your sign-in has expired. Reload the page.");
      ws.serializeAttachment(who);
      const s = this.t.seats.find((x) => x && x.acct === who.acct);
      if (s && s.out && !s.leaving) { s.out = false; delete s.outAt; } // back after a dropped connection
      await this.update();
      return this.sendBalance(who.acct);
    }
    const who = ws.deserializeAttachment();
    if (!who) return this.err(ws, "Sign in to play.");
    const seat = this.t.seats.findIndex((s) => s && s.acct === who.acct), s = this.t.seats[seat];
    if (msg.t === "sit") return this.sit(ws, who, msg.seat, msg.buy);
    if (msg.t === "chat") return this.say(ws, who, msg.text); // watchers can talk and react too
    if (msg.t === "emote") { // floats over your seat, or over the middle of the table if you're watching
      if (EMOTES.includes(msg.e) && this.limits.canEmote(who.acct)) sendAll(this.ctx, { t: "emote", seat, name: who.name, e: msg.e });
      return;
    }
    if (!s) return this.err(ws, "You're not at the table.");
    if (msg.t === "show") {
      if (!showCards(this.t, seat)) return this.sendView(ws);
      if (this.m.nextAt) this.m.nextAt = Math.max(this.m.nextAt, Date.now() + 4000 * this.speed); // give everyone time to look
      await this.update();
      return recordHand(this.env, this.m.n || 1, this.t.last || {}).catch((e) => console.error("hand history", e));
    }
    if (msg.t === "act") {
      if (msg.turn !== this.t.turn) return this.sendView(ws); // clicked just as the clock ran out
      const e = act(this.t, seat, msg.a, msg.to);
      if (e) return this.err(ws, e);
      if (s.auto) { s.out = s.auto = false; delete s.outAt; } // they ran out of time earlier but they're clearly back
    } else if (msg.t === "leave") {
      s.leaving = true;
      foldOut(this.t, seat);
    } else if (msg.t === "back") { s.out = false; delete s.outAt; s.leaving = false; }
    else if (msg.t === "out") { s.out = true; s.outAt = Date.now(); }
    else return;
    await this.update();
  }

  async webSocketClose(ws, code) { try { ws.close(code === 1006 || code === 1005 ? 1000 : code); } catch {} await this.update(); }
  async webSocketError() { await this.update(); }

  // Table chat: the last messages are kept for whoever joins next.
  async say(ws, who, raw) {
    const text = tidy(raw);
    if (!text) return;
    if (!this.limits.canChat(who.acct)) return this.err(ws, SLOW);
    const add = { name: who.name, text, at: Date.now() };
    this.chat = addMessage(this.chat, add);
    sendAll(this.ctx, { t: "chat", add });
    await this.ctx.storage.put("chat", this.chat);
  }

  async sit(ws, who, seat, buy) {
    if (!Number.isInteger(seat) || seat < 0 || seat >= SEATS) return this.err(ws, "Pick a seat.");
    const { min, max } = stakes(this.t.level);
    if (!Number.isSafeInteger(buy) || buy < min || buy > max) return this.err(ws, `Buy in with ${min} to ${max} chips.`);
    const taken = () => this.t.seats[seat] || Object.values(this.m.buys).some((b) => b.seat === seat);
    if (this.t.seats.some((s) => s && s.acct === who.acct) || Object.values(this.m.buys).some((b) => b.acct === who.acct)) return this.err(ws, "You already have a seat here.");
    if (taken()) return this.err(ws, "That seat was just taken.");
    const id = crypto.randomUUID();
    this.m.buys[id] = { acct: who.acct, amount: buy, seat }; // reserves the seat, and remembers the buy-in if we crash
    await this.save();
    let ok = false, failed = false;
    try { ok = await moveChips(this.env, id, who.acct, -buy, "poker buy-in"); } catch (e) { console.error("buy-in", e); failed = true; }
    delete this.m.buys[id];
    if (failed) { // unclear whether the chips moved: settle it from the record
      const moved = await this.env.DB.prepare("SELECT 1 FROM chip_moves WHERE id = ?").bind(id).first().catch(() => null);
      if (moved) this.m.owed[id + ":back"] = { acct: who.acct, amount: buy };
    }
    if (ok) {
      const { hand, last } = this.t;
      if (!hand && last && (last.won[seat] || last.shown[seat])) clearLast(this.t); // that result belonged to whoever sat here before
      this.t.seats[seat] = newSeat(who.acct, who.name, buy);
    }
    await this.update();
    if (!ok) return this.err(ws, failed ? "That didn't go through. Try again." : "You don't have enough chips.");
    return this.sendBalance(who.acct);
  }

  lastIsOld() { const { hand, last } = this.t; return !hand && !!last && Date.now() - (last.at || Date.now()) >= LAST_MS * this.speed; }

  // ---- the clock. Everything that should happen by now, happens here.
  async update() {
    const t = this.t, m = this.m, now = Date.now();
    if (t.hand && m.forTurn === t.turn && now >= m.deadline) { // time's up: check if it's free, otherwise fold
      const i = t.hand.toAct, s = t.seats[i];
      if (act(t, i, "check")) act(t, i, "fold");
      s.out = true; s.auto = true; s.outAt = now;
    }
    if (this.lastIsOld()) clearLast(t);
    const gone = new Set();
    if (!t.hand) {
      // someone who isn't connected sits out (and gets their chips back if they don't return)
      const here = new Set(this.ctx.getWebSockets().filter((w) => w.readyState === 1).map((w) => (w.deserializeAttachment() || {}).acct));
      for (const s of t.seats) if (s && !s.out && !here.has(s.acct)) { s.out = true; s.outAt = now; }
      t.seats.forEach((s, i) => {
        if (!s) return;
        if (!s.leaving && s.stack > 0 && !(s.out && now - (s.outAt || now) >= AWAY_MS * this.speed)) return;
        if (s.stack > 0) { m.owed[crypto.randomUUID()] = { acct: s.acct, amount: s.stack }; gone.add(s.acct); }
        t.seats[i] = null;
      });
      if (m.nextAt && now >= m.nextAt) {
        startHand(t);
        m.nextAt = 0;
      }
    }
    if (t.hand) { m.nextAt = 0; if (m.forTurn !== t.turn) { m.forTurn = t.turn; m.deadline = now + TURN_MS * this.speed; } }
    else {
      const ready = t.seats.filter(canDeal).length >= 2;
      if (!ready) m.nextAt = 0;
      else if (!m.nextAt) m.nextAt = now + (!t.last ? 3000 : Object.keys(t.last.shown).length ? 11000 : 6000) * this.speed;
    }
    let ended = null;
    if (t.last && !t.last.at) { t.last.at = now; ended = t.last; }
    await this.save();
    this.broadcast();
    await this.payOwed();
    if (ended) await recordHand(this.env, m.n || 1, ended).catch((e) => console.error("hand history", e));
    for (const a of gone) await this.sendBalance(a);
  }

  async payOwed() {
    for (const [id, o] of Object.entries(this.m.owed)) {
      if (!this.m.owed[id]) continue;
      try { await moveChips(this.env, id, o.acct, o.amount, "poker cash-out"); delete this.m.owed[id]; await this.save(); }
      catch (e) { console.error("cash-out will be retried", e); }
    }
  }

  async save() {
    const m = this.m, now = Date.now(), times = [];
    if (this.t.hand) times.push(m.deadline);
    if (m.nextAt) times.push(m.nextAt);
    if (!this.t.hand && this.t.last) times.push((this.t.last.at || now) + LAST_MS * this.speed);
    if (!this.t.hand) for (const s of this.t.seats) if (s && s.out) times.push((s.outAt || now) + AWAY_MS * this.speed);
    if (Object.keys(m.owed).length || Object.keys(m.buys).length) times.push(now + 10000);
    await this.ctx.storage.put({ t: this.t, m });
    if (times.length) await this.ctx.storage.setAlarm(Math.max(now + 10, Math.min(...times)));
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() { await this.update(); }

  // ---- messages to players
  err(ws, msg) { try { ws.send(JSON.stringify({ t: "err", msg })); } catch {} }
  sendView(ws, extra) {
    const who = ws.deserializeAttachment(), now = Date.now();
    try { ws.send(JSON.stringify({ t: "state", ...viewOf(this.t, who && who.acct), left: this.t.hand ? this.m.deadline - now : 0, turnMs: TURN_MS * this.speed, nextIn: this.m.nextAt ? this.m.nextAt - now : 0, ...extra })); } catch {}
  }
  broadcast() { const all = this.ctx.getWebSockets(); for (const ws of all) this.sendView(ws, { watching: all.length }); }
  async sendBalance(acct) {
    const { chips } = await getBalance(this.env, acct);
    for (const ws of this.ctx.getWebSockets()) if ((ws.deserializeAttachment() || {}).acct === acct) try { ws.send(JSON.stringify({ t: "balance", chips })); } catch {}
  }
}
