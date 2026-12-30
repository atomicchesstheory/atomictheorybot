// End-to-end tests for roulette, the lottery, the website games and live poker, against a
// local `wrangler dev`. Uses its own port and database, so it can run next to run.mjs.
import { spawn, execSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import * as W from "../src/wagers.js";
import * as C from "../src/croupier.js";
import { dayStart, nextDayStart, dayKey } from "../src/db.js";

const PORT = 8796, BASE = `http://127.0.0.1:${PORT}`, DIR = ".wrangler/games", ENV = ".dev.vars.games", ORIGIN = "https://atomicchesstheory.com";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
writeFileSync(ENV, `PUBLIC_KEY=${publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")}\nDRY_RUN=1\nGUILD_ID=111\n`);
rmSync(DIR, { recursive: true, force: true });
execSync(`npx wrangler d1 execute atomictheorybot --local --persist-to ${DIR} --file=schema.sql`, { stdio: "ignore" });
const dev = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--inspector-port", "9341", "--persist-to", DIR, "--env-file", ENV], { shell: true });
let log = "";
dev.stdout.on("data", (d) => (log += d)); dev.stderr.on("data", (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let k = 0; k < 60; k++) { try { if ((await fetch(BASE)).ok) break; } catch {} await sleep(500); }

let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : "  " + (typeof extra === "string" ? extra : JSON.stringify(extra))}`); if (!ok) fails++; };
const cmd = async (name, options = [], user = "9001", perms = "0", channel = "c1") => {
  const ts = String(Math.floor(Date.now() / 1000)), raw = JSON.stringify({ type: 2, token: "tok", guild_id: "111", channel_id: channel, member: { permissions: perms, user: { id: user, username: "u" + user } }, data: { name, options } });
  const r = await fetch(BASE, { method: "POST", headers: { "x-signature-ed25519": sign(null, Buffer.from(ts + raw), privateKey).toString("hex"), "x-signature-timestamp": ts }, body: raw });
  return r.json();
};
const o = (name, value, type = 3) => ({ name, value, type });
const sub = (name, ...options) => [{ type: 1, name, options }];
const text = (r) => JSON.stringify(r.data || r);
const sql = (q) => fetch(BASE + "/__test/sql", { method: "POST", body: q });
const post = async (path, body, auth) => { const r = await fetch(BASE + path, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + auth } : {}) }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
const chipsOf = async (acct) => (await fetch(`${BASE}/history?name=${acct}`).then((r) => r.json())).chips_total;
const chipsD = async (user) => Number((await cmd("balance", [], user)).data.embeds[0].fields.find((f) => f.name === "Chips").value.match(/\*\*([\d,]+)\*\*/)[1].replace(/,/g, ""));
const fund = (acct, chips) => sql(`INSERT INTO balances (acct, display, chips) VALUES ('${acct}', '${acct}', ${chips}) ON CONFLICT(acct) DO UPDATE SET chips = ${chips}`);

try {
  // ---- odds: exact house edges
  const edge = (pick) => C.WHEEL.reduce((a, r) => a + C.rouletteReturn(pick, r), 0) / 38;
  check("roulette: 38 pockets, every bet keeps 5.26% for the house", C.WHEEL.length === 38 && ["red", "black", "odd", "even", "low", "high", "d1", "d2", "d3", "n0", "n00", "n17"].every((p) => Math.abs(edge(p) - 36 / 38) < 1e-9));
  check("roulette: 0 and 00 lose outside bets and pay 35:1 straight", C.rouletteReturn("even", "0") === 0 && C.rouletteReturn("low", "00") === 0 && C.rouletteReturn("n00", "00") === 36 && C.rouletteReturn("n0", "00") === 0);
  let live = 1, ok = true, worst = 0, sets = 0;
  for (let base = W.BASE[0]; base <= W.BASE[1]; base++) for (let grow = W.GROW[0]; grow <= W.GROW[1]; grow++) {
    const s = { base, grow }, top = W.chainMax(s); live = 1; sets++;
    for (let k = 1; k <= top; k++) { live *= 1 - W.atomRisk(s, k - 1); if (Math.abs(live * W.chainMult(s, k) - 0.97) > 1e-9 || !(live > 0)) ok = false; }
    worst = Math.max(worst, W.chainMult(s, top)); if (top < 1 || top > W.ATOMS) ok = false;
  }
  check(`chain reaction: 97% return for all ${sets} slider settings, wherever you stop, never over 50x`, ok && worst <= 50, worst);
  ok = true; worst = 0;
  for (let b = W.BOMBS[0]; b <= W.BOMBS[1]; b++) { live = 1; for (let k = 1; k <= W.mineMax(b); k++) { live *= (16 - b - k + 1) / (16 - k + 1); worst = Math.max(worst, W.mineMult(b, k)); if (Math.abs(live * W.mineMult(b, k) - 0.97) > 1e-9) ok = false; } }
  check("minefield: 97% return for 1 to 12 bombs, never over 50x", ok && worst <= 50, worst);
  // midnight Central, also on the days the clocks change (14 March and 7 November 2027)
  const iso = (x) => new Date(x).toISOString().slice(0, 16), T = (x) => Date.parse(x + ":00Z");
  check("days start at midnight Central, also when the clocks change",
    iso(dayStart(T("2027-03-14T18:00"))) === "2027-03-14T06:00" && iso(nextDayStart(T("2027-03-14T18:00"))) === "2027-03-15T05:00" && iso(nextDayStart(T("2027-03-13T20:00"))) === "2027-03-14T06:00"
    && iso(dayStart(T("2027-11-07T18:00"))) === "2027-11-07T05:00" && iso(nextDayStart(T("2027-11-07T18:00"))) === "2027-11-08T06:00" && iso(nextDayStart(T("2027-11-06T20:00"))) === "2027-11-07T05:00" && iso(dayStart(T("2026-12-29T07:00"))) === "2026-12-29T06:00");
  check("lottery: 3% rake rounded down, none for a lone player", C.lotteryPrize(1000, 5) === 970 && C.lotteryPrize(100, 2) === 97 && C.lotteryPrize(40, 3) === 39 && C.lotteryPrize(500, 1) === 500);
  check("lottery: updates at 6am, noon, 6pm, 11:30pm and 11:55pm", C.updateTimes(T("2026-12-29T18:30")).map((x) => iso(x)).join() === "2026-12-29T12:00,2026-12-29T18:00,2026-12-30T00:00,2026-12-30T05:30,2026-12-30T05:55");

  // ---- roulette through Discord
  await fund("d:9001", 1000); await fund("d:9002", 1000); await fund("d:9003", 3);
  let r = await cmd("roulette", [o("bet", 5, 4), o("on", "red")], "9003");
  check("roulette: can't bet more than you have", text(r).includes("You only have"), text(r));
  r = await cmd("roulette", [o("bet", 5, 4)]); const r2 = await cmd("roulette", [o("bet", 5, 4), o("on", "red"), o("number", "7")]), r3 = await cmd("roulette", [o("bet", 5, 4), o("number", "37")]);
  check("roulette: needs exactly one valid pick", text(r).includes("Pick one") && text(r2).includes("Pick one") && text(r3).includes("0, 00 and 1 to 36"));
  await Promise.all([cmd("roulette", [o("bet", 100, 4), o("on", "red")], "9001"), cmd("roulette", [o("bet", 50, 4), o("number", "00")], "9002")]); // both open at once: must share one spin
  await cmd("roulette", [o("bet", 100, 4), o("on", "black")], "9001");
  await cmd("roulette", [o("bet", 20, 4), o("on", "d1")], "9002");
  r = await cmd("roulette", [o("bet", 10, 4), o("on", "odd")], "9002", "0", "c2");
  check("roulette: another channel gets its own wheel", r.data.embeds && r.data.embeds[0].footer.text.startsWith("1 bet"), text(r));
  check("roulette: bets are taken up front", (await chipsD("9001")) === 800 && (await chipsD("9002")) === 920);
  await sleep(4500);
  const done = [...log.matchAll(/hook PATCH \/messages\/@original (\{.*won.*lost.*|\{.*lost.*won.*|\{.*lost.*)/g)].map((m) => m[1]).pop() || "";
  const res = (log.match(/# (🔴|⚫|🟢) (\d+)\\n\\n<@9001> 100/g) || log.match(/# (🔴|⚫|🟢) (\d+)\\n\\n<@900\d>/g) || []).pop() || "";
  const num = (res.match(/(\d+)\\n/) || [])[1];
  const want1 = 800 + 100 * C.rouletteReturn("red", num) + 100 * C.rouletteReturn("black", num);
  check("roulette: red + black pays correctly for the number that came up", num != null && (await chipsD("9001")) === want1, [num, await chipsD("9001"), want1, done.slice(0, 200)]);
  r = await cmd("roulette", [o("bet", 1, 4), o("on", "red")], "9003");
  check("roulette: a new spin opens after the last one", !!r.data.embeds, text(r));

  // ---- lottery
  await fund("d:9001", 500); await fund("d:9002", 500);
  r = await cmd("lottery", sub("buy", o("tickets", 40, 4)));
  check("lottery: 40 tickets cost 200 chips", text(r).includes("now has **40** of 40") && (await chipsD("9001")) === 300, text(r));
  r = await cmd("lottery", sub("buy", o("tickets", 61, 4)));
  check("lottery: can't buy more than you can afford", text(r).includes("You only have") && (await chipsD("9001")) === 300, text(r));
  await cmd("lottery", sub("buy", o("tickets", 10, 4)), "9002");
  r = await cmd("lottery", sub("info"), "9002");
  check("lottery: info is posted for everyone", !r.data.flags, text(r));
  // 1% of what was lost in the four games today, and nothing else, goes in the pot
  const roul = Number((text(r).match(/1% of the ([\d,]+) chips lost/) || [])[1].replace(/,/g, "")), at = Date.now();
  await sql(`INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES ('x','chips',-1000,'blackjack','t',${at}),('x','chips',-600,'Minefield','t',${at}),('y','chips',-450,'Chain Reaction','t',${at}),
    ('y','chips',900,'Chain Reaction','t',${at}),('x','chips',-5000,'poker buy-in','t',${at}),('x','chips',-700,'rock paper scissors','t',${at}),('x','electrons',-800,'blackjack','t',${at}),('x','chips',-9000,'roulette','t',${dayStart(at) - 1000})`);
  const lost = roul + 2050, bonus = Math.floor(lost / 100), pot = 250 + bonus;
  r = await cmd("lottery", sub("info"), "9002");
  check("lottery: pot is tickets plus 1% of today's losses in the four games", text(r).includes(`**${pot}**`) && text(r).includes(`Tickets: **250**`) && text(r).includes(`Bets: **${bonus}** (1% of the ${lost.toLocaleString("en-US")} chips`) && text(r).includes(`Winner gets: **${pot - Math.floor(pot * 0.03 + 1e-9)}**`), [text(r), lost]);
  check("lottery: info lists everyone with tickets, most first", /\*\*40\*\* tickets, \*\*80%\*\*[^]*\*\*10\*\* tickets, \*\*20%\*\*/.test(text(r)), text(r));
  await fetch(BASE + "/__test/lottery"); await sleep(800);
  check("lottery: nothing is drawn before midnight", (await chipsD("9001")) + (await chipsD("9002")) === 750);
  r = await cmd("config", sub("lottery", o("channel", "777", 7)), "9001", "32"); await sleep(800);
  check("lottery: posts the opening once a channel is set", (log.match(/POST \/channels\/777.*The daily lottery is open/g) || []).length === 1, text(r));
  // the day's updates, on a pretend clock
  const posts = (re) => (log.match(re) || []).length, ds = dayStart(), dz = nextDayStart();
  for (const x of [ds + 5.9 * 3600e3, ds + 6 * 3600e3 + 1000, ds + 6.1 * 3600e3, ds + 18.2 * 3600e3, dz - 1790e3, dz - 1700e3, dz - 299e3, dz - 100e3]) { await fetch(BASE + "/__test/lottery?t=" + Math.round(x)); await sleep(350); }
  check("lottery: pot updates go out once each, and only the latest if some were missed", posts(/Lottery pot update/g) === 2 && posts(/closes in 30 minutes/g) === 1 && posts(/closes in 5 minutes/g) === 1 && posts(/New lottery rules/g) === 0, [posts(/Lottery pot update/g), posts(/closes in 30/g), posts(/closes in 5 min/g), posts(/New lottery rules/g)]);
  const upd = log.match(/.*(Lottery pot update|closes in \d+ minutes).*/g) || [];
  console.log(upd[0]);
  check("lottery: every update lists the players, tickets and chances", upd.length === 4 && upd.every((x) => /\*\*Players\*\*.*\*\*40\*\* tickets, \*\*80%\*\* chance.*\*\*10\*\* tickets, \*\*20%\*\* chance/.test(x)), upd.length);
  await sql("UPDATE lottery_tickets SET day = '2020-01-01'"); await sql("UPDATE ledger SET at = " + Date.parse("2020-01-01T18:00:00Z") + " WHERE ref = 't' OR reason = 'roulette'"); // as if midnight passed
  await fetch(BASE + "/__test/lottery"); await sleep(1500); await fetch(BASE + "/__test/lottery"); await sleep(800);
  const [a1, a2] = [await chipsD("9001"), await chipsD("9002")];
  const full = 250 + Math.floor((lost + 9000) / 100), won = full - Math.floor(full * 0.03 + 1e-9); // all of that day's roulette moved along with it
  check("lottery: one winner gets the pot minus 3%, paid exactly once", a1 + a2 === 750 + won && (a1 === 300 + won || a2 === 450 + won), [a1, a2, won]);
  r = await cmd("lottery", sub("stats"), "9002");
  check("lottery: stats show past draws and who won the most, for everyone", !r.data.flags && r.data.embeds[0].fields.length === 2 && text(r).includes(`won ${won} (`) && text(r).includes(`${won} chips, 1 win`) && text(r).includes("Jan 1"), text(r));
  r = await cmd("lottery", sub("info"), "9002");
  check("lottery: the winner has one free ticket for the next day", text(r).includes("(1 from 1 player)") && text(r).includes("**1** ticket, **100%**") && log.includes("Plus a free ticket"), text(r));
  await fetch(BASE + "/__test/lottery?old=1&t=" + (dayStart() + 20 * 60e3)); await sleep(500); await fetch(BASE + "/__test/lottery?t=" + (dayStart() + 30 * 60e3)); await sleep(500);
  console.log((log.match(/.*New lottery rules.*/) || [""])[0].slice(0, 1500));
  check("lottery: a running lottery gets one message about the new rules", posts(/New lottery rules/g) === 1 && posts(/Lottery pot update/g) === 2);
  check("lottery: countdown, spinning names, then the winner", /Drawing in \*\*1\*\*/.test(log) && /🎰 \*\*u900/.test(log) && (log.match(/Lottery winner/g) || []).length === 1 && (log.match(/daily lottery is open/g) || []).length === 1);

  // ---- website sign-in and games
  await fund("webby", 5000);
  check("games need a sign-in", (await post("/wager", { action: "state" })).status === 401 && (await post("/wager", { action: "state" }, "made.up")).status === 401);
  const S = await post("/session", { name: "WebBy" }, "test:webby"), pass = S.session;
  check("session keeps your capitals, and only your own name", S.name === "WebBy" && (await post("/session", { name: "JakeStateFarm" }, "test:webby")).name === "webby");
  const [pay, sg] = pass.split("."), forged = btoa(JSON.stringify({ ...JSON.parse(atob(pay)), a: "jakestatefarm" })) + "." + sg;
  check("a tampered session is refused", (await post("/wager", { action: "state" }, forged)).status === 401);
  const G = (b) => post("/wager", b, pass);
  const SL = { base: 8, grow: 2 };
  const bad = await Promise.all([0, -5, 1.5, 501, "10", null].map((bet) => G({ game: "chain", action: "start", bet, ...SL })));
  check("bad bets refused", bad.every((x) => x.status === 400) && (await G({ game: "mines", action: "start", bet: 5, bombs: 13 })).status === 400 && (await G({ game: "chain", action: "start", bet: 5, base: 1, grow: 2 })).status === 400 && (await G({ game: "chain", action: "start", bet: 5, base: 8, grow: 11 })).status === 400 && (await chipsOf("webby")) === 5000);

  ok = true; let why = null, wins = 0, booms = 0;
  let bal = 5000;
  for (let g = 0; g < 30 && ok; g++) {
    const set = { base: 2 + g, grow: g % 4 }; let x = await G({ game: "chain", action: "start", bet: 40, ...set }); bal -= 40;
    if (x.chips !== bal) { ok = false; why = x; }
    if (g === 0) { const c = await G({ game: "chain", action: "cash", id: x.round.id, step: 0 }); check("chain: can't cash out before adding an atom", c.status === 400); const again = await G({ game: "chain", action: "start", bet: 40, ...SL }); check("chain: one round at a time", again.round.id === x.round.id && again.chips === bal); }
    const stop = 1 + (g % 5);
    while (x.round.active) {
      const act = x.round.atoms >= stop ? "cash" : "add", b = { game: "chain", action: act, id: x.round.id, step: x.round.step };
      const [p, q] = await Promise.all([G(b), G(b)]); // double-click
      x = await G({ game: "chain", action: act, id: b.id, step: b.step }); // stale click just shows the truth
      if (Math.abs(p.round.step - q.round.step) > 1 || x.round.step !== b.step + 1) { ok = false; why = [p, q, x]; }
    }
    bal += x.round.payout; x.round.payout ? wins++ : booms++;
    if (x.chips !== bal || (x.round.payout && x.round.payout !== Math.floor(40 * W.chainMult(set, x.round.atoms) + 1e-9))) { ok = false; why = [x, bal]; }
  }
  check(`chain: 30 rounds with double-clicks balance exactly (${wins} cashed, ${booms} exploded)`, ok && wins > 0 && booms > 0, why);

  ok = true; why = null; wins = 0; booms = 0; let leaked = false;
  for (let g = 0; g < 24 && ok; g++) {
    const bombs = 1 + (g % 8);
    let x = await G({ game: "mines", action: "start", bet: 25, bombs }); bal -= 25;
    const order = Array.from({ length: 16 }, (_, i) => i).sort(() => Math.random() - 0.5), stop = 1 + (g % 4);
    while (x.round.active) {
      if (x.round.mines !== null || JSON.stringify(x).includes("state")) leaked = true;
      const b = x.round.open.length >= stop ? { action: "cash" } : { action: "open", cell: order[x.round.open.length] };
      const full = { game: "mines", ...b, id: x.round.id, step: x.round.step };
      await Promise.all([G(full), G(full)]); x = await G(full);
      if (x.round.step !== full.step + 1) { ok = false; why = x; break; }
    }
    bal += x.round.payout; x.round.payout ? wins++ : booms++;
    if (x.chips !== bal || x.round.mines.length !== bombs || (x.round.payout ? x.round.open.some((c) => x.round.mines.includes(c)) : !x.round.mines.includes(x.round.hit))) { ok = false; why = [x, bal]; }
  }
  check(`minefield: 24 rounds balance exactly (${wins} cashed, ${booms} hit a bomb)`, ok && wins > 0 && booms > 0, why);
  check("minefield: bomb positions never sent while playing", !leaked);
  await post("/session", {}, "test:other").then(async (s) => { const x = await G({ game: "chain", action: "start", bet: 1, ...SL }); const y = await post("/wager", { game: "chain", action: "add", id: x.round.id, step: 0 }, s.session); check("nobody else can play your round", y.status === 404); });

  // ---- history and reactions
  const H = async (game, auth) => post("/bets", { game }, auth);
  let hc = await H("chain", pass), hm = await H("mines");
  check("history: last 20 of each game, newest first, kept separate", hc.bets.length === 20 && hm.bets.length === 20 && hc.bets.every((b, i) => b.name === "webby" && b.bet === 40 && !b.bombs && (!i || b.at <= hc.bets[i - 1].at)) && hm.bets.every((b) => b.bombs && b.bet === 25), hc.bets[0]);
  check("history: results are right and nothing secret is sent", hc.bets.every((b) => b.won === (b.payout > 0) && (!b.won || b.payout === Math.floor(40 * b.mult + 1e-9))) && !/"mines":\[|"state"/.test(JSON.stringify([hc, hm])), hc.bets[0]);
  const all = await H("all");
  check("bet history: everything together, newest first", all.bets.length === 54 && all.bets.every((b, i) => !i || b.at <= all.bets[i - 1].at) && new Set(all.bets.map((b) => b.game)).size === 2, [all.bets.length]);
  // ---- biggest wins and replays
  const GET = async (p) => { const r = await fetch(BASE + p); return { status: r.status, ...(await r.json()) }; };
  const top = (await GET("/top")).top, best = (g) => all.bets.filter((b) => b.game === g).map((b) => b.payout - b.bet).filter((x) => x > 0).sort((a, b) => b - a).slice(0, 10).join();
  check("top 10: the biggest profits of each game, biggest first", ["chain", "mines"].every((g) => top[g].length > 5 && top[g].length <= 10 && top[g].map((b) => b.payout - b.bet).join() === best(g)) && Array.isArray(top.poker) && Array.isArray(top.blackjack), top);
  check("top 10: roulette wins show the bet and the result", top.roulette.every((b, i, a) => b.payout > b.bet && b.result && b.pick && (!i || a[i - 1].payout - a[i - 1].bet >= b.payout - b.bet)), top.roulette);
  const rm = await GET("/replay?id=" + top.mines[0].id), rc = await GET("/replay?id=" + top.chain[0].id);
  check("replay: Minefield has the squares in order and the bombs, Chain Reaction its odds", rm.open.length === rm.n && rm.mines.length === rm.bombs && !rm.open.some((c) => rm.mines.includes(c)) && rc.n > 0 && rc.base >= 2, [rm, rc]);
  { const x = await G({ game: "mines", action: "start", bet: 1, bombs: 3 }), hidden = await GET("/replay?id=" + x.round.id);
    check("replay: a round that's still going on is refused", hidden.status === 404 && !hidden.mines && (await GET("/replay?id=nope")).status === 404 && (await GET("/replay?id=")).status === 404, hidden); }
  const fan = (await post("/session", {}, "test:fan")).session, bid = hc.bets[3].id;
  check("reactions need a sign-in and a real bet", (await post("/react", { id: bid, emoji: "🔥" })).status === 401 && (await post("/react", { id: "nope", emoji: "🔥" }, fan)).status === 404 && (await post("/react", { id: bid, emoji: "<b>" }, fan)).status === 400);
  await post("/react", { id: bid, emoji: "🔥" }, fan); await post("/react", { id: bid, emoji: "🔥" }, pass); await post("/react", { id: bid, emoji: "😂" }, fan); await post("/react", { id: bid, emoji: "😂" }, fan);
  hc = await H("chain", fan);
  check("reactions count once per person and toggle off", JSON.stringify(hc.bets.find((b) => b.id === bid).reactions) === JSON.stringify([{ emoji: "🔥", n: 2, mine: true, who: ["webby"] }]) && !hc.bets[0].reactions.length, hc.bets.find((b) => b.id === bid));

  // ---- comments and reactions while someone plays Chain Reaction or Minefield
  {
    const enter = async (room, name) => {
      const p = { chat: [], emotes: [], errs: [], here: 0 };
      p.ws = new WebSocket(`ws://127.0.0.1:${PORT}/room/${room}`, { headers: { Origin: ORIGIN } });
      p.ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === "chat") p.chat = m.all || [...p.chat, m.add]; else if (m.t === "emote") p.emotes.push(m); else if (m.t === "err") p.errs.push(m.msg); else if (m.t === "here") p.here = m.n; };
      await new Promise((ok, no) => { p.ws.onopen = ok; p.ws.onerror = no; });
      p.send = (m) => p.ws.send(JSON.stringify(m));
      if (name) p.send({ t: "auth", pass: (await post("/session", { name }, "test:" + name)).session });
      await sleep(150); return p;
    };
    await sql("INSERT OR REPLACE INTO aliases (alt, main, main_display) VALUES ('webalt', 'webby', 'WebBy')");
    const host = await enter("WebBy", "webby"), w1 = await enter("webby", "fan"), w2 = await enter("webalt", null), other = await enter("fan", null);
    w1.send({ t: "chat", text: " go  for it " }); host.send({ t: "chat", text: "ok" }); w1.send({ t: "emote", e: "🔥" }); w1.send({ t: "emote", e: "😂" }); w1.send({ t: "emote", e: "x" }); w2.send({ t: "chat", text: "no" }); w2.send({ t: "emote", e: "🔥" });
    await sleep(400);
    const seen = (p) => p.chat.map((m) => m.text).sort().join() === "go for it,ok" && p.emotes.length === 1 && p.emotes[0].name === "fan";
    check("rooms: player and all watchers see comments and reactions", [host, w1, w2].every(seen) && w2.errs.length === 2 && host.here === 3, [host, w2].map(({ chat, emotes, errs, here }) => ({ chat, emotes, errs, here })));
    check("rooms: other players' rooms don't", !other.chat.length && !other.emotes.length);
    w1.ws.close(); await sleep(300);
    const late = await enter("webby", null);
    check("rooms: late watchers get the comments, and the count goes down", late.chat.length === 2 && late.here === 3, [late.chat, late.here]);
    check("rooms: other websites can't connect", (await fetch(BASE + "/room/webby", { headers: { Upgrade: "websocket", Origin: "https://evil.example" } }).then((x) => x.status, () => 403)) === 403);
    for (const p of [host, w2, other, late]) p.ws.close();
  }

  // ---- live poker
  const join = async (name) => {
    const p = { name, state: null, errs: [], chips: null, states: [] };
    if (name) p.pass = (await post("/session", { name }, "test:" + name)).session;
    p.ws = new WebSocket(`ws://127.0.0.1:${PORT}/poker/1`, { headers: { Origin: ORIGIN } });
    p.ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === "chat") p.chat = m.all || [...(p.chat || []), m.add]; else if (m.t === "emote") (p.emotes = p.emotes || []).push(m); else if (m.t === "state") { p.state = m; p.states.push(m); } else if (m.t === "err") p.errs.push(m.msg); else if (m.t === "balance") p.chips = m.chips; };
    await new Promise((ok, no) => { p.ws.onopen = ok; p.ws.onerror = no; });
    p.send = (m) => p.ws.send(JSON.stringify(m));
    if (name) p.send({ t: "auth", pass: p.pass });
    await sleep(150);
    return p;
  };
  const until = async (f, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (f()) return true; return false; };
  check("poker: other websites can't connect", (await fetch(BASE + "/poker/1", { headers: { Upgrade: "websocket", Origin: "https://evil.example" } }).then((x) => x.status, () => 403)) === 403);
  for (const p of ["ann", "bob", "cat"]) await fund(p, 200);
  const ann = await join("ann"), bob = await join("bob"), cat = await join("cat"), eve = await join(null);
  ann.send({ t: "sit", seat: 0, buy: 19 }); ann.send({ t: "sit", seat: 0, buy: 101 }); ann.send({ t: "sit", seat: 9, buy: 50 }); eve.send({ t: "sit", seat: 1, buy: 50 });
  await sleep(300);
  check("poker: buy-in must be 20 to 100, and you must be signed in", ann.errs.length === 3 && eve.errs.length === 1 && !ann.state.seats.some(Boolean), ann.errs);
  ann.send({ t: "sit", seat: 0, buy: 100 }); ann.send({ t: "sit", seat: 2, buy: 100 });
  await until(() => ann.chips !== null);
  await sleep(200);
  check("poker: buy-in leaves your balance once, one seat each", (await chipsOf("ann")) === 100 && ann.state.seats.filter(Boolean).length === 1, [await chipsOf("ann"), ann.errs]);
  bob.send({ t: "sit", seat: 3, buy: 60 }); cat.send({ t: "sit", seat: 3, buy: 40 });
  await sleep(300);
  check("poker: two people can't take the same seat", (await chipsOf("bob")) + (await chipsOf("cat")) === 340 || (await chipsOf("bob")) + (await chipsOf("cat")) === 360, [bob.errs, cat.errs]);
  const late = (await chipsOf("cat")) === 200 ? cat : bob; late.send({ t: "sit", seat: 5, buy: 50 });
  check("poker: a hand starts by itself", await until(() => ann.state.hand), ann.state);
  const inPlay = async () => (await chipsOf("ann")) + (await chipsOf("bob")) + (await chipsOf("cat")) + eve.state.seats.reduce((a, s) => a + (s ? s.stack : 0), 0) + (eve.state.hand ? eve.state.hand.pot : 0);
  await sleep(200);
  check("poker: hidden cards stay hidden", ann.state.seats.every((s, i) => !s || (i === ann.state.me) === !!s.cards || !s.inHand) && eve.state.seats.every((s) => !s || !s.cards));
  let hands = 0, oops = null;
  const P = [ann, bob, cat], seen = new Set();
  const play = async (ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(8)) for (const p of P) { const s = p.state; if (s && s.options && s.turn !== p.did) { p.did = s.turn; seen.add(s.handNo); const x = Math.random(), op = s.options; p.send({ t: "act", turn: s.turn, ...(x < 0.08 ? { a: "fold" } : x < 0.3 && op.canRaise ? { a: "raise", to: Math.min(op.maxTo, op.minTo + Math.floor(Math.random() * 5)) } : { a: op.call ? "call" : "check" }) }); } } };
  const badErrs = P.flatMap((p) => p.errs).length;
  await play(9000);
  hands = seen.size; oops = P.flatMap((p) => p.errs).slice(badErrs);
  check(`poker: ${hands} live hands without a rejected move`, hands >= 3 && !oops.length, oops);
  await sleep(150);
  { const hp = await H("poker"); const last = ann.states.filter((s) => s.last).pop().last;
    check(`history: poker hands recorded (${hp.bets.length}) without unseen cards`, hp.bets.length >= 3 && hp.bets.every((b) => b.table === 1 && b.winners.length && b.winners.reduce((a, x) => a + x.won, 0) === b.pot && b.players >= 2 && b.winners.every((x) => !!x.cards === !!x.hand)), [hp.bets[0], last]); }
  { const tp = (await GET("/top")).top.poker, rp = await GET("/replay?id=" + encodeURIComponent(tp[0].id)), R = rp.replay;
    check("top 10: poker by the most won in a hand, with a full replay", tp.every((b, i) => !b.replay && (!i || tp[i - 1].winners[0].won >= b.winners[0].won)) && R && R.log.length > 2 && R.seats.length >= 2 && Object.values(R.won).reduce((a, b) => a + b, 0) === rp.pot && ann.states.every((s) => !s.last || !s.last.replay), rp);
    check("top 10: poker lists everyone else, what they did and what it cost", tp.every((b) => b.others.length === b.players - 1 && b.others.every((x) => /^(folded (before|on) the |won \d|lost)/.test(x.what)))
      && tp.every((b) => b.others.reduce((a, x) => a + x.put, 0) <= b.pot) && R.seats.every(([, name]) => name === rp.winners[0].name || tp[0].others.some((x) => x.name === name)), tp[0]);
    const known = new Set(Object.keys(R.shown)); check("replay: only cards the table saw", Object.values(R.shown).every((x) => x.cards.length === 2) && (JSON.stringify(R).match(/"cards"/g) || []).length === known.size, R); }
  check("poker: chips on the table + balances never change", (await inPlay()) === 600, await inPlay());
  ann.send({ t: "act", turn: ann.state.turn, a: "raise", to: 1e9 }); ann.ws.send("garbage{"); ann.ws.send(JSON.stringify([1])); ann.send({ t: "act" });
  // timer: nobody acts (30s, sped up 10x here) -> auto fold/check and sit out, then removed with their chips
  check("poker: idle players are sat out, then cashed out; the last one waits", await until(() => eve.state.seats.filter(Boolean).length <= 1, 45000), eve.state.seats);
  for (const p of P) p.send({ t: "leave" });
  check("poker: leaving empties the table", await until(() => !eve.state.seats.some(Boolean)), eve.state.seats);
  await sleep(400);
  check("poker: every chip came back to the balances", (await chipsOf("ann")) + (await chipsOf("bob")) + (await chipsOf("cat")) === 600, [await chipsOf("ann"), await chipsOf("bob"), await chipsOf("cat")]);
  // chat: anyone signed in, tidied up, not too fast, and kept for whoever joins later
  eve.send({ t: "chat", text: "hi" }); cat.send({ t: "chat", text: "  good\n\nluck \u202e all " }); cat.send({ t: "chat", text: " \n " }); cat.send({ t: "chat", text: { a: 1 } }); await sleep(300);
  for (let k = 0; k < 7; k++) cat.send({ t: "chat", text: "x".repeat(300) }); await sleep(400);
  check("poker chat: signed-in only, cleaned, capped and rate limited", eve.chat.length === 5 && eve.chat[0].text === "good luck all" && eve.chat[0].name === "cat" && eve.chat[4].text.length === 200, eve.chat.map((x) => x.text.slice(0, 20)));
  check("poker: pages learn what the last player did", !!eve.state.acted && eve.state.acted.n > 0 && !!eve.state.acted.did, eve.state.acted);
  // live list: who is playing the house games, without giving away the bombs
  await fund("dan", 50); let lv = await post("/wager", { game: "mines", action: "start", bet: 5, bombs: 1 }, (await post("/session", {}, "test:dan")).session);
  const liveNow = await fetch(BASE + "/live", { headers: { Origin: ORIGIN } }).then((x) => x.json()), dan = liveNow.rounds.find((x) => x.name === "dan" && x.game === "mines");
  check("live: shows tables and rounds, never the bombs", liveNow.tables.length === 3 && !!dan && dan.round.active && dan.round.mines === null && !JSON.stringify(dan).includes('"state"'), [liveNow, lv]);
  // emotes: signed-in people only, known emoji only, not too fast, everyone sees them
  await fund("ann", 100); ann.send({ t: "sit", seat: 4, buy: 20 }); await until(() => ann.state.seats[4]);
  ann.send({ t: "emote", e: "🔥" }); ann.send({ t: "emote", e: "😂" }); cat.send({ t: "emote", e: "🔥" }); eve.send({ t: "emote", e: "🔥" }); await sleep(800); ann.send({ t: "emote", e: "<img>" }); await sleep(200);
  check("poker: emotes from players and watchers reach everyone, one at a time", JSON.stringify(eve.emotes) === JSON.stringify([{ t: "emote", seat: 4, name: "ann", e: "🔥" }, { t: "emote", seat: cat.state.me, name: "cat", e: "🔥" }]) && ann.emotes.length === 2, eve.emotes);
  ann.send({ t: "leave" }); await until(() => !eve.state.seats[4]);
  // leaving mid-hand folds and returns the rest
  await fund("ann", 100); await fund("bob", 100);
  ann.send({ t: "sit", seat: 0, buy: 50 }); bob.send({ t: "sit", seat: 1, buy: 50 });
  await until(() => ann.state.hand);
  { // fold, then show
    await until(() => ann.state.options || bob.state.options); const f = ann.state.options ? ann : bob, o2 = f === ann ? bob : ann;
    f.send({ t: "act", turn: f.state.turn, a: "fold" }); await until(() => !eve.state.hand && eve.state.last);
    const hid = eve.state.seats.every((s) => !s || !s.cards); f.send({ t: "show" }); o2.send({ t: "show" });
    const vis = await until(() => eve.state.seats.filter((s) => s && s.cards).length === 2, 1500); await sleep(150);
    const hh = (await post("/bets", { game: "poker" })).bets[0];
    check("poker: both players can show after a fold, and the history updates", hid && vis && !!hh.winners[0].cards, [hid, vis, hh]);
    await until(() => ann.state.hand);
  }
  await fund("ann", 50 + (100 - 50 - ann.state.seats[0].stack - ann.state.seats[0].bet)); await fund("bob", 50 + (100 - 50 - ann.state.seats[1].stack - ann.state.seats[1].bet));
  ann.send({ t: "leave" }); bob.ws.close();
  await until(() => !eve.state.hand && eve.state.last);
  {
    const won = Number(Object.keys(eve.state.last.won)[0]);
    await until(() => !eve.state.seats[won], 45000);
    check("poker: an old result comes off the table by itself", await until(() => !eve.state.last, 8000), eve.state.last);
    const fresh = await join(null);
    check("poker: people who arrive later don't see it either", !!fresh.state && !fresh.state.last, fresh.state); fresh.ws.close();
  }
  await until(() => !eve.state.seats.some(Boolean), 45000); await sleep(400);
  const [fa, fb] = [await chipsOf("ann"), await chipsOf("bob")];
  check("poker: leaving mid-hand folds, a closed tab gets its chips back", fa + fb === 200 && fa <= 100, [fa, fb]);
  { // someone new in the winner's seat doesn't inherit the "+2"
    await fund("ann", 100); await fund("cat", 100); await fund("neo", 100);
    const neo = await join("neo");
    ann.send({ t: "sit", seat: 0, buy: 50 }); cat.send({ t: "sit", seat: 1, buy: 50 });
    await until(() => ann.state.hand && (ann.state.options || cat.state.options));
    const f = ann.state.options ? ann : cat, w = f === ann ? cat : ann, seat = w.state.me;
    f.send({ t: "leave" }); w.send({ t: "leave" });
    await until(() => !eve.state.seats.some(Boolean));
    const kept = !!(eve.state.last && eve.state.last.won[seat]);
    neo.send({ t: "sit", seat, buy: 50 }); await until(() => eve.state.seats[seat]);
    check("poker: a new player in the winner's seat doesn't get their result", kept && eve.state.seats[seat].name === "neo" && !eve.state.last, [kept, eve.state]);
    neo.send({ t: "leave" }); await until(() => !eve.state.seats.some(Boolean)); neo.ws.close();
  }
  const lob = await fetch(BASE + "/poker", { headers: { Origin: ORIGIN } }).then((x) => x.json());
  check("poker: lobby lists 3 tables with their stakes", JSON.stringify(lob.tables.map((x) => Object.values(x.stakes).join("/"))) === '["1/2/20/100","2/4/40/200","3/6/60/300"]', lob);
  { // table 3 enforces its own buy-in
    await fund("hi", 500); const pass3 = (await post("/session", {}, "test:hi")).session, w3 = new WebSocket(`ws://127.0.0.1:${PORT}/poker/3`, { headers: { Origin: ORIGIN } }), got = [];
    w3.onmessage = (e) => got.push(JSON.parse(e.data)); await new Promise((r) => (w3.onopen = r));
    const s3 = async (m) => { w3.send(JSON.stringify(m)); await sleep(250); };
    await s3({ t: "auth", pass: pass3 }); await s3({ t: "sit", seat: 0, buy: 59 }); await s3({ t: "sit", seat: 0, buy: 301 }); const errs = got.filter((m) => m.t === "err").length; await s3({ t: "sit", seat: 0, buy: 300 });
    check("poker: table 3 takes 60 to 300", errs === 2 && (await chipsOf("hi")) === 200 && got.filter((m) => m.t === "state").pop().stakes.bb === 6, got.filter((m) => m.t === "err"));
    await s3({ t: "leave" }); check("...and gives it back", (await chipsOf("hi")) === 500); w3.close();
  }
  // ---- daily chip income for the top 10 spots
  {
    const day0 = dayStart(), yday = day0 - 5 * 3600e3, INC = async () => (await GET("/__test/income")).result;
    check("income: switching it on pays nothing until the next midnight", (await INC()) === "income: starts tonight" && (await INC()) === "" && /POST \/channels\/1587533390955942030\/typing/.test(log));
    // yesterday: a clean set of wins with known holders, one tie, an alt and a linked Discord player
    await sql("UPDATE rounds SET done_at = " + (day0 + 1000) + " WHERE status = 'done'");
    await sql("UPDATE poker_hands SET at = " + (day0 + 1000)); await sql("UPDATE blackjack SET at = " + (day0 + 1000)); await sql("UPDATE roulette_spins SET closes_at = " + (day0 + 1000));
    const st = JSON.stringify({ mines: [1, 2, 3], open: [4, 5], hit: null }).replace(/'/g, "''");
    const win = (id, acct, profit, at) => sql(`INSERT INTO rounds (id, acct, game, bet, state, status, payout, at, done_at) VALUES ('${id}', '${acct}', 'mines', 10, '${st}', 'done', ${10 + profit}, ${at}, ${at})`);
    await fund("inca", 100); await fund("incb", 5);
    await sql("INSERT OR REPLACE INTO aliases (alt, main, main_display) VALUES ('incalt', 'inca', 'IncA')");
    await sql("INSERT INTO links (discord_id, lichess, display, linked_at) VALUES ('77001', 'incb', 'IncB', 1)").catch(() => {});
    await win("inc1", "inca", 90000, yday); await win("inc2", "incalt", 80000, yday); await win("inc3", "d:77001", 70000, yday + 5); await win("inc4", "incb", 70000, yday); await win("inc5", "d:77002", 60000, yday);
    const live = await GET("/top"), t10 = live.top.mines.slice(0, 5).map((b) => b.id).join();
    check("income: ties go to whoever did it first", t10 === "inc1,inc2,inc4,inc3,inc5", t10);
    const liveOf = Object.fromEntries(live.income.map((p) => [p.name, p]));
    check("income: live standings add up to every spot held", live.income.reduce((a, p) => a + p.chips, 0) === Object.values(live.top).reduce((a, l) => a + l.reduce((x, _, i) => x + 10 - i, 0), 0)
      && live.income.every((p, i, a) => p.chips === p.spots.reduce((x, y) => x + 11 - y.rank, 0) && (!i || a[i - 1].chips >= p.chips)) && live.next > Date.now(), live.income);
    check("income: alts and linked Discord players count for the main account", liveOf.inca && liveOf.inca.spots.map((x) => x.rank).join() === "1,2" && liveOf.incb && liveOf.incb.spots.map((x) => x.rank).join() === "3,4", live.income);
    check("income: Discord ids and accounts never reach the website", !/"acct"|d:7700|77002/.test(JSON.stringify(live)) && liveOf["Discord player"], live.income);
    await sql("UPDATE settings SET value = '" + (day0 - 864e5) + "' WHERE key = 'income_last'");
    const before = [await chipsOf("inca"), await chipsOf("incb")], said = log.length;
    const runs = await Promise.all([INC(), INC(), INC()]);
    const after = [await chipsOf("inca"), await chipsOf("incb")];
    check("income: pays 10 for #1 down, once, even when run three times at once", after[0] - before[0] === 19 && after[1] - before[1] === 15 && runs.filter((x) => /: paid/.test(x)).length === 1, [before, after, runs]);
    await sql("UPDATE settings SET value = '" + (day0 - 864e5) + "' WHERE key = 'income_last'"); await INC(); // e.g. the post failed and is tried again
    check("income: trying the post again never pays twice", (await chipsOf("inca")) === after[0] && (await INC()) === "");
    await sleep(500);
    const out = log.slice(said);
    check("income: the how-it-works post goes out once, however often this runs", log.split("How to earn daily chip income").length === 2, log.split("How to earn daily chip income").length - 1);
    check("income: wins from after midnight wait for the next day; the post lists everyone paid", /Chip income · /.test(out) && /inca\*\* \+19 [^\n]*Minefield #1–2\)/.test(out) && /incb\*\*[^\n]*\+15 /.test(out) && /<@77002> \+6 /.test(out) && /\(3 players\)/.test(runs.join()) && out.includes("https://atomicchesstheory.com/bet-history"), [runs, (out.match(/\[dry\] POST[^\n]*/) || [])[0]]);
  }
  // ---- the Graphs tab: saved once a day, adds up to the balances
  {
    const day0 = dayStart(), D = Math.floor((day0 - 6 * 3600e3 - 1) / 864e5);
    check("graphs: nothing saved yet is a clean 404", (await GET("/graphs")).status === 404);
    await sql("DELETE FROM ledger");
    const row = (acct, cur, n, at, ref = "x") => sql(`INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES ('${acct}', '${cur}', ${n}, 'r', '${ref}', ${at})`);
    for (let k = 1; k <= 12; k++) await row("g" + k, "electrons", k * 10, day0 - 3 * 864e5 - 3600e3);
    await row("g1", "electrons", 500, day0 - 3600e3); await row("d:5", "electrons", 7, day0 - 3600e3); await row("g2", "electrons", 9999, day0 + 1000);
    await row("g3", "chips", 100, day0 - 864e5 - 3600e3); await row("g3", "chips", -40, day0 - 3600e3, "poker:x");
    await sql("INSERT INTO payouts (id, name, url, status, lines, players, created_at, finished_at) VALUES ('gp', 'T', 'u', 'paid', '[]', 1, 1, " + (day0 - 10 * 864e5 - 3600e3) + ")");
    await row("g4", "protons", 15, day0 - 3600e3, "gp");
    const did = [await GET("/__test/graphs"), await GET("/__test/graphs")].map((x) => x.result), g = await GET("/graphs");
    check("graphs: saved once a day", did[0] === "graphs: updated" && did[1] === "", did);
    check("graphs: totals run up day by day and stop at midnight", JSON.stringify(g.electrons.total) === JSON.stringify([[D - 3, 780], [D, 1287]]) && g.until === day0, g.electrons.total);
    check("graphs: the ten biggest holders, biggest first, no Discord ids", g.electrons.players.length === 10 && g.electrons.players[0].name === "g1" && JSON.stringify(g.electrons.players[0].points) === JSON.stringify([[D - 3, 10], [D, 510]]) && g.electrons.players[1].name === "g12" && !/d:5/.test(JSON.stringify(g)), g.electrons.players);
    check("graphs: chips on a poker table stay in the total; prizes count from the day the tournament ended", JSON.stringify(g.chips.total) === JSON.stringify([[D - 1, 100]]) && g.chips.players[0].points.at(-1)[1] === 60 && g.protons.total[0][0] === D - 10, [g.chips, g.protons]);
  }
  { // betting stats on your own profile: known bets in, exact totals out
    await sql("DELETE FROM ledger"); await sql("DELETE FROM lottery_draws");
    const L = (n, ref, acct = "stat") => sql(`INSERT INTO ledger (acct, currency, amount, reason, ref, at) VALUES ('${acct}', 'chips', ${n}, 'r', '${ref}', 1)`);
    for (const [n, ref] of [[5, "rps"], [-5, "rps"], [-5, "rps"], [30, "bj:1"], [-10, "bj:2"], [-4, "mines:1"], [90, "chain:1"], [-7, "roulette:1"], [500, "income:x"], [300, "website"]]) await L(n, ref);
    await L(-10, "lottery:2020-01-01"); await L(-5, "lottery:2020-01-01"); await L(97, "lottery:2020-01-01"); await L(-20, "lottery:2020-01-02"); await L(-50, "lottery:2099-01-01"); await L(1000, "bj:3", "someone");
    for (const d of ["2020-01-01", "2020-01-02"]) await sql(`INSERT INTO lottery_draws (day, acct, won_with, tickets, players, pot, prize, at) VALUES ('${d}', 'x', 1, 1, 1, 1, 1, 1)`);
    await L(-100, "poker:a"); await L(140, "poker:b");
    const ps = (await post("/session", { name: "Stat" }, "test:stat")).session, S1 = await post("/betstats", {}, ps), of = (s, g) => s.games.find((x) => x.game === g) || {};
    check("betting stats need a sign-in", (await post("/betstats", {})).status === 401);
    check("betting stats: record and total, without income, exchanges or an undrawn lottery", S1.won === 4 && S1.lost === 6 && S1.net === -5 + 20 - 4 + 90 - 7 + 82 - 20 + 40, S1);
    check("betting stats: each game on its own", of(S1, "lottery").net === 62 && of(S1, "lottery").best === 82 && of(S1, "rps").lost === 2 && of(S1, "poker").net === 40 && of(S1, "poker").won === null && of(S1, "mines").best === 0, S1.games);
    await fund("stat", 500);
    const w = new WebSocket(`ws://127.0.0.1:${PORT}/poker/2`, { headers: { Origin: ORIGIN } });
    await new Promise((r) => (w.onopen = r)); w.send(JSON.stringify({ t: "auth", pass: ps })); await sleep(300);
    const st = await new Promise((r) => { w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === "balance") r(m); }; w.send(JSON.stringify({ t: "sit", seat: 4, buy: 100 })); setTimeout(() => r(null), 4000); });
    const S2 = await post("/betstats", {}, ps);
    check("betting stats: chips on a poker table don't count as lost", !!st && st.chips === 400 && of(S2, "poker").net === 40, [st, S2.games]);
    w.close();
  }
  check("no server errors", !/✘ \[ERROR\]|Uncaught/.test(log), (log.match(/.*(ERROR|Uncaught).*/g) || []).slice(0, 5));
  for (const p of [...P, eve]) p.ws.close();
} catch (e) { fails++; console.log("✘ crashed", e); } finally {
  if (process.env.SHOWLOG) console.log(log.slice(-6000));
  try { execSync(process.platform === "win32" ? `taskkill /T /F /PID ${dev.pid}` : `kill ${dev.pid}`, { stdio: "ignore" }); } catch {}
  dev.kill();
  rmSync(ENV, { force: true });
  console.log(fails ? `${fails} failed` : "games: all passed");
  process.exit(fails ? 1 : 0);
}
