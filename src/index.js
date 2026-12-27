// Atomic Theory Discord bot — Cloudflare Worker entry point.
//   POST /             Discord interactions (slash commands, buttons)
//   scheduled (cron)   find finished tournaments, post/pay them, award game Electrons

import { verifyRequest, json } from "./discord.js";
import { handleInteraction } from "./handlers.js";
import { scan, leaderboardData, historyData } from "./payouts.js";
import { scanChat, creditChat } from "./chat.js";
import { syncTitles } from "./titles.js";
import { getSettings } from "./db.js";
import { exchangeEndpoint } from "./chips.js";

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
    if (url.pathname === "/exchange") return exchangeEndpoint(request, env); // website: swap Electrons and chips
    if (env.DRY_RUN && request.method === "POST" && url.pathname === "/__test/chat") { // local tests only
      return json({ result: await creditChat(env, await getSettings(env), await request.json()) });
    }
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
