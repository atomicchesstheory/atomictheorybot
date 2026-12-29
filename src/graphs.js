// The Graphs tab on the Currencies page: how much of each currency has been in play, and the
// ten biggest holders over time. Worked out from the ledger once a day (when the day ends) and
// saved, so visitors only ever read one row.

import { CURRENCIES, setSetting, dayStart } from "./db.js";

const DAY = 864e5, CENTRAL = 6 * 3600e3;
// A tournament prize counts from the day the tournament ended, like everywhere else on the page.
const LEDGER = "ledger l LEFT JOIN payouts p ON p.id = l.ref";
const ON = `CAST((MIN(l.at, COALESCE(p.finished_at, l.at)) - ${CENTRAL}) / ${DAY} AS INTEGER)`;

// { until, <currency>: { total: [[day, amount]…], players: [{ name, points: [[day, amount]…] }] } }
// day = days since 1970, amount = what it was when that day ended; days without a change are left out.
export async function buildGraphs(env, until) {
  const [totals, players] = (await env.DB.batch([
    // chips on a poker table are still in play, so buy-ins and cash-outs don't count here
    env.DB.prepare(`SELECT l.currency, ${ON} AS day, SUM(l.amount) AS n FROM ${LEDGER} WHERE l.at < ? AND NOT (l.currency = 'chips' AND l.ref LIKE 'poker:%') GROUP BY 1, 2 ORDER BY 2`).bind(until),
    env.DB.prepare(`WITH sums AS (SELECT currency, acct, SUM(amount) AS has FROM ledger WHERE at < ?1 AND acct NOT LIKE 'd:%' GROUP BY 1, 2),
        best AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY currency ORDER BY has DESC, acct) AS place FROM sums WHERE has > 0)
      SELECT l.currency, ${ON} AS day, SUM(l.amount) AS n, best.place, COALESCE(b.display, l.acct) AS name
      FROM ${LEDGER} JOIN best ON best.currency = l.currency AND best.acct = l.acct AND best.place <= 10 LEFT JOIN balances b ON b.acct = l.acct
      WHERE l.at < ?1 GROUP BY 1, 4, 2 ORDER BY 4, 2`).bind(until),
  ])).map((r) => r.results);
  const run = (rows) => { let sum = 0; return rows.map((r) => [r.day, (sum += r.n)]); };
  const out = { until };
  for (const c of [...CURRENCIES, "chips"]) {
    const mine = players.filter((r) => r.currency === c), places = [...new Set(mine.map((r) => r.place))];
    out[c] = { total: run(totals.filter((r) => r.currency === c)), players: places.map((k) => { const rows = mine.filter((r) => r.place === k); return { name: rows[0].name, points: run(rows) }; }) };
  }
  return out;
}

export async function dailyGraphs(env, s) {
  const due = dayStart();
  if (Number(s.graphs_last || 0) >= due) return "";
  await env.DB.prepare("INSERT INTO snapshots (key, value, at) VALUES ('graphs', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at").bind(JSON.stringify(await buildGraphs(env, due)), due).run();
  await setSetting(env, "graphs_last", String(due));
  return "graphs: updated";
}

export async function graphsData(env) {
  const row = await env.DB.prepare("SELECT value FROM snapshots WHERE key = 'graphs'").first();
  return row ? row.value : null;
}
