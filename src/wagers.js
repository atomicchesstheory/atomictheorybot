// Chip games on the website against the house: Chain Reaction and Minefield.
// Everything random happens here; the page only ever learns what the player has uncovered.
// One round = one row in `rounds`. `step` goes up with every action, so a double-click or a
// second tab can't act twice, and the bet/payout move in the same transaction as the round.

import { getBalance } from "./db.js";
import { randInt } from "./chips.js";

export const EDGE = 0.03;      // the house keeps 3% on average
export const MAX_BET = 500;
const MAX_MULT = 50;           // a round cashes out by itself before it could pass 50x

// The house edge is the same for every setting and every stopping point: a step's multiplier
// is always 0.97 / (chance of getting that far). js/wagers.js on the site repeats this maths
// for its payout preview, so change both together.

// ---- Chain Reaction: `base` = % chance the first atom explodes, `grow` = % added per atom
export const BASE = [2, 50], GROW = [0, 10], ATOMS = 25;
export const atomRisk = (s, n) => ((s.base ?? 8) + (s.grow ?? 2) * n) / 100; // risk of adding the next atom when n are in
export function chainMult(s, n) {
  let live = 1;
  for (let k = 0; k < n; k++) live *= 1 - atomRisk(s, k);
  return n ? (1 - EDGE) / live : 1;
}
export function chainMax(s) { // most atoms this setting can hold
  let n = 1;
  while (n < ATOMS && atomRisk(s, n) < 0.95 && chainMult(s, n + 1) <= MAX_MULT) n++;
  return n;
}
// ---- Minefield: 16 squares; every safe one raises the multiplier
export const BOMBS = [1, 12];
export function mineMult(bombs, open) {
  let live = 1;
  for (let k = 0; k < open; k++) live *= (16 - bombs - k) / (16 - k);
  return open ? (1 - EDGE) / live : 1;
}
export function mineMax(bombs) {
  let n = 1;
  while (n < 16 - bombs && mineMult(bombs, n + 1) <= MAX_MULT) n++;
  return n;
}
const within = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;

const pays = (bet, mult) => Math.floor(bet * mult + 1e-9);
const parse = (r) => r && { ...r, state: JSON.parse(r.state) };
const active = async (env, acct, game) => parse(await env.DB.prepare("SELECT * FROM rounds WHERE acct = ? AND game = ? AND status = 'active'").bind(acct, game).first());
const byId = async (env, id) => parse(await env.DB.prepare("SELECT * FROM rounds WHERE id = ?").bind(id).first());

// What the player may see (never where the bombs are while the round is on).
export function publicRound(r) {
  if (!r) return null;
  const s = r.state, live = r.status === "active";
  const base = { id: r.id, game: r.game, bet: r.bet, step: r.step, active: live, won: r.payout > 0, payout: r.payout };
  if (r.game === "chain") {
    return { ...base, base: s.base ?? 8, grow: s.grow ?? 2, atoms: s.atoms, mult: chainMult(s, s.atoms), cash: pays(r.bet, chainMult(s, s.atoms)),
      next: live ? { risk: atomRisk(s, s.atoms), mult: chainMult(s, s.atoms + 1), cash: pays(r.bet, chainMult(s, s.atoms + 1)) } : null };
  }
  const k = s.open.length;
  return { ...base, bombs: s.mines.length, open: s.open, mult: mineMult(s.mines.length, k), cash: pays(r.bet, mineMult(s.mines.length, k)),
    next: live ? { risk: s.mines.length / (16 - k), mult: mineMult(s.mines.length, k + 1), cash: pays(r.bet, mineMult(s.mines.length, k + 1)) } : null,
    mines: live ? null : s.mines, hit: s.hit ?? null };
}

async function start(env, acct, game, body) {
  const bet = body.bet;
  if (!Number.isSafeInteger(bet) || bet < 1 || bet > MAX_BET) return { status: 400, error: `Bet between 1 and ${MAX_BET} chips.` };
  let state;
  if (game === "chain") {
    const { base = 8, grow = 2 } = body; // copies of the page from before the sliders don't send these
    if (!within(base, BASE) || !within(grow, GROW)) return { status: 400, error: "Set both sliders first." };
    state = { base, grow, atoms: 0 };
  }
  else {
    if (!within(body.bombs, BOMBS)) return { status: 400, error: "Pick how many bombs." };
    const cells = Array.from({ length: 16 }, (_, i) => i);
    for (let i = 15; i > 0; i--) { const j = randInt(i + 1); [cells[i], cells[j]] = [cells[j], cells[i]]; }
    state = { mines: cells.slice(0, body.bombs).sort((a, b) => a - b), open: [] };
  }
  const id = crypto.randomUUID();
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE balances SET chips = chips - ? WHERE acct = ? AND chips >= ?
      AND NOT EXISTS (SELECT 1 FROM rounds WHERE acct = ? AND game = ? AND status = 'active')`).bind(bet, acct, bet, acct, game),
    env.DB.prepare("INSERT INTO rounds (id, acct, game, bet, state, status, payout, step, at) SELECT ?, ?, ?, ?, ?, 'active', 0, 0, ? WHERE changes() = 1")
      .bind(id, acct, game, bet, JSON.stringify(state), Date.now()),
  ]);
  if (res[1].meta.changes) return { round: await byId(env, id) };
  const open = await active(env, acct, game);
  return open ? { round: open } : { status: 400, error: "You don't have enough chips." };
}

async function play(env, acct, game, body) {
  const r = parse(await env.DB.prepare("SELECT * FROM rounds WHERE id = ? AND acct = ? AND game = ?").bind(String(body.id || ""), acct, game).first());
  if (!r) return { status: 404, error: "That round is gone." };
  if (r.status !== "active" || r.step !== body.step) return { round: r }; // double-click or another tab: show where it really is
  const s = structuredClone(r.state);
  s.t = Date.now(); // last move, so the "live now" list knows who is still playing
  let over = false, payout = 0;
  if (body.action === "cash") {
    const k = game === "chain" ? s.atoms : s.open.length;
    if (!k) return { status: 400, error: "Play at least once before cashing out." };
    over = true;
    payout = pays(r.bet, game === "chain" ? chainMult(s, k) : mineMult(s.mines.length, k));
  } else if (game === "chain" && body.action === "add") {
    if (randInt(1e6) < Math.round(atomRisk(s, s.atoms) * 1e6)) { over = true; s.boom = true; }
    else if (++s.atoms >= chainMax(s)) { over = true; payout = pays(r.bet, chainMult(s, s.atoms)); }
  } else if (game === "mines" && body.action === "open") {
    const c = body.cell;
    if (!Number.isInteger(c) || c < 0 || c > 15 || s.open.includes(c)) return { round: r };
    if (s.mines.includes(c)) { over = true; s.hit = c; }
    else {
      s.open.push(c);
      if (s.open.length >= mineMax(s.mines.length)) { over = true; payout = pays(r.bet, mineMult(s.mines.length, s.open.length)); }
    }
  } else return { status: 400, error: "Unknown move." };
  const name = game === "chain" ? "Chain Reaction" : "Minefield", net = payout - r.bet;
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE rounds SET state = ?, status = ?, payout = ?, done_at = ?, step = step + 1 WHERE id = ? AND step = ? AND status = 'active'")
      .bind(JSON.stringify(s), over ? "done" : "active", payout, over ? Date.now() : null, r.id, r.step),
    env.DB.prepare("UPDATE balances SET chips = chips + ? WHERE acct = ? AND changes() = 1").bind(payout, r.acct),
    ...(over && net ? [env.DB.prepare("INSERT INTO ledger (acct, currency, amount, reason, ref, at) SELECT ?, 'chips', ?, ?, ?, ? WHERE changes() = 1")
      .bind(r.acct, net, name, game + ":" + r.id, Date.now())] : []),
  ]);
  void res;
  return { round: await byId(env, r.id) };
}

// Who is playing right now: everyone's latest round of each game if they made a move in the
// last 90 seconds. Same view as the player's own, so never where the bombs are mid-round.
const LIVE_MS = 90000;
export async function liveRounds(env) {
  const now = Date.now(), pick = "SELECT r.*, COALESCE(b.display, r.acct) AS name FROM rounds r LEFT JOIN balances b ON b.acct = r.acct WHERE";
  const [on, done] = await env.DB.batch([
    env.DB.prepare(pick + " r.status = 'active' ORDER BY r.at DESC LIMIT 200"),
    env.DB.prepare(pick + " r.game IN ('chain', 'mines') AND r.done_at > ? ORDER BY r.done_at DESC LIMIT 100").bind(now - LIVE_MS),
  ]);
  const seen = new Map();
  for (const r of [...on.results, ...done.results].map(parse)) {
    const last = Math.max(r.at, r.state.t || 0, r.done_at || 0), key = r.acct + ":" + r.game;
    if (now - last < LIVE_MS && !(seen.has(key) && seen.get(key).last >= last)) seen.set(key, { last, name: r.name, game: r.game, round: publicRound(r) });
  }
  return [...seen.values()].sort((a, b) => b.last - a.last).slice(0, 30).map(({ last, ...x }) => ({ ...x, ago: now - last }));
}

// POST /wager { game: chain|mines, action: start|add|open|cash, ... } or { action: "state" }
export async function wager(env, who, body) {
  if (!who) return { status: 401, error: "Sign in first." };
  if (body.action === "state") {
    const [b, chain, mines] = await Promise.all([getBalance(env, who.acct), active(env, who.acct, "chain"), active(env, who.acct, "mines")]);
    return { name: who.name, chips: b.chips, chain: publicRound(chain), mines: publicRound(mines) };
  }
  if (body.game !== "chain" && body.game !== "mines") return { status: 400, error: "Unknown game." };
  const r = body.action === "start" ? await start(env, who.acct, body.game, body) : await play(env, who.acct, body.game, body);
  const { chips } = await getBalance(env, who.acct);
  return r.error ? { ...r, chips } : { round: publicRound(r.round), chips };
}
