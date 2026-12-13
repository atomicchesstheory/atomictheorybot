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
} finally {
  try { execSync(process.platform === "win32" ? `taskkill /pid ${dev.pid} /T /F` : `pkill -P ${dev.pid}`, { stdio: "ignore" }); } catch {}
  dev.kill();
  rmSync(".dev.vars", { force: true });
}
console.log("\n" + (devLog.match(/scan:[^\n]*/g) || []).join("\n"));
console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
