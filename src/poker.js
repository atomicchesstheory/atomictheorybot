// No-limit Texas Hold'em rules. Pure functions over a plain JSON table state: no clock,
// network or database here (see pokertable.js), so test/poker.mjs can play thousands of hands.

import { newDeck } from "./chips.js";

export const SEATS = 6;
// Table 1 plays 1/2 blinds with a 20-100 buy-in; table 2 doubles all of that, table 3 triples it.
export const stakes = (level = 1) => ({ sb: level, bb: 2 * level, min: 20 * level, max: 100 * level });
const STREETS = ["preflop", "flop", "turn", "river"];

export const newTable = (level = 1) => ({ level, seats: Array(SEATS).fill(null), button: -1, handNo: 0, turn: 0, hand: null, last: null });
export const newSeat = (acct, name, stack) => ({ acct, name, stack, out: false, leaving: false, in: false, folded: false, allIn: false, bet: 0, total: 0, acted: false, cards: null, did: null });

// ---- hand ranking -----------------------------------------------------------------------
const VAL = { J: 11, Q: 12, K: 13, A: 14 };
const rankOf = (c) => VAL[c.slice(0, -1)] || Number(c.slice(0, -1));
const suitOf = (c) => c.slice(-1);
const straightHigh = (vals) => { // vals: distinct, descending
  const v = vals.includes(14) ? [...vals, 1] : vals;
  for (let i = 0; i + 4 < v.length; i++) if (v[i] - v[i + 4] === 4) return v[i];
  return 0;
};
const NAMES = ["High card", "Pair", "Two pair", "Three of a kind", "Straight", "Flush", "Full house", "Four of a kind", "Straight flush"];

// "pair of Kings", "two pair, Kings and 8s", "Ace-high flush"...
const ONE = (v) => ({ 14: "Ace", 13: "King", 12: "Queen", 11: "Jack" })[v] || String(v === 1 ? "5" : v), MANY = (v) => ONE(v) + "s";
const describe = (cat, k) => [() => `${ONE(k[0])} high`, () => `pair of ${MANY(k[0])}`, () => `two pair, ${MANY(k[0])} and ${MANY(k[1])}`, () => `three ${MANY(k[0])}`, () => `straight to the ${ONE(k[0])}`,
  () => `${ONE(k[0])}-high flush`, () => `full house, ${MANY(k[0])} over ${MANY(k[1])}`, () => `four ${MANY(k[0])}`, () => (k[0] === 14 ? "royal flush" : `straight flush to the ${ONE(k[0])}`)][cat]();

// Best 5-card hand out of 5 to 7 cards: { score, name, text }. A higher score wins, equal scores split.
export function rankHand(cards) {
  const count = {}, suits = {};
  for (const c of cards) { const r = rankOf(c); count[r] = (count[r] || 0) + 1; (suits[suitOf(c)] = suits[suitOf(c)] || []).push(r); }
  const desc = (a) => a.sort((x, y) => y - x);
  const vals = desc(Object.keys(count).map(Number));
  const of = (n) => vals.filter((v) => count[v] === n);
  const pack = (cat, kick) => ({ score: [cat, ...kick, 0, 0, 0, 0, 0].slice(0, 6).reduce((a, x) => a * 15 + x, 0), name: cat === 8 && kick[0] === 14 ? "Royal flush" : NAMES[cat], text: describe(cat, kick) });
  const flush = Object.values(suits).find((s) => s.length >= 5);
  if (flush) { const h = straightHigh(desc([...flush])); if (h) return pack(8, [h]); }
  const four = of(4), three = of(3), two = of(2);
  if (four.length) return pack(7, [four[0], vals.find((v) => v !== four[0])]);
  if (three.length && (three.length > 1 || two.length)) return pack(6, [three[0], Math.max(three[1] || 0, two[0] || 0)]);
  if (flush) return pack(5, desc([...flush]).slice(0, 5));
  const st = straightHigh(vals);
  if (st) return pack(4, [st]);
  if (three.length) return pack(3, [three[0], ...vals.filter((v) => v !== three[0]).slice(0, 2)]);
  if (two.length > 1) return pack(2, [two[0], two[1], vals.find((v) => v !== two[0] && v !== two[1])]);
  if (two.length) return pack(1, [two[0], ...vals.filter((v) => v !== two[0]).slice(0, 3)]);
  return pack(0, vals.slice(0, 5));
}

// What a player is holding right now, before the board is complete too.
export function handText(cards, board) {
  if (board.length >= 3) return rankHand([...cards, ...board]).text;
  const [a, b] = cards.map(rankOf).sort((x, y) => y - x);
  return describe(a === b ? 1 : 0, [a]);
}

// ---- table helpers ----------------------------------------------------------------------
const order = (from) => Array.from({ length: SEATS }, (_, k) => (from + 1 + k) % SEATS); // seats clockwise after `from`
export const canDeal = (s) => !!s && !s.out && !s.leaving && s.stack > 0;
const live = (s) => !!s && s.in && !s.folded;
const canAct = (s) => live(s) && !s.allIn;
const put = (s, n) => { n = Math.min(n, s.stack); s.stack -= n; s.bet += n; s.total += n; if (!s.stack) s.allIn = true; return n; };
export const potOf = (t) => t.seats.reduce((a, s) => a + (s ? s.total : 0), 0);

// The pot, split up when someone is all in: they can only win what they could match, so
// anything above that is a side pot between the others. [{ amount, seats who can win it }]
export function potsOf(t) {
  const seats = t.seats, caps = [...new Set(seats.filter((s) => live(s) && s.allIn).map((s) => s.total))].sort((a, b) => a - b);
  const out = []; let level = 0;
  for (const cap of [...caps, Infinity]) {
    const amount = seats.reduce((a, s) => a + (s ? Math.max(0, Math.min(s.total, cap) - level) : 0), 0);
    const can = seats.map((s, i) => i).filter((i) => live(seats[i]) && seats[i].total > level);
    if (amount && can.length) out.push({ amount, seats: can });
    else if (amount && out.length) out[out.length - 1].amount += amount; // put in by someone who then folded
    else if (amount) out.push({ amount, seats: seats.map((s, k) => k).filter((k) => live(seats[k])) }); // the blinds folded and nobody else is in yet
    level = cap;
  }
  return out;
}

export function startHand(t, deck = newDeck()) {
  const players = order(t.button).filter((i) => canDeal(t.seats[i]));
  if (t.hand || players.length < 2) return false;
  for (const s of t.seats) if (s) Object.assign(s, { in: false, folded: false, allIn: false, bet: 0, total: 0, acted: false, cards: null, did: null });
  t.button = players[0];
  const { sb: SB, bb: BB } = stakes(t.level), headsUp = players.length === 2;
  const sb = headsUp ? players[0] : players[1], bb = headsUp ? players[1] : players[2];
  for (const i of players) t.seats[i].in = true;
  for (let k = 0; k < 2; k++) for (const i of players) (t.seats[i].cards = t.seats[i].cards || []).push(deck.pop());
  t.handNo++;
  t.last = null;
  t.hand = { deck, board: [], street: 0, toAct: -1, currentBet: BB, minRaise: BB, sb, bb, start: players.map((i) => [i, t.seats[i].name, t.seats[i].stack]), log: [] };
  put(t.seats[sb], SB); put(t.seats[bb], BB);
  t.hand.log.push([sb, "small blind", t.seats[sb].bet], [bb, "big blind", t.seats[bb].bet]);
  t.seats[sb].did = "small blind"; t.seats[bb].did = "big blind";
  advance(t, bb);
  return true;
}

// What the player whose turn it is may do.
export function options(t) {
  const h = t.hand, s = h && t.seats[h.toAct];
  if (!s) return null;
  const call = Math.min(h.currentBet - s.bet, s.stack), max = s.bet + s.stack;
  const someoneCanAnswer = t.seats.some((o, i) => i !== h.toAct && canAct(o));
  // an all-in for less than a full raise doesn't reopen the betting to players who already acted
  const canRaise = max > h.currentBet && !s.acted && someoneCanAnswer;
  return { call, canRaise, minTo: Math.min(h.currentBet + h.minRaise, max), maxTo: max };
}

// action: fold | check | call | raise (`to` = total bet for this street). Returns an error text or null.
export function act(t, seat, action, to) {
  const h = t.hand;
  if (!h || h.toAct !== seat) return "It's not your turn.";
  const s = t.seats[seat], o = options(t), had = s.stack;
  if (action === "fold") { s.folded = true; s.did = "fold"; }
  else if (action === "check") { if (o.call) return "You can't check, there's a bet to you."; s.did = "check"; }
  else if (action === "call") { if (!o.call) return "There's nothing to call."; put(s, o.call); s.did = s.allIn ? "all in" : "call"; }
  else if (action === "raise") {
    if (!o.canRaise) return "You can't raise here.";
    if (!Number.isSafeInteger(to) || to < o.minTo || to > o.maxTo) return `Raise to between ${o.minTo} and ${o.maxTo}.`;
    const opening = h.currentBet === 0, by = to - h.currentBet;
    put(s, to - s.bet);
    if (by >= h.minRaise) { h.minRaise = by; t.seats.forEach((x) => { if (x && x !== s) x.acted = false; }); }
    h.currentBet = to;
    s.did = s.allIn ? "all in" : opening ? `bet ${to}` : `raise to ${to}`;
  } else return "Unknown action.";
  s.acted = true;
  said(t, seat, s.did, had - s.stack);
  advance(t, seat);
  return null;
}

// The last thing somebody did, so pages can play the right sound for it.
// `log` is the whole hand for the replay: [seat, what, chips put in], or [-1, cards on the board].
const said = (t, seat, did, paid = 0) => { t.acted = { n: ((t.acted && t.acted.n) || 0) + 1, seat, did }; if (t.hand.log) t.hand.log.push([seat, did, paid]); };

// Fold a player at any moment (they left the table). Works out of turn too.
export function foldOut(t, seat) {
  const h = t.hand, s = t.seats[seat];
  if (!h || !live(s) || s.allIn) return; // all in: nothing left to decide, the hand plays out
  if (h.toAct === seat) { act(t, seat, "fold"); return; }
  s.folded = true; s.did = "fold"; said(t, seat, "fold");
  if (t.seats.filter(live).length === 1) finish(t);
  else {
    const waiting = t.seats[h.toAct]; // their decision may have become pointless (everyone else is all in)
    if (!needsToAct(t, waiting)) advance(t, h.toAct);
  }
}

function needsToAct(t, s) {
  if (!canAct(s)) return false;
  if (s.bet < t.hand.currentBet && t.seats.some((o) => o !== s && live(o) && o.bet > s.bet)) return true;
  if (t.seats.filter(canAct).length < 2) return false; // nobody left to bet against
  return !s.acted || s.bet < t.hand.currentBet;
}

// Move to the next decision: next player, next street, or the end of the hand.
function advance(t, from) {
  const h = t.hand;
  h.toAct = -1;
  if (t.seats.filter(live).length === 1) return finish(t);
  for (;;) {
    const next = order(from).find((i) => needsToAct(t, t.seats[i]));
    if (next !== undefined) { h.toAct = next; t.turn++; return; }
    if (h.street === 3) return finish(t);
    h.street++;
    h.deck.pop(); // burn
    for (let k = 0; k < (h.street === 1 ? 3 : 1); k++) h.board.push(h.deck.pop());
    if (h.log) h.log.push([-1, h.board.length]);
    h.currentBet = 0; h.minRaise = stakes(t.level).bb;
    for (const s of t.seats) if (s) { s.bet = 0; s.acted = false; if (canAct(s)) s.did = null; }
    from = t.button;
  }
}

function finish(t) {
  const h = t.hand, seats = t.seats, contenders = seats.map((s, i) => i).filter((i) => live(seats[i]));
  // a bet nobody matched goes straight back
  const totals = seats.map((s) => (s ? s.total : 0)).sort((a, b) => b - a);
  let returned = null;
  if (totals[0] > totals[1]) {
    const s = seats.find((x) => x && x.total === totals[0]), back = totals[0] - totals[1];
    s.stack += back; s.total -= back; returned = [seats.indexOf(s), back];
  }
  const showdown = contenders.length > 1, hands = {}, won = {};
  if (showdown) for (const i of contenders) hands[i] = rankHand([...seats[i].cards, ...h.board]);
  const pots = potsOf(t).map((p) => {
    const best = showdown ? Math.max(...p.seats.map((i) => hands[i].score)) : 0;
    return { ...p, winners: order(t.button).filter((i) => p.seats.includes(i) && (!showdown || hands[i].score === best)) }; // odd chips go to the first seats left of the button
  });
  for (const p of pots) p.winners.forEach((i, k) => {
    const n = Math.floor(p.amount / p.winners.length) + (k < p.amount % p.winners.length ? 1 : 0);
    seats[i].stack += n; won[i] = (won[i] || 0) + n;
  });
  t.last = {
    handNo: t.handNo, players: seats.filter((s) => s && s.in).length, board: h.board, pot: pots.reduce((a, p) => a + p.amount, 0), won,
    names: Object.fromEntries(Object.keys(won).map((i) => [i, seats[i].name])),
    shown: showdown ? Object.fromEntries(contenders.map((i) => [i, { cards: seats[i].cards, hand: hands[i].text }])) : {},
    // who won which pot and who was in for it, when there was more than one
    parts: pots.length > 1 && showdown ? pots.map((p) => ({ amount: p.amount, winners: p.winners.map((i) => seats[i].name), between: p.seats.map((i) => seats[i].name), hand: hands[p.winners[0]].text })) : null,
    replay: h.log ? { seats: h.start, button: t.button, log: h.log, back: returned } : null, // not sent to the table, only kept for the history
  };
  for (const s of seats) if (s) { s.bet = 0; s.total = 0; s.did = null; }
  t.hand = null;
}

// After a hand, someone who was dealt in may turn their cards over (even if they folded).
export const canShow = (t, seat) => { const s = t.seats[seat]; return !!(!t.hand && t.last && s && s.in && s.cards && !t.last.shown[seat]); };
export function showCards(t, seat) {
  if (!canShow(t, seat)) return false;
  const { cards } = t.seats[seat];
  t.last.shown[seat] = { cards, hand: handText(cards, t.last.board) };
  return true;
}

// Take the finished hand off the table: the winner, the board and the cards.
export function clearLast(t) {
  if (t.hand) return;
  t.last = null;
  for (const s of t.seats) if (s) { s.in = false; s.cards = null; }
}

// What one viewer may see: everyone's cards stay hidden except their own and a showdown's.
export function viewOf(t, acct) {
  const h = t.hand, me = t.seats.findIndex((s) => s && acct && s.acct === acct);
  return {
    handNo: t.handNo, turn: t.turn, button: t.button, me, stakes: stakes(t.level),
    seats: t.seats.map((s, i) => s && {
      name: s.name, stack: s.stack, bet: s.bet, did: s.did, out: s.out, leaving: s.leaving, inHand: s.in, folded: s.folded, allIn: s.allIn,
      cards: i === me ? s.cards : !h && s.in && t.last && t.last.shown[i] ? t.last.shown[i].cards : null,
    }),
    hand: h && { board: h.board, street: STREETS[h.street], toAct: h.toAct, currentBet: h.currentBet, pot: potOf(t), pots: potsOf(t).map((p) => ({ amount: p.amount, between: p.seats.map((i) => t.seats[i].name) })) },
    myHand: h && me >= 0 && live(t.seats[me]) ? handText(t.seats[me].cards, h.board) : null,
    options: h && me >= 0 && h.toAct === me ? options(t) : null,
    acted: t.acted || null, last: t.last && { ...t.last, replay: undefined }, canShow: me >= 0 && canShow(t, me),
  };
}
