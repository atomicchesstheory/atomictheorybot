// Titles: Discord roles earned from Protons and Electrons. Two ladders, and each member
// holds only the highest title they've reached on each one. Shown on the website too.

import { api } from "./discord.js";
import { getSettings, setSetting } from "./db.js";

// role colour by league tier (Wooden, Bronze, Silver, Gold, Platinum, Diamond); other names cycle
const TIER_COLORS = { wood: 0x9c6b3c, bronze: 0xcd7f32, silver: 0xc0c7d0, gold: 0xf5c542, platinum: 0x5fd3c6, diamond: 0x7fd8ff };
const FALLBACK = [0x9c6b3c, 0xcd7f32, 0xc0c7d0, 0xf5c542, 0x5fd3c6, 0x7fd8ff];
export function tierColor(name, index) {
  const k = Object.keys(TIER_COLORS).find((t) => name.toLowerCase().includes(t));
  return k ? TIER_COLORS[k] : FALLBACK[index % FALLBACK.length];
}

// "10:Quark,50:Proton" -> [{ at: 10, name: "Quark" }, ...] sorted by amount
export function parseLadder(text) {
  return String(text || "").split(",").map((p) => {
    const m = p.trim().match(/^(\d+)\s*[:=]\s*(.+)$/);
    return m ? { at: Number(m[1]), name: m[2].trim().slice(0, 90) } : null;
  }).filter(Boolean).sort((a, b) => a.at - b.at);
}

export function titleFor(ladder, amount) {
  let t = null;
  for (const step of ladder) if (amount >= step.at) t = step;
  return t ? t.name : null;
}

export const laddersOf = (s) => ({ protons: parseLadder(s.titles_protons), electrons: parseLadder(s.titles_electrons) });

// Titles for every linked member: [{ discord_id, names: [protonTitle, electronTitle] }]
async function wanted(env, s) {
  const lad = laddersOf(s);
  const { results } = await env.DB.prepare(`SELECT l.discord_id, COALESCE(b.protons, 0) AS p, COALESCE(b.electrons, 0) AS e
    FROM links l LEFT JOIN balances b ON b.acct = l.lichess`).all();
  const out = {};
  for (const r of results) {
    const t = [titleFor(lad.protons, r.p), titleFor(lad.electrons, r.e)].filter(Boolean);
    const league = leagueOf(t);
    out[r.discord_id] = league ? [...t, league] : t;
  }
  return out;
}

// The overall league role ("Silver") = the best tier across both ladders. These six roles
// are hoisted (shown separately) and ordered Diamond > … > Wooden so the member list sorts by league.
export const LEAGUES = ["Wood", "Bronze", "Silver", "Gold", "Platinum", "Diamond"];
// old role names -> new ones (renamed in place in Discord so members keep their roles)
const RENAMES = { "Wooden": "Wood", "Wooden Proton": "Wood Proton", "Wooden Electron": "Wood Electron" };
export function leagueOf(titles) {
  let best = -1;
  for (const t of titles) LEAGUES.forEach((L, i) => { if (t.toLowerCase().includes(L.toLowerCase()) && i > best) best = i; });
  return best >= 0 ? LEAGUES[best] : null;
}

const MAX_CHANGES = 40; // free plan: ~50 requests per run

// Give/take roles so each linked member has exactly their current titles.
// The `titles` table remembers what the bot gave, so it never touches other roles.
export async function syncTitles(env) {
  const s = await getSettings(env);
  if (s.titles_on !== "1") return "titles: off";
  if (!env.DISCORD_TOKEN || env.DRY_RUN) return "titles: no token";
  const guilds = String(env.GUILD_ID || "").split(",").map((g) => g.trim()).filter(Boolean);
  const want = await wanted(env, s);
  const lad = laddersOf(s);
  const allNames = new Map();
  for (const steps of Object.values(lad)) steps.forEach((st, i) => allNames.set(st.name, tierColor(st.name, i)));
  LEAGUES.forEach((L, i) => allNames.set(L, tierColor(L, i)));
  const { results: given } = await env.DB.prepare("SELECT guild, discord_id, role_name, absent_at FROM titles").all();
  let changes = 0;
  const log = [];
  for (const g of guilds) {
    if (changes >= MAX_CHANGES) break;
    // find or create the title roles in this server
    let roles;
    try { roles = await api(env, "GET", `/guilds/${g}/roles`); } catch (e) { log.push(`${g}: ${e.message.slice(0, 80)}`); continue; }
    for (const r of roles) {
      const to = RENAMES[r.name];
      if (to && !roles.some((x) => x.name === to)) {
        await api(env, "PATCH", `/guilds/${g}/roles/${r.id}`, { name: to }); changes++;
        await env.DB.prepare("UPDATE titles SET role_name = ? WHERE guild = ? AND role_name = ?").bind(to, g, r.name).run();
        for (const x of given) if (x.guild === g && x.role_name === r.name) x.role_name = to;
        r.name = to;
      }
    }
    const idOf = {};
    for (const r of roles) if (allNames.has(r.name)) idOf[r.name] = r.id;
    let newLeague = false;
    const mine = given.filter((x) => x.guild === g);
    const have = {};
    for (const x of mine) (have[x.discord_id] = have[x.discord_id] || []).push(x);
    const members = new Set([...Object.keys(want), ...Object.keys(have)]);
    for (const id of members) {
      if (changes >= MAX_CHANGES) break;
      const target = want[id] || [];
      const cur = have[id] || [];
      // skip members who aren't in this server (checked again once a day)
      if (cur.some((x) => x.absent_at && Date.now() - x.absent_at < 864e5)) continue;
      const add = target.filter((n) => !cur.some((x) => x.role_name === n && !x.absent_at));
      const remove = cur.filter((x) => x.role_name !== "*" && !target.includes(x.role_name));
      try {
        for (const x of remove) {
          if (idOf[x.role_name]) { await api(env, "DELETE", `/guilds/${g}/members/${id}/roles/${idOf[x.role_name]}`).catch(ignore404); changes++; }
          await env.DB.prepare("DELETE FROM titles WHERE guild = ? AND discord_id = ? AND role_name = ?").bind(g, id, x.role_name).run();
        }
        for (const n of add) {
          if (!idOf[n]) {
            const league = LEAGUES.includes(n);
            const made = await api(env, "POST", `/guilds/${g}/roles`, { name: n, color: allNames.get(n), mentionable: false, hoist: league });
            idOf[n] = made.id; changes++;
            if (league) newLeague = true;
          }
          await api(env, "PUT", `/guilds/${g}/members/${id}/roles/${idOf[n]}`); changes++;
          await env.DB.batch([
            env.DB.prepare("DELETE FROM titles WHERE guild = ? AND discord_id = ? AND role_name = '*'").bind(g, id),
            env.DB.prepare("INSERT OR REPLACE INTO titles (guild, discord_id, role_name, absent_at) VALUES (?, ?, ?, NULL)").bind(g, id, n),
          ]);
          log.push(`+${n}`);
        }
      } catch (e) {
        if (/-> 404/.test(e.message)) { // not in this server
          await env.DB.prepare("INSERT OR REPLACE INTO titles (guild, discord_id, role_name, absent_at) VALUES (?, ?, '*', ?)").bind(g, id, Date.now()).run();
        } else log.push(`error ${id}: ${e.message.slice(0, 120)}`);
      }
    }
    // keep the league roles stacked Diamond (top) … Wood: checked every run, fixed when out of order
    try {
      const fresh = newLeague ? await api(env, "GET", `/guilds/${g}/roles`) : roles;
      const lr = LEAGUES.map((L) => fresh.find((r) => r.name === L)).filter(Boolean);
      const sorted = lr.every((r, i) => i === 0 || r.position > lr[i - 1].position);
      if (lr.length > 1 && !sorted) {
        const slots = lr.map((r) => r.position).sort((x, y) => x - y); // reuse their current slots, in league order
        await api(env, "PATCH", `/guilds/${g}/roles`, lr.map((r, i) => ({ id: r.id, position: slots[i] })));
        changes += 2; log.push("reordered leagues");
      }
    } catch (e) { log.push("order: " + e.message.slice(0, 100)); }
  }
  return `titles: ${changes} change(s) ${log.join(" ")}`.trim();
}
const ignore404 = (e) => { if (!/-> 404/.test(e.message)) throw e; };
