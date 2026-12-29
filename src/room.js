// Live comments and reactions. Poker tables use the helpers; Room (a Durable Object) is the
// place for everyone watching one player's Chain Reaction and Minefield rounds, them included.

import { readSession } from "./session.js";

export const EMOTES = ["👍", "👏", "😂", "😮", "😭", "😡", "🤔", "🔥", "💀"];
const KEEP = 60, MAX = 200, ROOM_AGE = 3 * 3600e3;

export const sendAll = (ctx, m) => { const out = JSON.stringify(m); for (const w of ctx.getWebSockets()) try { w.send(out); } catch {} };

// Everyone gets their own limit: 5 messages per 10 seconds, one emote per 0.7 seconds.
export class Limits {
  chat = new Map(); emote = new Map();
  canChat(acct) {
    const now = Date.now(), mine = (this.chat.get(acct) || []).filter((x) => now - x < 10000);
    if (mine.length >= 5) return false;
    this.chat.set(acct, [...mine, now]);
    return true;
  }
  canEmote(acct) {
    const now = Date.now();
    if (now - (this.emote.get(acct) || 0) < 700) return false;
    this.emote.set(acct, now);
    return true;
  }
}

// One line of plain text, or "" if there's nothing to say.
export const tidy = (text) => typeof text !== "string" ? ""
  : text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, (c) => (c === "\u200d" ? c : " ")).replace(/\s+/g, " ").trim().slice(0, MAX);
export const addMessage = (list, m) => [...list, m].slice(-KEEP);
export const SLOW = "Slow down a little. Try again in a few seconds.";

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.limits = new Limits();
    ctx.blockConcurrencyWhile(async () => { this.chat = (await ctx.storage.get("chat")) || []; });
  }
  fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a websocket", { status: 426 });
    if (this.ctx.getWebSockets().length > 200) return new Response("Too many watchers", { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ t: "chat", all: this.chat.filter((m) => Date.now() - m.at < ROOM_AGE) }));
    this.here();
    return new Response(null, { status: 101, webSocket: client });
  }
  here(gone) { sendAll(this.ctx, { t: "here", n: this.ctx.getWebSockets().filter((w) => w !== gone && w.readyState === 1).length }); }
  async webSocketMessage(ws, raw) {
    let m;
    try { if (typeof raw !== "string" || raw.length > 2000) return; m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    const err = (msg) => ws.send(JSON.stringify({ t: "err", msg }));
    if (m.t === "ping") return ws.send('{"t":"pong"}');
    if (m.t === "auth") {
      const who = await readSession(this.env, m.pass);
      return who ? ws.serializeAttachment(who) : err("Your sign-in has expired. Reload the page.");
    }
    const who = ws.deserializeAttachment();
    if (!who) return err("Sign in to comment.");
    if (m.t === "emote") { if (EMOTES.includes(m.e) && this.limits.canEmote(who.acct)) sendAll(this.ctx, { t: "emote", name: who.name, e: m.e }); return; }
    if (m.t !== "chat") return;
    const text = tidy(m.text);
    if (!text) return;
    if (!this.limits.canChat(who.acct)) return err(SLOW);
    const add = { name: who.name, text, at: Date.now() };
    this.chat = addMessage(this.chat, add);
    sendAll(this.ctx, { t: "chat", add });
    await this.ctx.storage.put("chat", this.chat);
  }
  webSocketClose(ws, code) { try { ws.close(code === 1006 || code === 1005 ? 1000 : code); } catch {} this.here(ws); }
  webSocketError(ws) { this.here(ws); }
}
