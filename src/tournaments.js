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
    finishedAt: typeof t.finishesAt === "number" ? t.finishesAt : t.finishesAt ? Date.parse(t.finishesAt) : null, where: "Lichess arena" };
  if (!finished) return { ...base, players: [] };
  const rows = await liNdjson(`/api/tournament/${id}/results?sheet=true`);
  rows.sort((a, b) => a.rank - b.rank);
  return { ...base, players: rows.map((r) => ({ name: r.username, played: ((r.sheet && r.sheet.scores) || "").length > 0 })) };
}

async function lichessSwiss(id) {
  const t = await liJson(`/api/swiss/${id}`);
  const finished = t.status === "finished";
  const base = { key: `li-swiss:${id}`, name: t.name || id, url: `${LI}/swiss/${id}`, finished,
    finishedAt: t.finishedAt ? Date.parse(t.finishedAt) : null, where: "Lichess swiss" };
  if (!finished) return { ...base, players: [] };
  const rows = await liNdjson(`/api/swiss/${id}/results`);
  rows.sort((a, b) => a.rank - b.rank);
  return { ...base, players: rows.map((r) => ({ name: r.username, played: r.performance != null || Number(r.points) > 0 })) };
}

// Finished Lichess team tournaments (newest first), as refs.
export async function lichessTeamFinished(env, since) {
  const out = [];
  const arenas = await liNdjson(`/api/team/${env.LICHESS_TEAM}/arena?max=30`).catch(() => []);
  for (const a of arenas) {
    if (a.status === 30 && (a.finishesAt || 0) >= since) out.push({ key: `li-arena:${a.id}`, src: "lichess", kind: "arena", id: a.id });
  }
  const swiss = await liNdjson(`/api/team/${env.LICHESS_TEAM}/swiss?max=30`).catch(() => []);
  for (const s of swiss) {
    // the list has no finish time; a swiss that started (up to 12h) before the bot was set up still counts
    if (s.status === "finished" && Date.parse(s.startsAt) >= since - 12 * 3600e3) out.push({ key: `li-swiss:${s.id}`, src: "lichess", kind: "swiss", id: s.id });
  }
  return out;
}

// ---- atomicchesstheory.com -------------------------------------------------------------

const SETUP_BUCKET = { standard: "atomic", "960": "atomic960", wolfrandom: "wolfrandom" };
// Swiss events that began before this keep Sonneborn-Berger as the tiebreak (same as the site).
const SWISS_PERF_TIEBREAK_FROM = Date.parse("2026-12-05T05:00:00Z");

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
    finishedAt: Date.parse(t.starts_at) + (t.duration_min || 0) * 60e3, where: `atomicchesstheory.com ${kind}`, creator: t.creator };
  if (!base.finished) return { ...base, players: [] };
  const players = await sb(env, `tournament_players?tournament_id=eq.${id}&select=*`);

  if (kind === "arena") {
    // same order as the site: score, then fewer games, then who joined first
    players.sort((a, b) => b.score - a.score || a.games - b.games || Date.parse(a.joined_at) - Date.parse(b.joined_at));
    return { ...base, players: players.map((p) => ({ name: p.username, played: p.games > 0 })) };
  }

  // swiss: points, then Lichess-style performance (or Sonneborn-Berger for older events)
  const pairings = await sb(env, `tournament_pairings?tournament_id=eq.${id}&select=*&order=round.asc,board.asc`);
  const names = players.map((p) => p.username);
  const bucket = (t.variants || []).length === 1 ? t.variants[0] : SETUP_BUCKET[t.setup] || "atomic";
  const ratings = {};
  if (names.length) {
    const rows = await sb(env, `ratings?select=username,rating&bucket=eq.${encodeURIComponent(bucket)}&username=in.(${names.map((n) => `"${n}"`).map(encodeURIComponent).join(",")})`);
    for (const r of rows) ratings[r.username] = Math.round(r.rating);
  }
  const rating = (u) => ratings[u] ?? 1500;
  const pts = {}, perf = {}, n = {}, sob = {};
  players.forEach((p) => { pts[p.username] = Number(p.points) || 0; sob[p.username] = 0; });
  for (const pr of pairings) {
    if (!pr.black || !["white", "black", "draw"].includes(pr.result)) continue;
    for (const [u, opp, snap, col] of [[pr.white, pr.black, pr.black_rating, "white"], [pr.black, pr.white, pr.white_rating, "black"]]) {
      const v = (snap != null ? Number(snap) : rating(opp)) + (pr.result === "draw" ? 0 : pr.result === col ? 500 : -500);
      n[u] = (n[u] || 0) + 1;
      perf[u] = Math.round(((perf[u] || 0) * (n[u] - 1) + v) / n[u]);
    }
    if (pr.result === "white") sob[pr.white] += pts[pr.black] || 0;
    else if (pr.result === "black") sob[pr.black] += pts[pr.white] || 0;
    else { sob[pr.white] += (pts[pr.black] || 0) / 2; sob[pr.black] += (pts[pr.white] || 0) / 2; }
  }
  const byName = (a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0);
  const legacy = Date.parse(t.starts_at) < SWISS_PERF_TIEBREAK_FROM;
  const key = (u) => (perf[u] != null ? perf[u] : rating(u));
  players.sort((a, b) => pts[b.username] - pts[a.username] ||
    (legacy ? sob[b.username] - sob[a.username] || rating(b.username) - rating(a.username) : key(b.username) - key(a.username)) || byName(a, b));
  return { ...base, players: players.map((p) => ({ name: p.username, played: (n[p.username] || 0) > 0 })) };
}

// Site tournaments that have ended since `since`, as refs.
export async function siteFinished(env, since) {
  const from = new Date(since - 24 * 3600e3).toISOString();
  const rows = await sb(env, `tournaments?select=id,kind,status,starts_at,duration_min&status=neq.cancelled&starts_at=gte.${encodeURIComponent(from)}&order=starts_at.desc&limit=30`).catch(() => []);
  return rows.filter((t) => siteEnded(t) && Date.parse(t.starts_at) + (t.duration_min || 0) * 60e3 >= since - 12 * 3600e3)
    .map((t) => ({ key: `site:${t.id}`, src: "site", id: t.id }));
}

// ---- game counts (for Electrons) ---------------------------------------------------------

// { lowercaseName: atomicGamesOnLichess }
export async function lichessGameCounts(names) {
  const out = {};
  for (let i = 0; i < names.length; i += 300) {
    const r = await fetch(`${LI}/api/users`, { method: "POST", headers: { "Content-Type": "text/plain", ...UA }, body: names.slice(i, i + 300).join(",") });
    if (!r.ok) continue;
    for (const u of await r.json()) out[u.id] = (u.perfs && u.perfs.atomic && u.perfs.atomic.games) || 0;
  }
  return out;
}

// { lowercaseName: ratedGamesOnSite } (all variants)
export async function siteGameCounts(env, names) {
  const out = {};
  for (let i = 0; i < names.length; i += 100) {
    const list = names.slice(i, i + 100).map((n) => encodeURIComponent(`"${n}"`)).join(",");
    const rows = await sb(env, `ratings?select=username,games&username=in.(${list})`).catch(() => []);
    for (const r of rows) out[r.username.toLowerCase()] = (out[r.username.toLowerCase()] || 0) + (r.games || 0);
  }
  return out;
}

export async function lichessUser(name) {
  const r = await fetch(`${LI}/api/user/${encodeURIComponent(name)}`, { headers: UA });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Lichess is not responding (${r.status}). Try again in a minute.`);
  const u = await r.json();
  return u.disabled ? null : u;
}
