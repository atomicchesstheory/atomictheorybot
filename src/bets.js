// The Wagers page's history: the last 20 of each game (bets, or poker hands), the last 100
// of everything together, and people's reactions to them.

import { chainMult, mineMult } from "./wagers.js";
import { handValue } from "./chips.js";

export const EMOJI = ["🔥", "😂", "😮", "💀", "👏"];

async function hands(env, limit) {
  const { results } = await env.DB.prepare("SELECT id, tbl, info, at FROM poker_hands ORDER BY at DESC, id DESC LIMIT ?").bind(limit).all();
  return results.map(handOf);
}
const handOf = (r) => { const { replay, ...info } = JSON.parse(r.info); return { id: r.id, game: "poker", table: r.tbl, at: r.at, ...info }; };
const roundOf = (r) => {
  const s = JSON.parse(r.state), chain = r.game === "chain", n = chain ? s.atoms : s.open.length;
  return { id: r.id, game: r.game, name: named(r), bet: r.bet, payout: r.payout, won: r.payout > 0, n, at: r.at,
    mult: chain ? chainMult(s, n) : mineMult(s.mines.length, n), ...(chain ? { base: s.base ?? 8, grow: s.grow ?? 2 } : { bombs: s.mines.length }) };
};
async function rounds(env, games, limit) {
  const { results } = await env.DB.prepare(`SELECT r.id, r.game, r.bet, r.payout, r.state, r.done_at AS at, COALESCE(b.display, r.acct) AS name FROM rounds r LEFT JOIN balances b ON b.acct = r.acct
    WHERE r.game IN (${games.map(() => "?").join(",")}) AND r.status = 'done' AND r.done_at IS NOT NULL ORDER BY r.done_at DESC LIMIT ?`).bind(...games, limit).all();
  return results.map(roundOf);
}

// ---- the ten biggest wins of each game, and replays ----------------------------------------
// Each query reads ten rows off an index (see schema.sql), however long the history gets.
// Poker goes by the most chips one player took from the pot, the others by profit.
const NAMED = "COALESCE(b.display, x.acct) AS name FROM";
const named = (r) => (/^d:\d+$/.test(r.name) ? "Discord player" : r.name); // someone who hasn't linked Lichess only has a Discord id
const BJ = `SELECT x.*, ${NAMED} blackjack x LEFT JOIN balances b ON b.acct = x.acct WHERE`;
const RL = `SELECT x.*, s.result, s.closes_at AS at, ${NAMED} roulette_bets x JOIN roulette_spins s ON s.id = x.spin_id LEFT JOIN balances b ON b.acct = x.acct WHERE`;
const bjOf = (r) => ({ id: "bj:" + r.id, game: "blackjack", name: named(r), bet: r.stake, payout: r.payout, at: r.at, total: handValue(JSON.parse(r.player)).total, dealer: handValue(JSON.parse(r.dealer)).total, result: r.result });
const rlOf = (r) => ({ id: "rl:" + r.id, game: "roulette", name: named(r), bet: r.amount, payout: r.payout, at: r.at, pick: r.pick, result: r.result });

// Everyone in a poker hand besides its biggest winner, and what became of them. Hands from before
// the betting was saved only know the other winners, and sometimes who else had a seat (`names`).
const STREET = { 0: "before the flop", 3: "on the flop", 4: "on the turn", 5: "on the river" };
const holding = (h) => (/^(Ace|King|Queen|Jack)/.test(h) ? h : h[0].toLowerCase() + h.slice(1));
export function othersOf({ winners, names = [], replay: R }) {
  if (!R) return [...winners.slice(1).map((w) => ({ name: w.name, what: `won ${w.won}${w.hand ? " with " + holding(w.hand) : ""}` })), ...names.filter((x) => !winners.some((w) => w.name === x)).map((name) => ({ name }))];
  const put = {}, folded = {};
  let street = 0;
  for (const [i, did, n] of R.log) if (i < 0) street = did; else { put[i] = (put[i] || 0) + n; if (did === "fold") folded[i] = STREET[street]; }
  if (R.back) put[R.back[0]] -= R.back[1];
  return R.seats.filter(([, name]) => name !== winners[0].name).map(([i, name]) => {
    const hand = R.shown[i] ? " with " + holding(R.shown[i].hand) : "";
    return { name, put: put[i] || 0, what: R.won[i] ? `won ${R.won[i]}${hand}` : folded[i] ? "folded " + folded[i] : "lost" + hand };
  });
}

const TOP = 10;
// `before`: the standings as they were at that moment. Equal wins: whoever did it first keeps the spot.
export async function topWins(env, before = 9e15) {
  const top = (g) => env.DB.prepare(`SELECT x.id, x.game, x.bet, x.payout, x.state, x.done_at AS at, x.acct, ${NAMED} rounds x LEFT JOIN balances b ON b.acct = x.acct WHERE x.game = ? AND x.payout > x.bet AND x.done_at < ? ORDER BY x.payout - x.bet DESC, x.done_at LIMIT ${TOP}`).bind(g, before);
  const [poker, chain, mines, blackjack, roulette] = (await env.DB.batch([
    env.DB.prepare(`SELECT id, tbl, info, at FROM poker_hands WHERE at < ? ORDER BY json_extract(info, '$.winners[0].won') DESC, at LIMIT ${TOP}`).bind(before),
    top("chain"), top("mines"),
    env.DB.prepare(`${BJ} x.payout > x.stake AND x.at < ? ORDER BY x.payout - x.stake DESC, x.at LIMIT ${TOP}`).bind(before),
    env.DB.prepare(`${RL} x.payout > x.amount AND s.closes_at < ? ORDER BY x.payout - x.amount DESC, x.id LIMIT ${TOP}`).bind(before),
  ])).map((r) => r.results);
  const own = (f) => (r) => ({ ...f(r), acct: r.acct });
  return { now: Date.now(), top: { poker: poker.map((r) => ({ ...handOf(r), acct: JSON.parse(r.info).winners[0].name.toLowerCase(), others: othersOf(JSON.parse(r.info)) })), chain: chain.map(own(roundOf)), mines: mines.map(own(roundOf)), blackjack: blackjack.map(own(bjOf)), roulette: roulette.map(own(rlOf)) } };
}

// Everything needed to play one finished bet or hand back. Nothing that's still going on.
export async function replayOf(env, id) {
  const one = (sql, x) => env.DB.prepare(sql).bind(x).first();
  let r;
  if (id.startsWith("poker-")) {
    if (!(r = await one("SELECT id, tbl, info, at FROM poker_hands WHERE id = ?", id))) return null;
    return { ...handOf(r), replay: JSON.parse(r.info).replay || null };
  }
  if (id.startsWith("bj:")) return (r = await one(BJ + " x.id = ? AND x.status = 'done'", id.slice(3))) && { ...bjOf(r), cards: { player: JSON.parse(r.player), dealer: JSON.parse(r.dealer) } };
  if (id.startsWith("rl:")) return (r = await one(RL + " x.id = ? AND s.status = 'done'", id.slice(3))) && rlOf(r);
  r = await one("SELECT x.id, x.game, x.bet, x.payout, x.state, x.done_at AS at, " + NAMED + " rounds x LEFT JOIN balances b ON b.acct = x.acct WHERE x.id = ? AND x.status = 'done'", id);
  if (!r) return null;
  const s = JSON.parse(r.state);
  return { ...roundOf(r), ...(r.game === "mines" ? { mines: s.mines, open: s.open, hit: s.hit ?? null } : {}) };
}

// POST /bets { game: chain|mines|poker (last 20) | all (last 100 of everything) }
export async function recentBets(env, who, body) {
  const game = body.game;
  let bets;
  if (game === "poker") bets = await hands(env, 20);
  else if (game === "chain" || game === "mines") bets = await rounds(env, [game], 20);
  else if (game === "all") bets = (await Promise.all([hands(env, 100), rounds(env, ["chain", "mines"], 100)])).flat().sort((a, b) => b.at - a.at).slice(0, 100);
  else return { status: 400, error: "Unknown game." };
  if (bets.length) {
    const { results } = await env.DB.prepare(`SELECT x.bet_id, x.emoji, COUNT(*) AS n, MAX(x.acct = ?1) AS mine, json_group_array(COALESCE(b.display, x.acct)) FILTER (WHERE x.acct <> ?1) AS who
      FROM bet_reactions x LEFT JOIN balances b ON b.acct = x.acct WHERE x.bet_id IN (SELECT value FROM json_each(?2)) GROUP BY x.bet_id, x.emoji`)
      .bind(who ? who.acct : "", JSON.stringify(bets.map((b) => b.id))).all();
    for (const b of bets) b.reactions = EMOJI.flatMap((e) => results.filter((r) => r.bet_id === b.id && r.emoji === e).map((r) => ({ emoji: e, n: r.n, mine: !!r.mine, who: JSON.parse(r.who || "[]").slice(0, 20) })));
  }
  return { bets, emoji: EMOJI, now: Date.now() };
}

// POST /betstats: your own all-time results, worked out from the chip ledger (which follows you
// when accounts are linked or merged). One bet = one hand, round or spin; a day's lottery counts
// once, after its draw. Bets that came out even aren't in the ledger, so they aren't counted.
// Poker only has buy-ins and cash-outs there, so it has a total and a biggest pot but no wins and losses.
const LEDGER_GAME = { rps: "rps", bj: "blackjack", roulette: "roulette", lottery: "lottery", chain: "chain", mines: "mines" };
export async function betStats(env, who, atTables) {
  if (!who) return { status: 401, error: "Sign in to see your betting stats." };
  const [games, poker, pot] = await env.DB.batch([
    env.DB.prepare(`WITH bets AS (
        SELECT CASE WHEN ref = 'rps' THEN ref ELSE substr(ref, 1, instr(ref, ':') - 1) END AS game, SUM(amount) AS net FROM ledger
        WHERE acct = ? AND currency = 'chips' AND (ref = 'rps' OR ref LIKE 'bj:%' OR ref LIKE 'roulette:%' OR ref LIKE 'chain:%' OR ref LIKE 'mines:%'
          OR (ref LIKE 'lottery:%' AND substr(ref, 9) IN (SELECT day FROM lottery_draws)))
        GROUP BY CASE WHEN ref = 'rps' THEN 'rps' || id ELSE ref END)
      SELECT game, SUM(net) AS net, SUM(net > 0) AS won, SUM(net < 0) AS lost, MAX(net) AS best FROM bets GROUP BY game`).bind(who.acct),
    env.DB.prepare("SELECT SUM(amount) AS net, SUM(amount < 0) AS ins, SUM(amount > 0) AS outs FROM ledger WHERE acct = ? AND currency = 'chips' AND ref LIKE 'poker:%'").bind(who.acct),
    env.DB.prepare("SELECT MAX(json_extract(info, '$.winners[0].won')) AS best FROM poker_hands WHERE lower(json_extract(info, '$.winners[0].name')) = ?").bind(who.acct),
  ]);
  const out = games.results.map((g) => ({ ...g, game: LEDGER_GAME[g.game], best: Math.max(0, g.best) }));
  const p = poker.results[0];
  if (p.ins) out.push({ game: "poker", net: p.net + (p.ins > p.outs ? await atTables(who.acct) : 0), won: null, lost: null, best: pot.results[0].best || 0 }); // chips still on a table aren't lost
  const sum = (k) => out.reduce((a, g) => a + (g[k] || 0), 0);
  return { net: sum("net"), won: sum("won"), lost: sum("lost"), games: out.sort((a, b) => b.net - a.net) };
}

// Add your reaction, or take it back if it's already there.
export async function react(env, who, body) {
  if (!who) return { status: 401, error: "Sign in to react." };
  const id = String(body.id || "").slice(0, 60);
  if (!EMOJI.includes(body.emoji)) return { status: 400, error: "Pick one of the reactions." };
  const gone = await env.DB.prepare("DELETE FROM bet_reactions WHERE bet_id = ? AND acct = ? AND emoji = ?").bind(id, who.acct, body.emoji).run();
  if (!gone.meta.changes) {
    const r = await env.DB.prepare(`INSERT OR IGNORE INTO bet_reactions (bet_id, acct, emoji) SELECT ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM rounds WHERE id = ? AND status = 'done') OR EXISTS (SELECT 1 FROM poker_hands WHERE id = ?)`).bind(id, who.acct, body.emoji, id, id).run();
    if (!r.meta.changes) return { status: 404, error: "That bet is gone." };
  }
  return { ok: true };
}

// One finished poker hand, with only what the table saw (cards shown at a showdown).
// Saved again if someone turns their cards over afterwards.
export async function recordHand(env, tbl, last) {
  if (!last.won) return;
  const winners = Object.keys(last.won).map((i) => ({ name: last.names[i], won: last.won[i], hand: last.shown[i] ? last.shown[i].hand : null, cards: last.shown[i] ? last.shown[i].cards : null })).sort((a, b) => b.won - a.won);
  await env.DB.prepare("INSERT OR REPLACE INTO poker_hands (id, tbl, info, at) VALUES (?, ?, ?, ?)")
    .bind(`poker-${tbl}-${last.handNo}-${last.at}`, tbl, JSON.stringify({ pot: last.pot, board: last.board, winners, players: last.players, parts: last.parts || undefined,
      replay: last.replay ? { ...last.replay, shown: last.shown, won: last.won } : undefined }), last.at).run();
}
