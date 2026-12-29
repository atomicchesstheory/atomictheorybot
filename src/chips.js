// Chips: play money for wagering games. Bought with Electrons (and cashed back at the same
// fixed rate) or with Protons (one way). Chips have no value outside this server and can't be bought with real money.

import { lichessFromToken } from "./session.js";
import { getBalance } from "./db.js";

// What each coin is worth in chips: 1 Proton = 2 Electrons = 6 chips.
export const WORTH = { protons: 6, electrons: 3, chips: 1 };
export const RATE = WORTH.electrons;
// Protons can be spent but never bought: nothing converts into them.
const SWAPS = { protons: ["electrons", "chips"], electrons: ["chips"], chips: ["electrons"] };
export const canSwap = (from, to) => Object.hasOwn(SWAPS, from) && SWAPS[from].includes(to);

// Swap `amount` of one coin for another. Chips convert to Electrons in threes; a remainder
// of 1 or 2 stays as chips. Both sides move in one guarded UPDATE, so it can't overspend
// or half-finish.
export async function exchange(env, { acct, display }, from, to, amount, where) {
  amount = Number(amount);
  if (!canSwap(from, to)) return { error: to === "protons" ? "Protons can't be bought. They're only won in tournaments." : "Pick what to swap." };
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) return { error: "Enter a whole number of at least 1." };
  const got = Math.floor((amount * WORTH[from]) / WORTH[to]);
  if (!got) return { error: `You need at least ${RATE} chips to get 1 Electron.` };
  const spent = (got * WORTH[to]) / WORTH[from];
  const res = await env.DB.prepare(`UPDATE balances SET ${from} = ${from} - ?, ${to} = ${to} + ? WHERE acct = ? AND ${from} >= ?`).bind(spent, got, acct, spent).run();
  if (!res.meta.changes) return { error: "not enough", balance: await getBalance(env, acct) };
  const now = Date.now(), ref = "exchange:" + now, word = (k) => (k === "chips" ? "chips" : k[0].toUpperCase() + k.slice(1));
  await env.DB.prepare("INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)")
    .bind(acct, from, -spent, `exchanged for ${word(to)} (${where})`, ref, now, acct, to, got, `exchanged from ${word(from)} (${where})`, ref, now).run();
  return { from, to, spent, got, display, balance: await getBalance(env, acct) };
}

// ---- website endpoint -------------------------------------------------------------------

// POST /exchange (Authorization: Bearer <Lichess token>) { from, to, amount }
export async function exchangeFromSite(request, env, body) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { status: 401, error: "Sign in with Lichess first." };
  let id;
  try { id = await lichessFromToken(env, token); }
  catch (e) { console.error("token check: " + e.message); return { status: 503, error: "Lichess isn't answering right now. Try again in a minute." }; }
  if (!id) return { status: 401, error: "Your Lichess sign-in has expired. Sign out and back in, then try again." };
  const from = body.from || (body.to === "chips" ? "electrons" : "chips"); // older copies of the page don't send it
  const alias = await env.DB.prepare("SELECT main, main_display FROM aliases WHERE alt = ?").bind(id).first(); // alts use the main account's coins
  const r = await exchange(env, alias ? { acct: alias.main, display: alias.main_display } : { acct: id, display: null }, from, body.to, body.amount, "website");
  if (r.error) return { status: 400, error: r.error === "not enough" ? `You don't have enough ${from === "chips" ? "chips" : from === "protons" ? "Protons" : "Electrons"}.` : r.error, balance: r.balance };
  const moved = (k) => (r.to === k ? r.got : r.from === k ? -r.spent : 0);
  return { ok: true, spent: r.spent, got: r.got, electrons: moved("electrons"), chips: moved("chips"), balance: r.balance };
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
