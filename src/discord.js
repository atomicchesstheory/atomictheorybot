// Discord plumbing: request signature check, REST calls, and response helpers.

const API = "https://discord.com/api/v10";
const enc = new TextEncoder();

function hexBytes(h) {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

let keyCache = null;
// Returns the raw body if the request really came from Discord, otherwise null.
export async function verifyRequest(request, publicKey) {
  const sig = request.headers.get("x-signature-ed25519");
  const ts = request.headers.get("x-signature-timestamp");
  const body = await request.text();
  if (!sig || !ts || !/^[0-9a-f]+$/i.test(sig)) return null;
  if (!keyCache || keyCache.pk !== publicKey) {
    keyCache = { pk: publicKey, key: await crypto.subtle.importKey("raw", hexBytes(publicKey), { name: "Ed25519" }, false, ["verify"]) };
  }
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, keyCache.key, hexBytes(sig), enc.encode(ts + body));
  return ok ? body : null;
}

// Bot-authenticated REST call. Without a token (local testing) it only logs.
export async function api(env, method, path, body) {
  if (!env.DISCORD_TOKEN || env.DRY_RUN) {
    console.log(`[dry] ${method} ${path} ${body ? JSON.stringify(body).slice(0, 2000) : ""}`);
    return { id: "dry" };
  }
  const r = await fetch(API + path, {
    method,
    headers: {
      Authorization: "Bot " + env.DISCORD_TOKEN,
      "Content-Type": "application/json",
      "User-Agent": "DiscordBot (https://github.com/atomicchesstheory/atomictheorybot, 1.0)",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Discord ${method} ${path} -> ${r.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

// Replace a deferred reply (uses the interaction token, not the bot token).
export async function editReply(env, token, data) {
  if (env.DRY_RUN) { console.log("[dry] editReply " + JSON.stringify(data).slice(0, 3000)); return; }
  await fetch(`${API}/webhooks/${env.APP_ID}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ allowed_mentions: { parse: [] }, ...data }),
  });
}

export const RESPONSE = { PONG: 1, MESSAGE: 4, DEFER: 5, UPDATE: 7 };
export const EPHEMERAL = 64;

export const reply = (data, ephemeral = false) => ({
  type: RESPONSE.MESSAGE,
  data: { allowed_mentions: { parse: [] }, ...(typeof data === "string" ? { content: data } : data), ...(ephemeral ? { flags: EPHEMERAL } : {}) },
});

export function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}
