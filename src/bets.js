// The Wagers page's history: the last 20 of each game (bets, or poker hands), the last 100
// of everything together, and people's reactions to them.

import { chainMult, mineMult } from "./wagers.js";

export const EMOJI = ["🔥", "😂", "😮", "💀", "👏"];

async function hands(env, limit) {
  const { results } = await env.DB.prepare("SELECT id, tbl, info, at FROM poker_hands ORDER BY at DESC, id DESC LIMIT ?").bind(limit).all();
  return results.map((r) => ({ id: r.id, game: "poker", table: r.tbl, at: r.at, ...JSON.parse(r.info) }));
}
async function rounds(env, games, limit) {
  const { results } = await env.DB.prepare(`SELECT r.id, r.game, r.bet, r.payout, r.state, r.done_at AS at, COALESCE(b.display, r.acct) AS name FROM rounds r LEFT JOIN balances b ON b.acct = r.acct
    WHERE r.game IN (${games.map(() => "?").join(",")}) AND r.status = 'done' AND r.done_at IS NOT NULL ORDER BY r.done_at DESC LIMIT ?`).bind(...games, limit).all();
  return results.map((r) => {
    const s = JSON.parse(r.state), chain = r.game === "chain", n = chain ? s.atoms : s.open.length;
    return { id: r.id, game: r.game, name: r.name, bet: r.bet, payout: r.payout, won: r.payout > 0, n, at: r.at,
      mult: chain ? chainMult(s, n) : mineMult(s.mines.length, n), ...(chain ? { base: s.base ?? 8, grow: s.grow ?? 2 } : { bombs: s.mines.length }) };
  });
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
    .bind(`poker-${tbl}-${last.handNo}-${last.at}`, tbl, JSON.stringify({ pot: last.pot, board: last.board, winners, players: last.players, parts: last.parts || undefined }), last.at).run();
}
