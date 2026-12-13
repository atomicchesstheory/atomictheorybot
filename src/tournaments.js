// Reading tournaments from Lichess and atomicchesstheory.com (Supabase), and turning
// final standings into a ranked list: [{ name, played }] best first.

const LI = "https://lichess.org";
const UA = { "User-Agent": "atomictheorybot (Discord bot; github.com/atomicchesstheory/atomictheorybot)" };

async function liJson(path) {
  const r = await fetch(LI + path, { headers: { Accept: "application/json", ...UA } });
  if (!r.ok) throw new Error(`Lichess ${path} -> ${r.status}`);
  return r.json();
}
async function liNdjson(path) {
  const r = await fetch(LI + path, { headers: { Accept: "application/x-ndjson", ...UA } });
  if (!r.ok) throw new Error(`Lichess ${path} -> ${r.status}`);
  return (await r.text()).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

async function sb(env, path) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: env.SUPABASE_KEY, Accept: "application/json" } });
  if (!r.ok) throw new Error(`Site data ${path.split("?")[0]} -> ${r.status}`);
  return r.json();
}

// ---- links ---------------------------------------------------------------------------

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export function parseLink(text) {
  const t = String(text).trim();
  let m = t.match(/lichess\.org\/tournament\/([A-Za-z0-9]{8})/);
  if (m) return { key: `li-arena:${m[1]}`, src: "lichess", kind: "arena", id: m[1] };
  m = t.match(/lichess\.org\/swiss\/([A-Za-z0-9]{8})/);
  if (m) return { key: `li-swiss:${m[1]}`, src: "lichess", kind: "swiss", id: m[1] };
  m = t.match(UUID);
  if (m) return { key: `site:${m[0].toLowerCase()}`, src: "site", id: m[0].toLowerCase() };
  return null;
}

export function loadTournament(env, ref) {
  if (ref.src === "lichess") return ref.kind === "arena" ? lichessArena(ref.id) : lichessSwiss(ref.id);
  return siteTournament(env, ref.id);
}

// ---- Lichess ---------------------------------------------------------------------------

async function lichessArena(id) {
  const t = await liJson(`/api/tournament/${id}`);
  const finished = !!t.isFinished || t.status === 30;
  const base = { key: `li-arena:${id}`, name: t.fullName || id, url: `${LI}/tournament/${id}`, finished,
    finishedAt: typeof t.finishesAt === "number" ? t.finishesAt : t.finishesAt ? Date.parse(t.finishesAt)
      : t.startsAt ? Date.parse(t.startsAt) + (t.minutes || 0) * 60e3 : null, where: "Lichess arena",
    description: t.description || "" };
  if (!finished) return { ...base, players: [] };
  const rows = await liNdjson(`/api/tournament/${id}/results?sheet=true`);
  rows.sort((a, b) => a.rank - b.rank);
  return { ...base, players: rows.map((r) => ({ name: r.username, played: ((r.sheet && r.sheet.scores) || "").length > 0 })) };
}

async function lichessSwiss(id) {
  const t = await liJson(`/api/swiss/${id}`);
  const finished = t.status === "finished";
  const base = { key: `li-swiss:${id}`, name: t.name || id, url: `${LI}/swiss/${id}`, finished,
    finishedAt: t.finishedAt ? Date.parse(t.finishedAt) : null, where: "Lichess swiss",
    description: t.description ?? null }; // the swiss API leaves the description out (null = unknown)
  if (!finished) return { ...base, players: [] };
  const rows = await liNdjson(`/api/swiss/${id}/results`);
  rows.sort((a, b) => a.rank - b.rank);
  return { ...base, players: rows.map((r) => ({ name: r.username, played: r.performance != null || Number(r.points) > 0 })) };
}

// Finished Lichess team tournaments (newest first), as refs.
export async function lichessTeamFinished(env, since, max = 30) {
  const out = [];
  const arenas = await liNdjson(`/api/team/${env.LICHESS_TEAM}/arena?max=${max}`).catch(() => []);
  for (const a of arenas) {
    if (a.status === 30 && (a.finishesAt || 0) >= since) out.push({ key: `li-arena:${a.id}`, src: "lichess", kind: "arena", id: a.id });
  }
  const swiss = await liNdjson(`/api/team/${env.LICHESS_TEAM}/swiss?max=${max}`).catch(() => []);
  for (const s of swiss) {
    // the list has no finish time; a swiss that started (up to 12h) before the bot was set up still counts
    if (s.status === "finished" && Date.parse(s.startsAt) >= since - 12 * 3600e3) out.push({ key: `li-swiss:${s.id}`, src: "lichess", kind: "swiss", id: s.id });
  }
  return out;
}

// ---- atomicchesstheory.com -------------------------------------------------------------

const SETUP_BUCKET = { standard: "atomic", "960": "atomic960", wolfrandom: "wolfrandom" };

function siteEnded(t, now = Date.now()) {
  if (t.status === "cancelled") return false;
  if (t.status === "finished") return true;
  // an arena is over once its clock runs out, even if nobody had the page open to mark it
  if ((t.kind || "arena") === "arena") return now > Date.parse(t.starts_at) + (t.duration_min || 0) * 60e3 + 3 * 60e3;
  return false;
}

async function siteTournament(env, id) {
  const [t] = await sb(env, `tournaments?id=eq.${id}&select=*`);
  if (!t) throw new Error("That tournament doesn't exist on atomicchesstheory.com.");
  const kind = t.kind || "arena";
  const base = { key: `site:${id}`, name: t.name, url: `${env.SITE_URL}/play-online.html#${kind}=${id}`, finished: siteEnded(t),
    finishedAt: Date.parse(t.starts_at) + (t.duration_min || 0) * 60e3, where: `atomicchesstheory.com ${kind}`, creator: t.creator, description: t.description || "" };
  if (!base.finished) return { ...base, players: [] };
  const players = await sb(env, `tournament_players?tournament_id=eq.${id}&select=*`);

  if (kind === "arena") {
    // same order as the site: score, then fewer games, then who joined first
    players.sort((a, b) => b.score - a.score || a.games - b.games || Date.parse(a.joined_at) - Date.parse(b.joined_at));
    return { ...base, players: players.map((p) => ({ name: p.username, played: p.games > 0 })) };
  }

  // swiss: points, then Lichess-style performance rating (same order as the site)
  const pairings = await sb(env, `tournament_pairings?tournament_id=eq.${id}&select=*&order=round.asc,board.asc`);
  const names = players.map((p) => p.username);
  const bucket = (t.variants || []).length === 1 ? t.variants[0] : SETUP_BUCKET[t.setup] || "atomic";
  const ratings = {};
  if (names.length) {
    const rows = await sb(env, `ratings?select=username,rating&bucket=eq.${encodeURIComponent(bucket)}&username=in.(${names.map((n) => `"${n}"`).map(encodeURIComponent).join(",")})`);
    for (const r of rows) ratings[r.username] = Math.round(r.rating);
  }
  const rating = (u) => ratings[u] ?? 1500;
  const pts = {}, perf = {}, n = {};
  players.forEach((p) => { pts[p.username] = Number(p.points) || 0; });
  for (const pr of pairings) {
    if (!pr.black || !["white", "black", "draw"].includes(pr.result)) continue;
    for (const [u, opp, snap, col] of [[pr.white, pr.black, pr.black_rating, "white"], [pr.black, pr.white, pr.white_rating, "black"]]) {
      const v = (snap != null ? Number(snap) : rating(opp)) + (pr.result === "draw" ? 0 : pr.result === col ? 500 : -500);
      n[u] = (n[u] || 0) + 1;
      perf[u] = Math.round(((perf[u] || 0) * (n[u] - 1) + v) / n[u]);
    }
  }
  const byName = (a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0);
  const key = (u) => (perf[u] != null ? perf[u] : rating(u)); // no games yet: rating
  players.sort((a, b) => pts[b.username] - pts[a.username] || key(b.username) - key(a.username) || byName(a, b));
  return { ...base, players: players.map((p) => ({ name: p.username, played: (n[p.username] || 0) > 0 })) };
}

// Site tournaments that have ended since `since`, as refs.
export async function siteFinished(env, since, max = 30) {
  const from = new Date(since - 24 * 3600e3).toISOString();
  const rows = await sb(env, `tournaments?select=id,kind,status,starts_at,duration_min&status=neq.cancelled&starts_at=gte.${encodeURIComponent(from)}&order=starts_at.desc&limit=${max}`).catch(() => []);
  return rows.filter((t) => siteEnded(t) && Date.parse(t.starts_at) + (t.duration_min || 0) * 60e3 >= since - 12 * 3600e3)
    .map((t) => ({ key: `site:${t.id}`, src: "site", id: t.id }));
}

// ---- finished site games (for Electrons) -----------------------------------------------

// Finished games on atomicchesstheory.com created since `sinceIso`:
// [{ id, players: { lowercaseName: { res: "win" | "draw" | "loss", name } } }] (Hand & Brain partners share the result).
export async function siteFinishedGames(env, sinceIso) {
  const q = `status=in.(white,black,draw)&created_at=gte.${encodeURIComponent(sinceIso)}&order=created_at.asc&limit=1000`;
  const [main, trios] = await Promise.all([
    sb(env, `games?select=id,white,black,white_brain,black_brain,status&${q}`),
    sb(env, `trios_games?select=id,white,black,status&${q}`).catch(() => []),
  ]);
  const out = [];
  for (const g of [...main, ...trios]) {
    const w = [g.white, g.white_brain].filter(Boolean), bl = [g.black, g.black_brain].filter(Boolean);
    if (!w.length || !bl.length || w.some((n) => bl.includes(n))) continue; // ignore games against yourself
    const res = (side) => (g.status === "draw" ? "draw" : g.status === side ? "win" : "loss");
    const players = {};
    for (const n of w) players[n.toLowerCase()] = { res: res("white"), name: n };
    for (const n of bl) players[n.toLowerCase()] = { res: res("black"), name: n };
    out.push({ id: g.id, players });
  }
  return out;
}

// Look up a Lichess account: { id, username } or null if it doesn't exist.
// Uses /api/users/status (Lichess rate-limits /api/user/{name} from Cloudflare's shared IPs).
export async function lichessUser(name) {
  const clean = String(name).trim();
  if (!/^[A-Za-z0-9_-]{2,30}$/.test(clean)) return null;
  const r = await fetch(`${LI}/api/users/status?ids=${encodeURIComponent(clean.toLowerCase())}`, { headers: UA });
  if (r.ok) {
    const [u] = await r.json();
    return u ? { id: u.id, username: u.name } : null;
  }
  const r2 = await fetch(`${LI}/api/user/${encodeURIComponent(clean)}`, { headers: UA });
  if (r2.status === 404) return null;
  if (!r2.ok) throw new Error(`Lichess is not responding (${r2.status}). Try again in a minute.`);
  const u = await r2.json();
  return u.disabled ? null : { id: u.id, username: u.username };
}

// ---- TC prizes in descriptions ----------------------------------------------------------
// Reads lines like "1st: 15 P", "4th-10th: 2 P" (P = Protons; the old "TC" wording still works). "doubled" /
// "tripled" anywhere in the text multiplies them. Returns [1st, 2nd, ...] or null.
export function parseTC(text) {
  if (!text) return null;
  const prizes = [];
  const re = /(\d+)\s*(?:st|nd|rd|th)?(?:\s*(?:-|–|to)\s*(\d+)\s*(?:st|nd|rd|th)?)?\s*(?:place)?\s*[:=\-–]\s*(\d+)\s*(?:TC|tournament coins?|P|p⁺|protons?)(?![\w])/gi;
  let m;
  while ((m = re.exec(text))) {
    const from = Number(m[1]), to = Number(m[2] || m[1]), amt = Number(m[3]);
    if (from < 1 || to < from || to > 500) continue;
    for (let r = from; r <= to; r++) prizes[r - 1] = amt;
  }
  if (!prizes.length) return null;
  const mult = /\btripled?\b/i.test(text) ? 3 : /\bdoubled?\b/i.test(text) ? 2 : 1;
  return Array.from(prizes, (p) => (p || 0) * mult);
}
