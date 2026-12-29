// Poker rules tests: fixed scenarios + thousands of random hands. Usage: node test/poker.mjs
import * as P from "../src/poker.js";
let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : "  " + JSON.stringify(extra)}`); if (!ok) fails++; };
const R = (s) => P.rankHand(s.split(" "));
const beats = (a, b) => R(a).score > R(b).score;

check("hand names", [["A♠ K♠ Q♠ J♠ 10♠ 2♥ 3♦", "Royal flush"], ["A♠ 2♠ 3♠ 4♠ 5♠ K♥ K♦", "Straight flush"], ["9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦", "Four of a kind"], ["9♠ 9♥ 9♦ K♣ K♠ 2♥ 3♦", "Full house"],
  ["A♠ 9♠ 7♠ 4♠ 2♠ A♥ A♦", "Flush"], ["A♠ 2♥ 3♦ 4♣ 5♠ 9♥ J♦", "Straight"], ["7♠ 7♥ 7♦ 4♣ 2♠ 9♥ J♦", "Three of a kind"], ["7♠ 7♥ 4♦ 4♣ 2♠ 2♥ J♦", "Two pair"], ["7♠ 7♥ 4♦ 3♣ 2♠ 9♥ J♦", "Pair"], ["A♠ 7♥ 4♦ 3♣ 2♠ 9♥ J♦", "High card"]].every(([h, n]) => R(h).name === n));
check("kickers and ties", beats("A♠ A♥ K♦ 4♣ 2♠", "A♦ A♣ Q♦ 4♥ 2♥") && beats("2♠ 3♥ 4♦ 5♣ 6♠", "A♦ 2♣ 3♦ 4♥ 5♥") && beats("K♠ K♥ K♦ 2♣ 2♠", "Q♦ Q♣ Q♥ A♥ A♦")
  && beats("7♠ 7♥ 7♦ 6♣ 6♠ 6♥ 2♦", "7♠ 7♥ 7♦ 5♣ 5♠ 2♥ 3♦") && R("A♠ K♥ Q♦ J♣ 9♠ 3♥ 2♦").score === R("A♦ K♣ Q♥ J♦ 9♥ 4♥ 5♦").score && beats("J♠ J♥ 9♦ 9♣ A♠ 2♥ 2♦", "J♦ J♣ 9♥ 9♠ K♠ 3♥ 3♦") && R("Q♠ 10♥ A♦ K♣ 2♠ 3♥ 4♦").name === "High card");

const table = (...stacks) => { const t = P.newTable(); stacks.forEach((n, i) => { if (n) t.seats[i] = P.newSeat("p" + i, "p" + i, n); }); return t; };
const sum = (t) => t.seats.reduce((a, s) => a + (s ? s.stack + s.total : 0), 0);
// deck that deals the given hole cards (to dealing order) then board; pops from the end
const stacked = (holes, board) => { const first = [...holes.map((h) => h[0]), ...holes.map((h) => h[1])]; const b = board; return [...first, "X", b[0], b[1], b[2], "X", b[3], "X", b[4]].reverse(); };

let t = table(100, 100); P.startHand(t);
check("heads-up: button is small blind and acts first", t.button === 0 && t.hand.sb === 0 && t.hand.toAct === 0 && t.seats[1].bet === 2);
P.act(t, 0, "call"); check("big blind gets the option", t.hand.toAct === 1 && P.options(t).canRaise && P.options(t).call === 0);
P.act(t, 1, "check"); check("flop: big blind acts first heads-up", t.hand.street === 1 && t.hand.board.length === 3 && t.hand.toAct === 1);
check("illegal moves refused", !!P.act(t, 0, "check") && !!P.act(t, 1, "call") && !!P.act(t, 1, "raise", 1) && !!P.act(t, 1, "raise", 99) && !!P.act(t, 1, "raise", 2.5) && !!P.act(t, 1, "raise", NaN) && !!P.act(t, 1, "zzz") && t.hand.toAct === 1);
P.act(t, 1, "raise", 10); check("min re-raise is the size of the last raise", P.options(t).minTo === 20 && P.options(t).call === 10);
P.act(t, 0, "fold"); check("everyone folds: no cards shown, bet returned", !t.hand && t.last.pot === 4 && t.seats[1].stack === 102 && !Object.keys(t.last.shown).length);

t = table(100, 100, 100); P.startHand(t);
check("3 players: button acts first before the flop", t.button === 0 && t.hand.sb === 1 && t.hand.bb === 2 && t.hand.toAct === 0);
P.startHand(t); check("can't start a hand twice", t.handNo === 1);

// side pots: p1 20, p2 50, p0 100. dealing order from button+1... first hand: order(−1)=0,1,2
t = table(100, 20, 50);
P.startHand(t, stacked([["2♠", "7♥"], ["A♠", "A♥"], ["K♠", "K♥"]], ["3♦", "8♣", "9♠", "J♦", "4♣"]));
P.act(t, 0, "raise", 100); P.act(t, 1, "call"); P.act(t, 2, "call");
check("side pots: short stack wins only the main pot", !t.hand && t.seats[1].stack === 60 && t.seats[2].stack === 60 && t.seats[0].stack === 50, [t.seats.map((s) => s && s.stack), t.last]);

check("side pots explained: who could win each, and who did", JSON.stringify(t.last.parts) === JSON.stringify([{ amount: 60, winners: ["p1"], between: ["p0", "p1", "p2"], hand: "pair of Aces" }, { amount: 60, winners: ["p2"], between: ["p0", "p2"], hand: "pair of Kings" }]), t.last.parts);
check("hands in words", [["K♠ K♥ 8♦ 8♣ 2♠", "two pair, Kings and 8s"], ["A♠ 2♥ 3♦ 4♣ 5♠", "straight to the 5"], ["A♠ 9♠ 7♠ 4♠ 2♠", "Ace-high flush"], ["9♠ 9♥ 9♦ K♣ K♠", "full house, 9s over Kings"], ["A♠ 7♥ 4♦ 3♣ 2♠", "Ace high"]].every(([h, x]) => R(h).text === x) && P.handText(["7♠", "7♥"], []) === "pair of 7s" && P.handText(["7♠", "Q♥"], []) === "Queen high");
t = table(50, 50, 51);
P.startHand(t, stacked([["A♠", "K♥"], ["A♦", "K♣"], ["2♠", "3♥"]], ["Q♦", "J♣", "10♠", "7♦", "7♣"]));
P.act(t, 0, "raise", 10); P.act(t, 1, "call"); P.act(t, 2, "raise", 25); P.act(t, 0, "call"); P.act(t, 1, "call");
while (t.hand) P.act(t, t.hand.toAct, "check");
check("split pot, odd chip to the left of the button", t.last.pot === 75 && t.last.won[1] === 38 && t.last.won[0] === 37, t.last);

// short all-in doesn't reopen betting
t = table(100, 100, 14); P.startHand(t);           // p0 button, p1 sb, p2 bb
P.act(t, 0, "raise", 10); P.act(t, 1, "call"); P.act(t, 2, "raise", 14);
check("short all-in: earlier raiser may call but not re-raise", t.hand.toAct === 0 && P.options(t).call === 4 && !P.options(t).canRaise);

t = table(100, 1); P.startHand(t); check("blind bigger than the stack: hand plays out", !t.hand || t.hand.toAct === 0);
while (t.hand) P.act(t, t.hand.toAct, P.options(t).call ? "call" : "check");
check("...and the extra comes back", sum(t) === 101 && [99, 100, 101].includes(t.seats[0].stack), t.seats.map((s) => s && s.stack));

t = table(100, 100, 100); P.startHand(t); P.act(t, 0, "raise", 30); P.foldOut(t, 2);
check("leaving out of turn folds you", t.hand && t.seats[2].folded && t.hand.toAct === 1);
P.foldOut(t, 1); check("...and ends the hand when one is left", !t.hand && t.seats[0].stack === 103);

// hidden cards never leak
t = table(100, 100, 100); P.startHand(t);
const leak = (v, i) => JSON.stringify(v).includes(t.seats[i].cards[0]);
check("players only see their own cards, spectators none", leak(P.viewOf(t, "p0"), 0) && !leak(P.viewOf(t, "p0"), 1) && ![0, 1, 2].some((i) => leak(P.viewOf(t, null), i)) && !JSON.stringify(P.viewOf(t, "p0")).includes("deck"));

// showing cards afterwards
t = table(100, 100, 100); P.startHand(t); check("can't show cards during a hand", !P.showCards(t, 0));
P.act(t, 0, "fold"); P.act(t, 1, "fold");
check("nobody's cards are public after everyone folds", !leak(P.viewOf(t, null), 2) && P.viewOf(t, "p0").canShow && !P.viewOf(t, null).canShow);
check("winner and folder can both show, once", P.showCards(t, 2) && P.showCards(t, 0) && !P.showCards(t, 0) && leak(P.viewOf(t, null), 2) && leak(P.viewOf(t, "p1"), 0) && !leak(P.viewOf(t, null), 1));
t.seats[2] = P.newSeat("new", "new", 50); check("shown cards don't stick to whoever takes the seat next", !P.viewOf(t, null).seats[2].cards && !P.showCards(t, 2));

// higher stakes
t = table(300, 300, 300); t.level = 3; P.startHand(t);
check("table 3: blinds 3 and 6, raises in steps of 6", t.seats[1].bet === 3 && t.seats[2].bet === 6 && P.options(t).call === 6 && P.options(t).minTo === 12 && !!P.act(t, 0, "raise", 11));
P.act(t, 0, "call"); P.act(t, 1, "call"); P.act(t, 2, "check"); check("...on later streets too", t.hand.street === 1 && P.options(t).minTo === 6);

// someone raises and then leaves: the short all-in can't win chips they never matched
t = table(100, 100, 10, 100);
P.startHand(t, stacked([["2♠", "7♥"], ["2♦", "7♣"], ["A♠", "A♥"], ["K♠", "K♥"]], ["3♦", "8♣", "9♠", "J♦", "4♣"]));
P.act(t, 3, "call"); P.act(t, 0, "raise", 40); P.act(t, 1, "fold"); P.act(t, 2, "call"); P.foldOut(t, 0); P.act(t, 3, "call");
check("raiser leaves: the short all-in only wins what they matched", !t.hand && t.seats[2].stack === 31 && t.seats[3].stack === 120 && sum(t) === 310, [t.seats.map((s) => s && s.stack), t.last]);

// random play: chips never appear or vanish, hands always end, stacks never go negative
const N = Number(process.argv[2] || 40000);
let sides = 0, bad = null, shows = 0, splits = 0, maxPots = 0;
const rnd = (n) => Math.floor(Math.random() * n);
for (let g = 0, hands = 0; hands < N && !bad; g++) {
  t = table(...Array.from({ length: 6 }, () => (rnd(4) ? 1 + rnd(100) : 0)));
  t.level = 1 + (g % 3);
  const total = sum(t);
  for (let k = 0; k < 40 && P.startHand(t); k++, hands++) {
    const cards = new Set(t.seats.flatMap((s) => (s && s.cards) || []));
    if (cards.size !== t.seats.filter((s) => s && s.in).length * 2) bad = "dealt duplicate cards";
    let steps = 0;
    while (t.hand && !bad) {
      const i = t.hand.toAct, o = P.options(t);
      if (i < 0 || !o || ++steps > 300) { bad = ["stuck", t]; break; }
      const x = rnd(20); let e = null;
      if (x === 0) P.foldOut(t, rnd(6));
      else if (x < 3) e = P.act(t, i, "fold");
      else if (x < 9 && o.canRaise) e = P.act(t, i, "raise", rnd(3) ? Math.min(o.maxTo, o.minTo + rnd(6)) : o.maxTo);
      else e = P.act(t, i, o.call ? "call" : "check");
      if (e) bad = ["legal move refused", e, x, o];
      if (sum(t) !== total) bad = ["chips changed", sum(t), total];
      if (t.hand && P.potsOf(t).reduce((a, x) => a + x.amount, 0) !== P.potOf(t)) bad = ["pots don't add up", t];
      if (t.seats.some((s) => s && (s.stack < 0 || !Number.isInteger(s.stack)))) bad = "bad stack";
    }
    if (bad) break;
    const w = Object.values(t.last.won).reduce((a, b) => a + b, 0);
    if (w !== t.last.pot) bad = ["pot not fully paid", t.last];
    { // the replay has to end with exactly the chips and board everyone really ended with
      const r = t.last.replay, end = Object.fromEntries(r.seats.map(([i, , n]) => [i, n]));
      for (const [i, , n] of r.log) if (i >= 0) end[i] -= n;
      if (r.back) end[r.back[0]] += r.back[1];
      for (const i in t.last.won) end[i] += t.last.won[i];
      const streets = r.log.filter((x) => x[0] < 0).map((x) => x[1]);
      if (r.seats.some(([i]) => t.seats[i] && t.seats[i].stack !== end[i]) || (streets.pop() || 0) !== t.last.board.length) bad = ["replay doesn't add up", t.last];
      if (JSON.stringify(P.viewOf(t, null)).includes('"replay"')) bad = "replay sent to the table";
    }
    if (t.last.parts) { // the explanation has to match what was really paid
      sides++; const each = {}; for (const x of t.last.parts) for (const n of x.winners) each[n] = (each[n] || 0) + x.amount / x.winners.length;
      if (t.last.parts.reduce((a, x) => a + x.amount, 0) !== t.last.pot || Object.entries(t.last.won).some(([i, n]) => Math.abs((each[t.last.names[i]] || 0) - n) >= t.last.parts.length + 1)) bad = ["side pot explanation is wrong", t.last];
    }
    if (Object.keys(t.last.shown).length) shows++;
    if (Object.keys(t.last.won).length > 1) splits++;
  }
}
check(`${N} random hands: every chip accounted for (${shows} showdowns, ${splits} split/side pots, ${sides} side pots explained correctly)`, !bad, bad);
console.log(fails ? `${fails} failed` : "poker: all passed");
process.exit(fails ? 1 : 0);
