# Atomic Theory bot ⚛

A Discord bot for the Atomic Theory server with two currencies:

- **Protons (p⁺)** — paid out for tournament placements.
- **Electrons (e⁻)** — earned from `/daily` and from playing games.

It runs free on Cloudflare Workers with a D1 database, and needs no always-on server.

## What it does

- **Every 10 minutes** it checks for finished tournaments in two places:
  - [Atomic Theory team](https://lichess.org/team/atomic-theory) tournaments on Lichess (arenas and swiss).
  - Tournaments on atomicchesstheory.com.
- **Approve mode** (the default) posts a payout preview in the results channel with **Approve & pay** and **Reject** buttons.
- **Auto mode** pays as soon as a tournament ends.
- **Unlinked players:** prizes for players who aren't linked yet are held. They're paid automatically when you `/link` them.
- **Hourly Electrons for games:** every linked member gets Electrons for new games, counting Lichess atomic games and all rated games on the site. This is capped per day.
- **Payout safety:**
  - Each tournament can only ever be paid once.
  - Tournaments that ended before the bot was set up are ignored. `/payout <link>` still pays one of those by hand.

## Commands

**Everyone**
- `/balance [user]`
- `/leaderboard [currency]`
- `/daily`

**Admins** (anyone with Manage Server)
- `/link @user lichessName` and `/unlink @user`
- `/links` lists every linked account and shows held prizes.
- `/give` and `/take` adjust a balance by hand: `@user currency amount [reason]`.
- `/payout <tournament link>` previews and pays any finished tournament, from Lichess or the site.
- `/config` settings:
  - `show`
  - `channel #results`
  - `prizes 100,60,40,15x7 [participation]`
  - `mode approve|auto`
  - `electrons [daily] [streak_bonus] [per_game] [game_cap]`
  - `sources [lichess] [site] [min_players]`

Default prizes:
- 1st 100, 2nd 60, 3rd 40, 4th–10th 15.
- Everyone else who played a game: 5.
- Tournaments with fewer than 4 players are skipped.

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
