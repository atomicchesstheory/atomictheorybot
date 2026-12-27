// Chips: play money for wagering games. Bought with Electrons and cashed back at the same
// fixed rate. Chips have no value outside this server and can't be bought with real money.

import { json } from "./discord.js";
import { getBalance } from "./db.js";

export const RATE = 3; // 1 Electron = 3 chips

// Swap Electrons <-> chips. `amount` is what's being spent (Electrons, or chips).
// Chips convert in threes; a remainder of 1 or 2 stays as chips.
// Both sides move in one guarded UPDATE, so it can't overspend or half-finish.
export async function exchange(env, { acct, display }, to, amount, where) {
  amount = Number(amount);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) return { error: "Enter a whole number of at least 1." };
  let electrons, chips; // the change to each balance
  if (to === "chips") { electrons = -amount; chips = amount * RATE; }
  else if (to === "electrons") {
    electrons = Math.floor(amount / RATE);
    chips = -electrons * RATE;
    if (!electrons) return { error: `You need at least ${RATE} chips to get 1 Electron.` };
  } else return { error: "Choose chips or electrons." };
  const res = await env.DB.prepare(`UPDATE balances SET electrons = electrons + ?, chips = chips + ?
    WHERE acct = ? AND electrons + ? >= 0 AND chips + ? >= 0`).bind(electrons, chips, acct, electrons, chips).run();
  if (!res.meta.changes) return { error: "not enough", balance: await getBalance(env, acct) };
  const now = Date.now(), ref = "exchange:" + now, reason = `${to === "chips" ? "exchanged for chips" : "exchanged from chips"} (${where})`;
  await env.DB.prepare("INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES (?, 'electrons', ?, ?, ?, ?), (?, 'chips', ?, ?, ?, ?)")
    .bind(acct, electrons, reason, ref, now, acct, chips, `exchange (${where})`, ref, now).run();
  return { electrons, chips, display, balance: await getBalance(env, acct) };
}

// ---- website endpoint -------------------------------------------------------------------

const ORIGINS = ["https://atomicchesstheory.com", "https://www.atomicchesstheory.com"];

// Who is this? The site signs people in with Lichess, so ask Lichess whose token it is
// rather than trusting a name sent by the browser. The token isn't stored or logged.
async function lichessFromToken(env, token) {
  if (env.DRY_RUN && token.startsWith("test:")) return token.slice(5).toLowerCase(); // local tests only
  const r = await fetch("https://lichess.org/api/token/test", {
    method: "POST", headers: { "Content-Type": "text/plain", "User-Agent": "atomictheorybot (Discord bot; github.com/atomicchesstheory/atomictheorybot)" }, body: token,
  });
  if (!r.ok) throw new Error("lichess " + r.status);
  const info = (await r.json())[token];
  if (!info || !info.userId || (info.expires && info.expires < Date.now())) return null;
  return String(info.userId).toLowerCase();
}

export async function exchangeEndpoint(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = ORIGINS.includes(origin) || (env.DRY_RUN && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin));
  const cors = { "Access-Control-Allow-Origin": allowed ? origin : ORIGINS[0], Vary: "Origin", "Cache-Control": "no-store" };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" } });
  }
  const send = (obj, status = 200) => { const r = json(obj, status); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; };
  if (request.method !== "POST") return send({ error: "POST only" }, 405);
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token || token.length > 200 || /[\s,]/.test(token)) return send({ error: "Sign in with Lichess first." }, 401);
  let body;
  try { body = await request.json(); } catch { return send({ error: "Bad request." }, 400); }
  let id;
  try { id = await lichessFromToken(env, token); }
  catch (e) { console.error("token check: " + e.message); return send({ error: "Lichess isn't answering right now. Try again in a minute." }, 503); }
  if (!id) return send({ error: "Your Lichess sign-in has expired. Sign out and back in, then try again." }, 401);
  const alias = await env.DB.prepare("SELECT main, main_display FROM aliases WHERE alt = ?").bind(id).first(); // alts use the main account's coins
  const who = alias ? { acct: alias.main, display: alias.main_display } : { acct: id, display: null };
  const r = await exchange(env, who, body && body.to, body && body.amount, "website");
  if (r.error) return send({ error: r.error === "not enough" ? `You don't have enough ${body.to === "chips" ? "Electrons" : "chips"}.` : r.error, balance: r.balance }, 400);
  return send({ ok: true, electrons: r.electrons, chips: r.chips, balance: r.balance });
}

// ---- games ------------------------------------------------------------------------------

// Fair random integer 0..n-1 (rejection sampling, no modulo bias).
export function randInt(n) {
  const max = Math.floor(0x100000000 / n) * n, a = new Uint32Array(1);
  do crypto.getRandomValues(a); while (a[0] >= max);
  return a[0] % n;
}

const logChips = (env, acct, amount, reason, ref) =>
  env.DB.prepare("INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES (?, 'chips', ?, ?, ?, ?)").bind(acct, amount, reason, ref, Date.now());

// Rock paper scissors: win pays 1:1, a tie returns the bet.
export const RPS = { rock: "🪨", paper: "📄", scissors: "✂️" };
const BEATS = { rock: "scissors", paper: "rock", scissors: "paper" };
export async function playRps(env, acct, bet, pick) {
  const bot = Object.keys(RPS)[randInt(3)];
  const delta = pick === bot ? 0 : BEATS[pick] === bot ? bet : -bet;
  const res = await env.DB.prepare("UPDATE balances SET chips = chips + ? WHERE acct = ? AND chips >= ?").bind(delta, acct, bet).run();
  if (!res.meta.changes) return null;
  if (delta) await logChips(env, acct, delta, "rock paper scissors", "rps").run();
  return { bot, delta };
}

// ---- blackjack --------------------------------------------------------------------------
// Fresh shuffled 52-card deck every hand. Dealer stands on all 17s, blackjack pays 3:2
// (rounded down), double on the first two cards, no splits or insurance.
// A hand is one row in `blackjack`; `step` goes up with every action so a double-click or
// an old copy of the message can never act twice.

const SUITS = ["♠", "♥", "♦", "♣"], RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
export function newDeck() {
  const d = SUITS.flatMap((s) => RANKS.map((r) => r + s));
  for (let i = d.length - 1; i > 0; i--) { const j = randInt(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
export function handValue(cards) {
  let total = 0, aces = 0;
  for (const c of cards) {
    const r = c.slice(0, -1);
    if (r === "A") { aces++; total += 11; } else total += Number(r) || 10;
  }
  while (total > 21 && aces) { total -= 10; aces--; }
  return { total, soft: aces > 0 };
}
const natural = (cards) => cards.length === 2 && handValue(cards).total === 21;

// Final result of a finished hand: { result, payout } where payout is what comes back
// to the player (the stake has already been taken).
export function settle(player, dealer, stake) {
  const p = handValue(player).total, d = handValue(dealer).total;
  if (p > 21) return { result: "bust", payout: 0 };
  if (natural(player)) return natural(dealer) ? { result: "push", payout: stake } : { result: "blackjack", payout: stake + Math.floor(stake * 1.5) };
  if (natural(dealer)) return { result: "dealer_blackjack", payout: 0 };
  if (d > 21) return { result: "dealer_bust", payout: stake * 2 };
  if (p > d) return { result: "win", payout: stake * 2 };
  return p === d ? { result: "push", payout: stake } : { result: "lose", payout: 0 };
}

const parse = (row) => row && { ...row, deck: JSON.parse(row.deck), player: JSON.parse(row.player), dealer: JSON.parse(row.dealer) };
export const activeHand = async (env, discordId) =>
  parse(await env.DB.prepare("SELECT * FROM blackjack WHERE discord_id = ? AND status = 'active'").bind(discordId).first());
export const getHand = async (env, id) => parse(await env.DB.prepare("SELECT * FROM blackjack WHERE id = ?").bind(id).first());

// Take the bet and deal. Returns the hand, or null if they can't cover the bet.
export async function dealHand(env, id, discordId, acct, bet, deck = newDeck()) {
  const player = [deck.pop(), deck.pop()], dealer = [deck.pop(), deck.pop()];
  const over = natural(player) || natural(dealer); // the dealer checks for blackjack straight away
  const end = over ? settle(player, dealer, bet) : null;
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE balances SET chips = chips - ? + ? WHERE acct = ? AND chips >= ?
      AND NOT EXISTS (SELECT 1 FROM blackjack WHERE discord_id = ? AND status = 'active')`)
      .bind(bet, end ? end.payout : 0, acct, bet, discordId),
    env.DB.prepare(`INSERT INTO blackjack (id, discord_id, acct, stake, deck, player, dealer, status, result, payout, step, at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ? WHERE changes() = 1`)
      .bind(id, discordId, acct, bet, JSON.stringify(deck), JSON.stringify(player), JSON.stringify(dealer),
        end ? "done" : "active", end ? end.result : null, end ? end.payout : 0, Date.now()),
  ]);
  if (!res[1].meta.changes) return null;
  if (end && end.payout !== bet) await logChips(env, acct, end.payout - bet, "blackjack", "bj:" + id).run();
  return getHand(env, id);
}

// action: hit | stand | double. Returns { hand, error }.
export async function actHand(env, hand, action) {
  const { id, step, acct } = hand;
  const deck = [...hand.deck], player = [...hand.player], dealer = [...hand.dealer];
  let stake = hand.stake, extra = 0;
  if (action === "double") {
    if (player.length !== 2) return { hand };
    extra = stake; stake *= 2;
  }
  if (action !== "stand") player.push(deck.pop());
  const total = handValue(player).total;
  const over = action !== "hit" || total >= 21; // 21 stands by itself
  let end = null;
  if (over) {
    if (total <= 21) while (handValue(dealer).total < 17) dealer.push(deck.pop());
    end = settle(player, dealer, stake);
  }
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE balances SET chips = chips - ? + ? WHERE acct = ? AND chips >= ?
      AND EXISTS (SELECT 1 FROM blackjack WHERE id = ? AND step = ? AND status = 'active')`)
      .bind(extra, end ? end.payout : 0, acct, extra, id, step),
    env.DB.prepare(`UPDATE blackjack SET deck = ?, player = ?, dealer = ?, stake = ?, status = ?, result = ?, payout = ?, step = step + 1
      WHERE id = ? AND step = ? AND status = 'active' AND changes() = 1`)
      .bind(JSON.stringify(deck), JSON.stringify(player), JSON.stringify(dealer), stake, end ? "done" : "active", end ? end.result : null, end ? end.payout : 0, id, step),
  ]);
  const now = await getHand(env, id);
  if (!res[1].meta.changes) return { hand: now, error: action === "double" && now && now.step === step ? "You don't have enough chips to double." : null };
  if (end && end.payout !== stake) await logChips(env, acct, end.payout - stake, "blackjack", "bj:" + id).run();
  return { hand: now };
}
