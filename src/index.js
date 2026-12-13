// Atomic Theory Discord bot — Cloudflare Worker entry point.
//   POST /             Discord interactions (slash commands, buttons)
//   scheduled (cron)   find finished tournaments, post/pay them, award game Electrons

import { verifyRequest, json } from "./discord.js";
import { handleInteraction } from "./handlers.js";
import { scan, leaderboardData } from "./payouts.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/leaderboard") {
      // public, read-only: used by the leaderboard tabs on atomicchesstheory.com
      return new Response(JSON.stringify(await leaderboardData(env)), { headers: {
        "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" } });
    }
    if (request.method === "GET") return new Response("Atomic Theory bot is running ⚛", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    if (request.method !== "POST" || url.pathname !== "/") return new Response("Not found", { status: 404 });
    const body = await verifyRequest(request, env.PUBLIC_KEY);
    if (body == null) return new Response("Bad request signature", { status: 401 });
    return json(await handleInteraction(JSON.parse(body), env, ctx));
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(scan(env, { forceGames: !!env.DRY_RUN }).then((log) => console.log("scan:", log.join(" | "))).catch((e) => console.error("scan failed", e)));
  },
};
