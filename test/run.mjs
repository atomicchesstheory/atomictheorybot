// End-to-end test against a local `wrangler dev` (local D1, real Lichess + site data,
// Discord calls only logged). Usage: npm test
import { spawn, execSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";

const PORT = 8799, BASE = `http://127.0.0.1:${PORT}`, GUILD = "111";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pubHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
writeFileSync(".dev.vars", `PUBLIC_KEY=${pubHex}\nDRY_RUN=1\nGUILD_ID=${GUILD}\n`);
rmSync(".wrangler/state", { recursive: true, force: true });
execSync("npx wrangler d1 execute atomictheorybot --local --file=schema.sql", { stdio: "ignore" });

const dev = spawn("npx", ["wrangler", "dev", "--test-scheduled", "--port", String(PORT)], { shell: true });
let devLog = "";
dev.stdout.on("data", (d) => (devLog += d));
dev.stderr.on("data", (d) => (devLog += d));
for (let k = 0; k < 60; k++) {
  try { if ((await fetch(BASE)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 1000));
}

let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : "  " + extra}`); if (!ok) fails++; };

const ADMIN = "32", NONE = "0";
async function send(body, { sig = true } = {}) {
  const ts = String(Math.floor(Date.now() / 1000));
  const raw = JSON.stringify(body);
  const s = sign(null, Buffer.from(ts + raw), privateKey).toString("hex");
  const r = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json", "x-signature-ed25519": sig ? s : "00".repeat(64), "x-signature-timestamp": ts }, body: raw });
  return r.status === 200 ? r.json() : { status: r.status };
}
const cmd = (name, options = [], { user = "1001", perms = ADMIN, guild = GUILD } = {}) =>
  send({ type: 2, token: "t", guild_id: guild, member: { permissions: perms, user: { id: user, username: "u" + user } }, data: { name, options } });
const press = (custom_id, { user = "1001", perms = ADMIN } = {}) =>
  send({ type: 3, token: "t", guild_id: GUILD, member: { permissions: perms, user: { id: user, username: "u" + user, global_name: "Admin" } }, data: { custom_id } });
const text = (r) => JSON.stringify(r.data || r);
const o = (name, value, type = 3) => ({ name, value, type });

try {
  check("rejects bad signature", (await send({ type: 1 }, { sig: false })).status === 401);
  check("answers PING", (await send({ type: 1 })).type === 1);
  check("ignores other servers", text(await cmd("balance", [], { guild: "999" })).includes("only works"));

  // links (A = Jake, B = maxwell)
  let r = await cmd("link", [o("user", "2001", 6), o("lichess", "jakestatefarm")]);
  check("/link validates on Lichess and stores proper case", text(r).includes("JakeStateFarm"), text(r));
  r = await cmd("link", [o("user", "2002", 6), o("lichess", "maxwellssilvrhaMMer")]);
  check("/link second member", text(r).includes("linked"), text(r));
  r = await cmd("link", [o("user", "2003", 6), o("lichess", "JakeStateFarm")]);
  check("/link refuses a Lichess account already taken", text(r).includes("already linked"), text(r));
  r = await cmd("link", [o("user", "2003", 6), o("lichess", "no_such_user_zzqx9")]);
  check("/link unknown Lichess name", text(r).includes("no Lichess account"), text(r));

  // admin gate
  r = await cmd("give", [o("user", "2001", 6), o("currency", "electrons"), o("amount", 50, 4)], { perms: NONE });
  check("non-admins can't /give", text(r).includes("for server admins"), text(r));
  r = await cmd("give", [o("user", "2001", 6), o("currency", "electrons"), o("amount", 50, 4), o("reason", "testing")]);
  check("/give", text(r).includes("now have **50** e⁻"), text(r));
  r = await cmd("take", [o("user", "2001", 6), o("currency", "electrons"), o("amount", 80, 4)]);
  check("/take never goes below zero", text(r).includes("Took 50") && text(r).includes("**0** e⁻"), text(r));

  // daily
  r = await cmd("daily", [], { user: "2001", perms: NONE });
  check("/daily pays 5", text(r).includes("+5 e⁻"), text(r));
  r = await cmd("daily", [], { user: "2001", perms: NONE });
  check("/daily once per day", text(r).includes("already claimed"), text(r));

  // config
  r = await cmd("config", [{ type: 1, name: "channel", options: [o("channel", "555", 7)] }]);
  check("/config channel", text(r).includes("<#555>"), text(r));
  r = await cmd("config", [{ type: 1, name: "prizes", options: [o("places", "100,60,40,15x7"), o("participation", 5, 4)] }]);
  check("/config prizes", text(r).includes("4th–10th 15 each"), text(r));
  r = await cmd("config", [{ type: 1, name: "prizes", options: [o("places", "abc")] }]);
  check("/config prizes rejects junk", text(r).includes("Couldn't read"), text(r));

  // Lichess arena payout (Hyper Championship Warm-up: mss365 1st, da_romania 2nd, maxwell 3rd)
  r = await cmd("payout", [o("link", "https://lichess.org/tournament/JnxehJVX")]);
  const d = r.data.embeds?.[0]?.description || "";
  check("/payout uses the TC prizes in the description", /🥇 \*\*mss365\*\*/.test(d) && /🥉 \*\*maxwellssilvrhaMMer\*\* <@2002> — \+10 p⁺/.test(d) && d.includes("TC prizes from the description"), d.slice(0, 400));
  check("preview has Approve/Reject buttons", text(r).includes("pay:li-arena:JnxehJVX"), text(r).slice(0, 300));
  r = await press("pay:li-arena:JnxehJVX", { perms: NONE });
  check("only admins can approve", text(r).includes("Only server admins"), text(r));
  r = await press("pay:li-arena:JnxehJVX");
  check("approve pays and removes buttons", r.type === 7 && text(r).includes("Paid") && !text(r).includes("pay:li-arena"), text(r).slice(0, 300));
  await press("pay:li-arena:JnxehJVX");
  r = await cmd("balance", [o("user", "2002", 6)]);
  check("winner credited exactly once (double-click safe)", text(r).includes("**10** p⁺"), text(r));

  // site swiss (1st AOC qualifier: maxwell, Jake, sircachetes, ...)
  r = await cmd("payout", [o("link", "https://atomicchesstheory.com/play-online.html#swiss=ecf3085d-b14d-45d0-91f2-1c35d6ace609")]);
  const d2 = r.data.embeds?.[0]?.description || "";
  check("site swiss ranked like the site", /🥇 \*\*maxwellssilvrhaMMer\*\*.*\n🥈 \*\*JakeStateFarm\*\*.*\n🥉 \*\*sircachetes\*\*/.test(d2), d2.slice(0, 500));
  r = await press("pay:site:ecf3085d-b14d-45d0-91f2-1c35d6ace609");
  check("site payout paid", text(r).includes("Paid"), text(r).slice(0, 200));
  r = await cmd("link", [o("user", "2004", 6), o("lichess", "sircachetes")]);
  check("linking shows the coins the Lichess account already earned", text(r).includes("is now linked") && !text(r).includes("**0** p⁺"), text(r));
  r = await cmd("balance", [o("lichess", "mss365")]);
  check("unlinked players are paid too (/balance by Lichess name)", text(r).includes("**15** p⁺"), text(r));
  r = await cmd("daily", [], { user: "3001", perms: NONE });
  check("/daily works before linking", text(r).includes("+5 e⁻") && text(r).includes("link your Lichess"), text(r));
  r = await cmd("link", [o("user", "3001", 6), o("lichess", "Henk_DeKleerkast")]);
  check("linking merges Discord coins into the Lichess account", text(r).includes("Discord coins were added") && text(r).includes("**5** e⁻") && text(r).includes("**8** p⁺"), text(r));
  r = await cmd("give", [o("lichess", "Henk_DeKleerkast"), o("currency", "protons"), o("amount", 3, 4)]);
  check("/give to a Lichess name", text(r).includes("Gave 3 p⁺") && text(r).includes("<@3001>") && text(r).includes("**11** p⁺"), text(r));

  // site arena -> reject
  r = await cmd("payout", [o("link", "0dadfa7f-3fc7-4c46-9dc5-3a76db89aa98")]);
  check("site arena preview", text(r).includes("JakeStateFarm"), text(r).slice(0, 300));
  r = await press("rej:site:0dadfa7f-3fc7-4c46-9dc5-3a76db89aa98");
  check("reject", text(r).includes("Rejected"), text(r).slice(0, 200));
  r = await press("pay:site:0dadfa7f-3fc7-4c46-9dc5-3a76db89aa98");
  check("can't pay after reject", text(r).includes("Rejected"), text(r).slice(0, 200));

  r = await cmd("leaderboard", [o("currency", "protons")]);
  check("/leaderboard", text(r).includes("<@2002>") && text(r).includes("🥇"), text(r));
  r = await cmd("payout", [o("link", "https://lichess.org/tournament/UAphcUKk")]);
  check("unfinished tournament", text(r).includes("hasn't finished"), text(r));
  r = await cmd("config", [{ type: 1, name: "show" }]);
  check("/config show", text(r).includes("Payout mode: **approve**"), text(r));

  // scheduled runs: 1st = install, then backdate to find older team events, then games
  await fetch(`${BASE}/__scheduled`);
  execSync(`npx wrangler d1 execute atomictheorybot --local --command "UPDATE settings SET value='1780000000000' WHERE key='installed_at'"`, { stdio: "ignore" });
  await fetch(`${BASE}/__scheduled`);
  for (let k = 0; k < 40 && (devLog.match(/scan:/g) || []).length < 2; k++) await new Promise((r) => setTimeout(r, 1000));
  check("scheduled run posts new tournaments to the channel", devLog.includes("POST /channels/555/messages"), devLog.slice(-1500));
  check("doubled TC prizes are doubled", /Double Tournament Coins Arena[^]*?🥇[^\n]*\+30 p⁺/.test(devLog), "no +30 for 1st");
  check("scheduled run handles site games", /games: (none new|\d+ new)/.test(devLog), (devLog.match(/scan[^\n]*/g) || []).join(" // ") || devLog.slice(-600));

  // public leaderboard for the website
  const lb = await (await fetch(`${BASE}/leaderboard`)).json();
  check("/leaderboard JSON for the site", lb.protons.some((x) => x.name === "maxwellssilvrhaMMer") && lb.protons.some((x) => x.name === "mss365") && Array.isArray(lb.electrons), JSON.stringify(lb).slice(0, 300));

  // backfill: collect quietly, one summary, approve all, paid over the next runs
  r = await cmd("backfill");
  check("/backfill starts", text(r).includes("Collecting every past tournament"), text(r));
  const runs = async (n, until) => { for (let k = 0; k < n && !until(); k++) { const c = (devLog.match(/scan:/g) || []).length; await fetch(`${BASE}/__scheduled`); for (let w = 0; w < 60 && (devLog.match(/scan:/g) || []).length === c; w++) await new Promise((r) => setTimeout(r, 500)); } };
  await runs(30, () => devLog.includes("backfill ready for review"));
  check("backfill posts one summary to approve", devLog.includes("payall:backfill"), (devLog.match(/scan:[^\n]*/g) || []).slice(-3).join(" // "));
  r = await cmd("backfill");
  const sum = text(r);
  check("summary lists past TC tournaments, not the Valentine's ones", sum.includes("Monthly Atomic Theory Arena") && !sum.includes("Valentine"), sum.slice(0, 600));
  r = await press("payall:backfill");
  check("approve all", text(r).includes("Approved"), text(r).slice(0, 300));
  await runs(30, () => devLog.includes("backfill paid"));
  check("backfill paid out", devLog.includes("backfill paid"), (devLog.match(/scan:[^\n]*/g) || []).slice(-3).join(" // "));
  r = await cmd("balance", [o("user", "2001", 6)]);
  console.log("   Jake after backfill:", (r.data.embeds?.[0]?.fields || []).map((x) => x.value).join(" / "));

  // chat Electrons: 1 per 10 messages, remainder carried over, linked -> Lichess account
  const chat = (c) => fetch(`${BASE}/__test/chat`, { method: "POST", body: JSON.stringify(c) }).then((r) => r.json());
  await chat({ "2001": { n: 25, name: "Jake" }, "4001": { n: 9, name: "Newbie" } });
  await chat({ "2001": { n: 5, name: "Jake" }, "4001": { n: 1, name: "Newbie" } });
  r = await cmd("balance", [o("user", "4001", 6)]);
  check("10 messages = 1 Electron, even unlinked", text(r).includes("**1** e⁻"), text(r));
  r = await cmd("balance", [o("lichess", "JakeStateFarm")]);
  const jakeE = Number((text(r).match(/\*\*(\d+)\*\* e⁻/) || [])[1]);
  check("chat Electrons go to the linked Lichess account (30 msgs = 3)", jakeE >= 3, text(r));

  // alt accounts: an alt's winnings go to the main account
  await fetch(`${BASE}/__test/sql`, { method: "POST", body: "INSERT INTO aliases (alt, main, main_display) VALUES ('mr-best', 'jakestatefarm', 'JakeStateFarm')" });
  r = await cmd("balance", [o("lichess", "JakeStateFarm")]);
  const jakeP0 = Number((text(r).match(/\*\*(\d+)\*\* p⁺/) || [])[1]);
  r = await cmd("give", [o("lichess", "Mr-Best"), o("currency", "protons"), o("amount", 7, 4)]);
  r = await cmd("balance", [o("lichess", "JakeStateFarm")]);
  const jakeP1 = Number((text(r).match(/\*\*(\d+)\*\* p⁺/) || [])[1]);
  check("alt account coins go to the main account", jakeP1 === jakeP0 + 7, jakeP0 + " -> " + jakeP1);

  // titles + breakdown
  const lb2 = await fetch(`${BASE}/leaderboard`).then((x) => x.json());
  const jk = lb2.protons.find((x) => x.name === "JakeStateFarm");
  check("leaderboard shows titles", jk && jk.title === (jk.amount >= 100 ? "Silver Proton" : jk.amount >= 50 ? "Bronze Proton" : "Wood Proton"), JSON.stringify(jk));
  const hist = await fetch(`${BASE}/history?name=maxwellssilvrhaMMer`).then((x) => x.json());
  check("history lists Proton wins with links", hist.protons.some((x) => /3rd in Hyper Championship/.test(x.reason) && /lichess.org\/tournament\/JnxehJVX/.test(x.url)), JSON.stringify(hist).slice(0, 300));
  r = await cmd("config", [{ type: 1, name: "titles", options: [o("protons", "5:Tiny,20:Big")] }]);
  check("/config titles", text(r).includes("5 Tiny, 20 Big"), text(r));
  r = await cmd("balance", [o("lichess", "maxwellssilvrhaMMer")]);
  check("/balance shows titles", text(r).includes("Titles"), text(r));

  // old TC/SC floors: topped up on /link, counting what they already earned
  await fetch(`${BASE}/__test/sql`, { method: "POST", body: "INSERT INTO floors (discord_id, name, protons, electrons) VALUES ('5001', 'Jungle', 50, 20)" });
  r = await cmd("balance", [o("user", "5001", 6)]);
  check("unlinked member sees their old balance waiting", text(r).includes("Old balance waiting") && text(r).includes("**50** p⁺"), text(r));
  r = await cmd("link", [o("user", "5001", 6), o("lichess", "Jungle_Beetle")]);
  check("/link tops up to the old balance", text(r).includes("Topped up") && text(r).includes("**50** p⁺") && text(r).includes("**20** e⁻"), text(r));
  r = await cmd("link", [o("user", "5001", 6), o("lichess", "Jungle_Beetle")]);
  check("floor only applies once", !text(r).includes("Topped up") && text(r).includes("**50** p⁺"), text(r));

  // /alt: the alt's coins move to the main, and future earnings follow
  r = await cmd("give", [o("lichess", "Basilegg"), o("currency", "protons"), o("amount", 4, 4)]);
  r = await cmd("alt", [o("main", "atcly"), o("alt", "Basilegg")]);
  check("/alt moves the alt's coins to the main", text(r).includes("is now an alt of") && text(r).includes("Moved"), text(r));
  r = await cmd("give", [o("lichess", "Basilegg"), o("currency", "electrons"), o("amount", 9, 4)]);
  r = await cmd("balance", [o("lichess", "atcly")]);
  check("alt earnings go to the main after /alt", text(r).includes("**9** e⁻"), text(r));
  const ah = await fetch(`${BASE}/history?name=atcly`).then((x) => x.json());
  check("alt payouts are labelled (as Alt) in the history", ah.protons.some((p) => /\(as Basilegg\)/.test(p.reason)), JSON.stringify(ah.protons).slice(0, 300));

  // /links shows alts, whether or not the main account has a Discord member
  r = await cmd("links");
  check("/links lists alts of unlinked mains at the bottom", /JakeStateFarm/.test(text(r)) && /no linked member[^]*atcly[^]*alt: basilegg/i.test(text(r)), text(r));
  await cmd("link", [o("user", "5009", 6), o("lichess", "atcly")]);
  r = await cmd("links");
  check("/links shows alts beside the linked main", /→ \*\*(\w+)\*\* \(alt: basilegg\)/i.test(text(r)) && !text(r).includes("no linked member"), text(r));
  await cmd("unlink", [o("user", "5009", 6)]);

  // leaderboard pages
  r = await cmd("leaderboard", [o("currency", "protons"), o("page", 2, 4)]);
  check("/leaderboard page 2", /Page 2 of \d+/.test(JSON.stringify(r)) && /`16\.`/.test(text(r)), JSON.stringify(r).slice(0, 300));

  // "P" prize wording
  check("parseTC reads P prizes", JSON.stringify((await import("../src/tournaments.js")).parseTC("1st: 20 P\n2nd: 10 P\n3rd-4th: 5 Protons")) === "[20,10,5,5]", "");

  // /pay: player-to-player Protons
  r = await cmd("balance", [o("lichess", "maxwellssilvrhaMMer")]);
  const maxP0 = Number((text(r).match(/\*\*(\d+)\*\* p⁺/) || [])[1]);
  r = await cmd("pay", [o("amount", 3, 4), o("lichess", "mss365")], { user: "2002", perms: NONE });
  check("/pay sends Protons", text(r).includes("sent **3** p⁺"), text(r));
  r = await cmd("balance", [o("lichess", "maxwellssilvrhaMMer")]);
  check("/pay takes them from the sender", Number((text(r).match(/\*\*(\d+)\*\* p⁺/) || [])[1]) === maxP0 - 3, text(r));
  r = await cmd("pay", [o("amount", 999999, 4), o("lichess", "mss365")], { user: "2002", perms: NONE });
  check("/pay can't overspend", text(r).includes("You only have"), text(r));
  r = await cmd("pay", [o("amount", 1, 4), o("currency", "electrons"), o("lichess", "mss365")], { user: "2001", perms: NONE });
  check("/pay Electrons", text(r).includes("sent **1** e⁻"), text(r));

  // history keeps transfers, starting balances and admin changes apart
  const [srcTo, srcFloor] = await Promise.all(["mss365", "Jungle_Beetle"].map((n) => fetch(`${BASE}/history?name=${n}`).then((x) => x.json())));
  check("history: Electrons from players are 'received'", srcTo.electrons.received === 1 && !srcTo.electrons.other, JSON.stringify(srcTo.electrons));
  check("history: old-bot Electrons are 'start'", srcFloor.electrons.start > 0 && !srcFloor.electrons.other, JSON.stringify(srcFloor.electrons));

  // ---- chips: exchange, rps, blackjack ----
  const C = await import("../src/chips.js");
  const wal = async (user) => { // balances straight from /balance
    const f = (await cmd("balance", [], { user })).data.embeds[0].fields, n = (name) => Number(f.find((x) => x.name === name).value.match(/\*\*([\d,]+)\*\*/)[1].replace(/,/g, ""));
    return { e: n("Electrons"), c: n("Chips") };
  };
  const P = { user: "7001", perms: NONE };
  await cmd("give", [o("user", "7001", 6), o("currency", "electrons"), o("amount", 100, 4)]);
  r = await cmd("exchange", [o("to", "chips"), o("amount", 40, 4)], P);
  let w = await wal("7001");
  check("40 Electrons -> 120 chips", w.e === 60 && w.c === 120, JSON.stringify(w) + text(r));
  r = await cmd("exchange", [o("to", "electrons"), o("amount", 20, 4)], P);
  w = await wal("7001");
  check("20 chips -> 6 Electrons, 2 chips kept", w.e === 66 && w.c === 102 && text(r).includes("extra 2"), JSON.stringify(w) + text(r));
  r = await cmd("exchange", [o("to", "chips"), o("amount", 67, 4)], P);
  check("can't exchange more Electrons than you have", text(r).includes("You only have **66**"), text(r));
  r = await cmd("exchange", [o("to", "electrons"), o("amount", 103, 4)], P);
  w = await wal("7001");
  check("103 chips needs 102: allowed by rounding, never negative", w.c === 0 && w.e === 100, JSON.stringify(w) + text(r));
  r = await cmd("exchange", [o("to", "electrons"), o("amount", 2, 4)], P);
  check("2 chips is too few", text(r).includes("at least 3"), text(r));
  await cmd("exchange", [o("to", "chips"), o("amount", 100, 4)], P); // 300 chips
  await Promise.all(Array.from({ length: 6 }, () => cmd("exchange", [o("to", "electrons"), o("amount", 150, 4)], P)));
  w = await wal("7001");
  check("simultaneous exchanges can't overspend", w.c === 0 && w.e === 100, JSON.stringify(w));
  await cmd("exchange", [o("to", "chips"), o("amount", 100, 4)], P);

  // Protons: one way, with a confirmation
  await cmd("give", [o("lichess", "protonfan"), o("currency", "protons"), o("amount", 1, 4)]);
  await cmd("give", [o("user", "7003", 6), o("currency", "protons"), o("amount", 20, 4)]);
  const Q = { user: "7003", perms: NONE }, pb = async () => { const f = (await cmd("balance", [], Q)).data.embeds[0].fields; return f.slice(0, 3).map((x) => Number(x.value.match(/\*\*([\d,]+)\*\*/)[1])).join(); };
  r = await cmd("exchange", [o("swap", "protons:chips"), o("amount", 5, 4)], Q);
  check("Proton swap asks first and moves nothing yet", text(r).includes("can't be bought back") && r.data.flags === 64 && (await pb()) === "20,0,0", text(r));
  await press("px:no", Q);
  const yes = r.data.components[0].components[0].custom_id;
  r = await press(yes, Q); check("5 Protons -> 30 chips", (await pb()) === "15,0,30" && !r.data.components.length, text(r));
  r = await cmd("exchange", [o("swap", "protons:electrons"), o("amount", 10, 4)], Q); await press(r.data.components[0].components[0].custom_id, Q);
  check("10 Protons -> 20 Electrons", (await pb()) === "5,20,30", await pb());
  r = await cmd("exchange", [o("swap", "protons:chips"), o("amount", 6, 4)], Q); check("can't swap Protons you don't have", text(r).includes("You only have **5**"), text(r));
  r = await press("px:yes:chips:6", Q); check("...even by replaying the button", text(r).includes("You only have") && (await pb()) === "5,20,30", text(r));
  for (const s of ["chips:protons", "electrons:protons"]) r = await cmd("exchange", [o("swap", s), o("amount", 3, 4)], Q);
  check("nothing converts into Protons", text(r).includes("can't be bought") && (await pb()) === "5,20,30", text(r));
  r = await cmd("exchange", [o("swap", "electrons:chips"), o("amount", 20, 4)], Q); check("Electrons -> chips with the new option", (await pb()) === "5,0,90", text(r));

  // rps: balance always moves by exactly the announced result
  let ok = true, seen = new Set(), last = 300;
  for (let k = 0; k < 25; k++) {
    r = await cmd("rps", [o("bet", 5, 4), o("pick", ["rock", "paper", "scissors"][k % 3])], P);
    const d = text(r).includes("You win") ? 5 : text(r).includes("You lose") ? -5 : 0;
    seen.add(d); w = await wal("7001");
    if (w.c !== last + d) ok = false;
    last = w.c;
  }
  check("rps pays what it says", ok && seen.size === 3, JSON.stringify([...seen]));
  r = await cmd("rps", [o("bet", 100000, 4), o("pick", "rock")], P);
  check("rps can't bet more than you have", text(r).includes("You only have"), text(r));

  // blackjack rules
  const v = (s) => C.handValue(s.split(" ")).total, st = (p, q) => C.settle(p.split(" "), q.split(" "), 10);
  check("hand values", v("A♠ K♠") === 21 && v("A♠ A♥ 9♦") === 21 && v("10♠ 5♥ A♦") === 16 && v("K♠ Q♥ 5♦") === 25);
  check("blackjack pays 3:2, push returns, bust loses", st("A♠ K♠", "10♠ 9♥").payout === 25 && st("A♠ K♠", "A♥ Q♥").payout === 10 && st("K♠ Q♥ 5♦", "10♠ 6♥").payout === 0
    && st("10♠ 9♠", "10♥ 6♥ K♥").payout === 20 && st("7♠ 7♥ 7♦", "A♥ Q♥").payout === 0 && st("10♠ 8♠", "10♥ 8♥").payout === 10);
  check("deck is 52 different cards", new Set(C.newDeck()).size === 52);

  // blackjack through Discord: play hands, checking the balance after each one
  ok = true; let hands = 0, why = "", doubled = 0, foreign = null, stale = null;
  for (let k = 0; k < 30; k++) {
    const before = (await wal("7001")).c;
    r = await cmd("blackjack", [o("bet", 4, 4)], P);
    let m = r.data, guard = 0;
    while (m.components && m.components.length && guard++ < 12) {
      const btns = m.components[0].components, hit = btns[0].custom_id;
      if (!foreign) { foreign = text(await press(hit, { user: "7002", perms: NONE })); }
      if (text({ data: m }).includes("??") === false) { ok = false; why = "hole card shown"; }
      const total = Number(m.embeds[0].description.match(/\*\*(\d+)\*\*/)[1]);
      const dbl = btns.find((b) => b.label === "Double" && !b.disabled);
      const id = dbl && k % 4 === 0 ? dbl.custom_id : total < 16 ? hit : btns[1].custom_id;
      if (id === (dbl && dbl.custom_id)) doubled++;
      // double-click: the same button twice at once must only act once
      const [x, y] = await Promise.all([press(id, P), press(id, P)]);
      m = (await press(id, P)).data; // stale click: shows the true state
      if (!m.embeds) { ok = false; why = JSON.stringify([x, y, m]); break; }
    }
    const d = m.embeds[0].description, net = Number(((d.match(/([+-][\d,]+) chips\./) || [])[1] || "0").replace(",", "")), after = (await wal("7001")).c;
    if (after !== before + net) { ok = false; why = before + " " + after + " " + d; }
    hands++;
  }
  check("30 blackjack hands (with double-clicks) balance exactly", ok && hands === 30 && doubled > 0, why + " doubled " + doubled);
  check("nobody else can play your hand", foreign && foreign.includes("not your hand"), String(foreign));
  let m0;
  for (let k = 0; k < 10; k++) { m0 = (await cmd("blackjack", [o("bet", 1, 4)], P)).data; if (m0.components.length) break; }
  r = await cmd("blackjack", [o("bet", 1, 4)], P);
  check("one hand at a time, reopened if you lose it", text(r).includes("already have a hand") && r.data.components.length === 1, text(r));
  await press(m0.components[0].components[1].custom_id, P);

  // website exchange
  const web = (body, h = {}) => fetch(BASE + "/exchange", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://atomicchesstheory.com", ...h }, body: JSON.stringify(body) });
  const as = (n) => ({ Authorization: "Bearer test:" + n });
  await cmd("give", [o("lichess", "webplayer"), o("currency", "electrons"), o("amount", 10, 4)]);
  let wr = await web({ to: "chips", amount: 4 }, as("WebPlayer")), wj = await wr.json();
  check("website exchange", wj.ok && wj.balance.electrons === 6 && wj.balance.chips === 12 && wr.headers.get("access-control-allow-origin") === "https://atomicchesstheory.com", JSON.stringify(wj));
  check("website exchange needs a sign-in", (await web({ to: "chips", amount: 1 })).status === 401);
  check("website rejects a made-up Lichess token", (await web({ to: "chips", amount: 1 }, { Authorization: "Bearer lio_notarealtoken" })).status === 401);
  const bad = [];
  for (const b of [{ to: "chips", amount: -5 }, { to: "chips", amount: 1.5 }, { to: "chips", amount: "abc" }, { to: "protons", amount: 1 }, { to: "chips", amount: 7 }, { amount: 1 }, null]) bad.push((await web(b, as("webplayer"))).status);
  check("website rejects bad amounts", bad.every((x) => x === 400), bad.join());
  const pf = async (b) => { const x = await web(b, as("protonfan")); return { s: x.status, ...(await x.json()) }; };
  const p1 = await pf({ from: "electrons", to: "protons", amount: 2 }), p2 = await pf({ from: "protons", to: "chips", amount: 1 }), p3 = await pf({ from: "protons", to: "electrons", amount: 1 }), p4 = await pf({ from: "constructor", to: "chips", amount: 1 });
  check("website: Protons only go one way", p1.s === 400 && p2.ok && p2.got === 6 && p2.balance.protons === 0 && p2.balance.chips === 6 && p3.s === 400 && p4.s === 400, JSON.stringify([p1, p2, p3, p4]));
  wj = await fetch(BASE + "/history?name=webplayer").then((x) => x.json());
  check("history shows chips and exchanges", wj.chips_total === 12 && wj.electrons.exchange === -4 && wj.electrons_total === 6, JSON.stringify(wj));
  wj = await (await web({ to: "electrons", amount: 3 }, { ...as("webplayer"), Origin: "https://evil.example" })).headers.get("access-control-allow-origin");
  check("other sites aren't allowed to call it", wj === "https://atomicchesstheory.com", wj);

  // linking carries chips over
  const c0 = (await wal("7001")).c;
  r = await cmd("link", [o("user", "7001", 6), o("lichess", "MarcotheTiger")]);
  check("/link moves chips to the Lichess account", (await wal("7001")).c === c0 && c0 > 0, text(r));
} finally {
  try { execSync(process.platform === "win32" ? `taskkill /pid ${dev.pid} /T /F` : `pkill -P ${dev.pid}`, { stdio: "ignore" }); } catch {}
  dev.kill();
  rmSync(".dev.vars", { force: true });
}
console.log("\n" + (devLog.match(/scan:[^\n]*/g) || []).join("\n"));
console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
