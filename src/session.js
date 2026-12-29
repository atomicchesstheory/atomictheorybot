// Website sign-in for the wager games. The site trades its Lichess token once for a short
// signed pass, so Lichess isn't asked about every click and never sees the games.

import { json } from "./discord.js";

const ORIGINS = ["https://atomicchesstheory.com", "https://www.atomicchesstheory.com"];
export const originOk = (request, env) => {
  const o = request.headers.get("Origin") || "";
  return ORIGINS.includes(o) || (!!env.DRY_RUN && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o));
};

// Wraps a POST handler with the site's CORS rules. handler(request, body) -> { status?, ...data }
export async function siteEndpoint(request, env, handler, method = "POST") {
  const cors = { "Access-Control-Allow-Origin": originOk(request, env) ? request.headers.get("Origin") : ORIGINS[0], Vary: "Origin", "Cache-Control": "no-store" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": method, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" } });
  const send = (obj, status = 200) => { const r = json(obj, status); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; };
  if (request.method !== method) return send({ error: method + " only" }, 405);
  let body = null;
  if (method === "POST") { try { body = await request.json(); } catch {} if (!body || typeof body !== "object") return send({ error: "Bad request." }, 400); }
  try { const { status, ...out } = await handler(body); return send(out, status); }
  catch (e) { console.error(e); return send({ error: "Something went wrong. Try again in a moment." }, 500); }
}

const bearer = (request) => (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();

// Whose Lichess token is this? Asks Lichess; the token isn't stored or logged. null = not valid.
export async function lichessFromToken(env, token) {
  if (!token || token.length > 200 || /[\s,]/.test(token)) return null;
  if (env.DRY_RUN && token.startsWith("test:")) return token.slice(5).toLowerCase(); // local tests only
  const r = await fetch("https://lichess.org/api/token/test", {
    method: "POST", headers: { "Content-Type": "text/plain", "User-Agent": "atomictheorybot (Discord bot; github.com/atomicchesstheory/atomictheorybot)" }, body: token,
  });
  if (!r.ok) throw new Error("lichess " + r.status);
  const info = (await r.json())[token];
  if (!info || !info.userId || (info.expires && info.expires < Date.now())) return null;
  return String(info.userId).toLowerCase();
}

let keyCache = null;
async function key(env) {
  if (keyCache) return keyCache;
  const fresh = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('session_key', ?)").bind(fresh).run();
  const { value } = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_key'").first();
  return (keyCache = await crypto.subtle.importKey("raw", new TextEncoder().encode(value), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
}
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// POST /session (Authorization: Bearer <Lichess token>) -> { session, name }
export async function openSession(request, env, body) {
  let id;
  try { id = await lichessFromToken(env, bearer(request)); }
  catch (e) { console.error("token check: " + e.message); return { status: 503, error: "Lichess isn't answering right now. Try again in a minute." }; }
  if (!id) return { status: 401, error: "Your Lichess sign-in has expired. Sign out and back in, then try again." };
  const alias = await env.DB.prepare("SELECT main, main_display FROM aliases WHERE alt = ?").bind(id).first(); // alts play with the main account's chips
  const name = alias ? alias.main_display : String(body.name || "").toLowerCase() === id ? body.name : id; // proper capitals, only if it's really them
  const payload = b64(new TextEncoder().encode(JSON.stringify({ a: alias ? alias.main : id, n: name, e: Date.now() + 12 * 3600e3 })));
  const sig = b64(await crypto.subtle.sign("HMAC", await key(env), new TextEncoder().encode(payload)));
  return { session: payload + "." + sig, name };
}

// { acct, name } for a valid pass, else null.
export async function readSession(env, pass) {
  try {
    const [payload, sig] = String(pass || "").split(".");
    if (!sig || !(await crypto.subtle.verify("HMAC", await key(env), unb64(sig), new TextEncoder().encode(payload)))) return null;
    const p = JSON.parse(new TextDecoder().decode(unb64(payload)));
    return p.e > Date.now() ? { acct: p.a, name: p.n } : null;
  } catch { return null; }
}
export const sessionOf = (request, env) => readSession(env, bearer(request));
