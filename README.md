# Atomic Theory bot ⚛

A Discord bot for the Atomic Theory server with two currencies:

- **Protons (p⁺)** — paid out for tournament placements.
- **Electrons (e⁻)** — earned from `/daily` and from playing games.
- **Chips** are play money for games. 1 Electron = 3 chips, both ways, with `/exchange` or on the website. They have no cash value.

It runs free on Cloudflare Workers with a D1 database, and needs no always-on server.

## What it does

- **Protons from TC prizes.** Every 10 minutes it checks for finished tournaments:
  - [Atomic Theory team](https://lichess.org/team/atomic-theory) tournaments on Lichess.
  - Arena and swiss tournaments on atomicchesstheory.com.
- **Prize amounts come from the description.** It reads lines like `1st: 15 TC` and pays them as Protons, 1 TC = 1 p⁺.
  - "doubled" or "tripled" in the description is applied.
  - Tournaments without TC prizes are ignored.
  - Lichess's API doesn't return swiss descriptions, so Lichess swiss events use the standard 15/12/10/8/6/5/4/3/2/1 table.
- **Approve mode** (the default) posts a preview with **Approve & pay** and **Reject** buttons. **Auto mode** pays as soon as a tournament ends.
- **Unlinked players:** their prizes are held, and paid automatically when you `/link` them.
- **`/backfill`** converts every *past* TC tournament into Protons. It gathers them over a few runs, posts one summary, and pays them all when you press **Approve all**.
- **Electrons:**
  - `/daily` gives 5.
  - Games on atomicchesstheory.com give 3 for a win, 2 for a draw and 1 for a loss, up to 15 a day. Lichess games don't count.
- **Site swiss standings:** ties are ranked by performance rating, the same way the site ranks them.
- **Public leaderboard:** `GET /leaderboard` returns JSON (linked players only) that powers the Protons and Electrons tabs on atomicchesstheory.com/play-online#top=protons.

## Commands

**Everyone**
- `/balance [user]`
- `/leaderboard [currency]`
- `/daily`
- `/pay`
- `/exchange swap:<...> amount:<n>`: 1 Proton = 2 Electrons = 6 chips. Protons can be spent but never bought back, so that swap asks first
- `/blackjack bet:<chips>`: fresh deck each hand, dealer stands on 17, blackjack pays 3:2, double allowed, no splits
- `/rps bet:<chips> pick:<rock|paper|scissors>`: win pays 1:1, a tie returns the bet
- `/roulette bet:<chips> on:<red|black|...>` or `number:<0|00|1-36>`: American wheel, everyone in the channel shares a 30-second spin
- `/lottery buy|info|stats`: 5 chips a ticket, drawn at midnight Central. The pot is every ticket plus 1% of the chips lost that day in roulette, blackjack, Minefield and Chain Reaction, minus a 3% rake (none if only one person entered). The winner also gets a free ticket for the next day. Pot updates every 6 hours and 30 and 5 minutes before. Staff set the channel with `/config lottery`

**Admins** (anyone with Manage Server)
- `/link @user lichessName` and `/unlink @user`
- `/links` lists every linked account and shows held prizes.
- `/give` and `/take` adjust a balance by hand: `@user currency amount [reason]`.
- `/payout <tournament link>` previews and pays one tournament by hand.
- `/backfill`
- `/config` settings:
  - `show`
  - `channel #results`
  - `mode approve|auto`
  - `prizes` sets the fallback table.
  - `electrons [daily] [streak_bonus] [win] [draw] [loss] [game_cap]`
  - `sources [lichess] [site] [only_tc] [min_players]`

## Live

- Worker: https://atomictheorybot.atomicchesstheory.workers.dev, on Cloudflare account atomicchesstheory.
- D1 database: `atomictheorybot`.
- Server lock: Atomic Theory (`GUILD_ID`).

## Setup

Run these from this folder.

1. Install the dependencies:
   ```
   npm install
   ```
2. Log in to Cloudflare (skip this if you're already logged in):
   ```
   npx wrangler login
   ```
3. Create the database:
   ```
   npx wrangler d1 create atomictheorybot
   ```
   Put the `database_id` it prints into `wrangler.toml`.
4. Set up the tables:
   ```
   npm run db:init
   ```
5. Put your server ID in `wrangler.toml` as `GUILD_ID`. The bot ignores every other server.
6. Store the bot token as a secret:
   ```
   npx wrangler secret put DISCORD_TOKEN
   ```
   When it asks, paste the token from the Developer Portal (Bot → Reset Token). The token never goes in a file.
7. Deploy:
   ```
   npm run deploy
   ```
   It prints a URL like `https://atomictheorybot.<you>.workers.dev`.
8. Connect it to Discord: in the Developer Portal, go to General Information and set **Interactions Endpoint URL** to that URL, then save. Discord checks it right away.
9. Invite the bot to your server:
   https://discord.com/oauth2/authorize?client_id=1581486643632803903&scope=bot+applications.commands&permissions=19456
   That link grants View Channels, Send Messages and Embed Links.
10. The slash commands show up within 10 minutes, on the first scheduled run. Then run `/config channel #your-results-channel`.

## Development

`npm test` runs `wrangler dev` with a local database and a test signing key, against real Lichess and site data. It sends signed interactions, checks the replies, and runs the scheduled job. No Discord calls are made; they're only logged.

## Website games

The Wagers page on atomicchesstheory.com uses these endpoints:

- `POST /session` trades a Lichess token for a signed 12-hour pass.
- `POST /wager` plays Chain Reaction (two risk sliders) and Minefield (1 to 12 bombs): 3% house edge at every setting, bets 1 to 500.
- `POST /bets` returns the history (last 20 per game, or last 100 of everything); `POST /react` adds a reaction.
- `GET /poker` lists the tables; `/poker/1` to `/poker/3` are live websocket tables (Durable Objects). Table 1: blinds 1/2, buy-in 20 to 100. Table 2: 2/4, 40 to 200. Table 3: 3/6, 60 to 300. No rake.

Rules are in `src/poker.js` and `src/wagers.js`, the live table in `src/pokertable.js`, roulette and the lottery in `src/croupier.js`.

Tests: `npm test`, `npm run test:games` and `npm run test:poker` (they can run at the same time).
