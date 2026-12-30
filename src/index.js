// Atomic Theory Discord bot — Cloudflare Worker entry point.
//   POST /             Discord interactions (slash commands, buttons)
//   scheduled (cron)   find finished tournaments, post/pay them, award game Electrons

import { verifyRequest, json } from "./discord.js";
import { handleInteraction } from "./handlers.js";
import { scan, leaderboardData, historyData } from "./payouts.js";
import { scanChat, creditChat } from "./chat.js";
import { syncTitles } from "./titles.js";
import { getSettings } from "./db.js";
import { exchangeFromSite } from "./chips.js";
import { siteEndpoint, openSession, sessionOf, originOk } from "./session.js";
import { wager, liveRounds } from "./wagers.js";
import { recentBets, react, replayOf, betStats } from "./bets.js";
import { graphsData, dailyGraphs } from "./graphs.js";
import { topForSite, dailyChipIncome } from "./income.js";
import { TABLES } from "./pokertable.js";
import { croupier } from "./croupier.js";

export { PokerTable } from "./pokertable.js";
export { Room } from "./room.js";
export { Croupier } from "./croupier.js";

const table = (env, n) => env.POKER.get(env.POKER.idFromName("table" + n));

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/leaderboard") {
      // public, read-only: used by the leaderboard tabs on atomicchesstheory.com
      return new Response(JSON.stringify(await leaderboardData(env)), { headers: {
        "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" } });
    }
    if (request.method === "GET" && url.pathname === "/history") {
      // public, read-only: how one player earned their coins (Currencies page breakdown)
      return new Response(JSON.stringify(await historyData(env, url.searchParams.get("name") || "")), { headers: {
        "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" } });
    }
    if (request.method === "GET" && url.pathname === "/graphs") {
      // public, read-only: the Graphs tab on the Currencies page, saved once a day
      const saved = await graphsData(env);
      return new Response(saved || '{"error":"Not ready yet."}', { status: saved ? 200 : 404, headers: {
        "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": saved ? "public, max-age=600" : "no-store" } });
    }
    if (request.method === "GET" && (url.pathname === "/top" || url.pathname === "/replay")) {
      // public, read-only: biggest wins and replays on the Bet History page
      const out = url.pathname === "/top" ? await topForSite(env) : await replayOf(env, (url.searchParams.get("id") || "").slice(0, 60));
      return new Response(JSON.stringify(out || { error: "That bet is gone." }), { status: out ? 200 : 404, headers: {
        "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=30" } });
    }
    // website: swap Electrons and chips, sign in for the games, play them
    if (url.pathname === "/exchange") return siteEndpoint(request, env, (body) => exchangeFromSite(request, env, body));
    if (url.pathname === "/session") return siteEndpoint(request, env, (body) => openSession(request, env, body));
    if (url.pathname === "/wager") return siteEndpoint(request, env, async (body) => wager(env, await sessionOf(request, env), body));
    if (url.pathname === "/bets") return siteEndpoint(request, env, async (body) => recentBets(env, await sessionOf(request, env), body));
    if (url.pathname === "/betstats") return siteEndpoint(request, env, async () => betStats(env, await sessionOf(request, env), async (acct) => // your own only
      (await Promise.all(TABLES.map(async (n) => (await (await table(env, n).fetch(`https://do/info/${n}?acct=${encodeURIComponent(acct)}`)).json()).chips))).reduce((a, c) => a + c, 0)));
    if (url.pathname === "/react") return siteEndpoint(request, env, async (body) => react(env, await sessionOf(request, env), body));
    const tables = () => Promise.all(TABLES.map(async (n) => ({ n, ...(await (await table(env, n).fetch("https://do/info/" + n)).json()) })));
    if (url.pathname === "/poker") return siteEndpoint(request, env, async () => ({ tables: await tables() }), "GET");
    if (url.pathname === "/live") return siteEndpoint(request, env, async () => { // everyone playing now; ?rounds=1 leaves the poker tables out
      const [t, rounds] = await Promise.all([url.searchParams.has("rounds") ? null : tables(), liveRounds(env)]);
      return { ...(t ? { tables: t } : {}), rounds };
    }, "GET");
    const pt = url.pathname.match(/^\/poker\/(\d)$/);
    if (pt && TABLES.includes(Number(pt[1]))) return originOk(request, env) ? table(env, pt[1]).fetch(request) : new Response("Forbidden", { status: 403 });
    const rm = url.pathname.match(/^\/room\/([\w-]{2,30})$/); // comments and reactions around one player's bets
    if (rm) {
      if (!originOk(request, env)) return new Response("Forbidden", { status: 403 });
      const name = rm[1].toLowerCase(), alt = await env.DB.prepare("SELECT main FROM aliases WHERE alt = ?").bind(name).first();
      return env.ROOM.get(env.ROOM.idFromName(alt ? alt.main : name)).fetch(request);
    }
    if (env.DRY_RUN && url.pathname === "/__test/lottery") return croupier(env, "lottery").fetch("https://do/lottery?now=1&t=" + (url.searchParams.get("t") || "") + (url.searchParams.has("old") ? "&old=1" : "")); // local tests only
    if (env.DRY_RUN && request.method === "POST" && url.pathname === "/__test/chat") { // local tests only
      return json({ result: await creditChat(env, await getSettings(env), await request.json()) });
    }
    if (env.DRY_RUN && url.pathname === "/__test/graphs") return json({ result: await dailyGraphs(env, await getSettings(env)) }); // local tests only
    if (env.DRY_RUN && url.pathname === "/__test/income") return json({ result: await dailyChipIncome(env, await getSettings(env)) }); // local tests only
    if (env.DRY_RUN && request.method === "POST" && url.pathname === "/__test/sql") { // local tests only
      await env.DB.prepare(await request.text()).run();
      return json({ ok: true });
    }
    if (request.method === "GET") return new Response("Atomic Theory bot is running ⚛", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    if (request.method !== "POST" || url.pathname !== "/") return new Response("Not found", { status: 404 });
    const body = await verifyRequest(request, env.PUBLIC_KEY);
    if (body == null) return new Response("Bad request signature", { status: 401 });
    return json(await handleInteraction(JSON.parse(body), env, ctx));
  },

  async scheduled(event, env, ctx) {
    if (event.cron === "2-59/10 * * * *") {
      ctx.waitUntil(syncTitles(env).then((r) => console.log(r)).catch((e) => console.error("titles failed", e)));
      return;
    }
    if (event.cron === "5-59/10 * * * *") {
      ctx.waitUntil(scanChat(env).then((r) => console.log(r)).catch((e) => console.error("chat failed", e)));
      return;
    }
    ctx.waitUntil(scan(env, { forceGames: !!env.DRY_RUN }).then((log) => console.log("scan:", log.join(" | "))).catch((e) => console.error("scan failed", e)));
  },
};
