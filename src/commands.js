// Slash command definitions. The bot registers these itself (on its scheduled run)
// whenever this list changes, so there's no separate register step.

const ADMIN = "32"; // Manage Server — only people with it see the admin commands
const GUILD_ONLY = { contexts: [0] };

const currency = (required) => ({
  type: 3, name: "currency", description: "Protons or Electrons", required,
  choices: [{ name: "Protons", value: "protons" }, { name: "Electrons", value: "electrons" }],
});
const user = (description, required = true) => ({ type: 6, name: "user", description, required });
const lichess = (description) => ({ type: 3, name: "lichess", description, required: false });

export const COMMANDS = [
  { name: "balance", description: "Show your Protons, Electrons and chips (or another member's)", ...GUILD_ONLY,
    options: [user("A Discord member", false), lichess("Or any Lichess username")] },
  { name: "leaderboard", description: "Top Proton or Electron balances", ...GUILD_ONLY,
    options: [currency(false), { type: 4, name: "page", description: "Which page (15 players each)", required: false, min_value: 1 }] },
  { name: "daily", description: "Claim your daily Electrons", ...GUILD_ONLY },
  { name: "pay", description: "Send some of your Protons or Electrons to another player", ...GUILD_ONLY,
    options: [{ type: 4, name: "amount", description: "How many", required: true, min_value: 1, max_value: 1000000 },
      { ...currency(false), description: "Protons (default) or Electrons" },
      user("Who gets them (a Discord member)", false), lichess("Or their Lichess username"),
      { type: 3, name: "note", description: "Optional message", required: false, max_length: 100 }] },

  { name: "exchange", description: "Swap coins: 1 Proton = 2 Electrons = 6 chips (Protons can't be bought back)", ...GUILD_ONLY,
    options: [{ type: 3, name: "swap", description: "What to swap for what", required: true,
        choices: [{ name: "Electrons → chips (1 = 3)", value: "electrons:chips" }, { name: "Chips → Electrons (3 = 1)", value: "chips:electrons" },
          { name: "Protons → Electrons (1 = 2, one way)", value: "protons:electrons" }, { name: "Protons → chips (1 = 6, one way)", value: "protons:chips" }] },
      { type: 4, name: "amount", description: "How many to spend", required: true, min_value: 1, max_value: 1000000 }] },
  { name: "blackjack", description: "Play blackjack against the bot for chips", ...GUILD_ONLY,
    options: [{ type: 4, name: "bet", description: "Chips to bet", required: true, min_value: 1, max_value: 1000000 }] },
  { name: "rps", description: "Rock paper scissors against the bot for chips", ...GUILD_ONLY,
    options: [{ type: 4, name: "bet", description: "Chips to bet", required: true, min_value: 1, max_value: 1000000 },
      { type: 3, name: "pick", description: "Your move", required: true,
        choices: [{ name: "🪨 Rock", value: "rock" }, { name: "📄 Paper", value: "paper" }, { name: "✂️ Scissors", value: "scissors" }] }] },

  { name: "roulette", description: "Bet chips on the next roulette spin (everyone in the channel plays the same wheel)", ...GUILD_ONLY,
    options: [{ type: 4, name: "bet", description: "Chips to bet", required: true, min_value: 1, max_value: 500 },
      { type: 3, name: "on", description: "Red, black, odd... (or use number)", required: false,
        choices: [["🔴 Red (pays 1:1)", "red"], ["⚫ Black (1:1)", "black"], ["Odd (1:1)", "odd"], ["Even (1:1)", "even"], ["1 to 18 (1:1)", "low"], ["19 to 36 (1:1)", "high"],
          ["1st dozen, 1-12 (2:1)", "d1"], ["2nd dozen, 13-24 (2:1)", "d2"], ["3rd dozen, 25-36 (2:1)", "d3"]].map(([name, value]) => ({ name, value })) },
      { type: 3, name: "number", description: "One number, 0, 00 or 1-36 (pays 35:1)", required: false, max_length: 2 }] },
  { name: "lottery", description: "The daily chips lottery, drawn at midnight Central", ...GUILD_ONLY,
    options: [{ type: 1, name: "buy", description: "Buy tickets (5 chips each)",
        options: [{ type: 4, name: "tickets", description: "How many tickets", required: true, min_value: 1, max_value: 500 }] },
      { type: 1, name: "info", description: "Today's pot and everyone's tickets and odds" },
      { type: 1, name: "stats", description: "Past lotteries and who has won the most" }] },

  { name: "link", description: "Link a member to their Lichess account (shows their coins in Discord)", default_member_permissions: ADMIN, ...GUILD_ONLY,
    options: [user("The Discord member"), { type: 3, name: "lichess", description: "Their Lichess username", required: true }] },
  { name: "unlink", description: "Remove a member's Lichess link", default_member_permissions: ADMIN, ...GUILD_ONLY,
    options: [user("The Discord member")] },
  { name: "links", description: "List every linked account", default_member_permissions: ADMIN, ...GUILD_ONLY },
  { name: "give", description: "Give Protons or Electrons to a member or Lichess account", default_member_permissions: ADMIN, ...GUILD_ONLY,
    options: [currency(true),
      { type: 4, name: "amount", description: "How many", required: true, min_value: 1, max_value: 1000000 },
      user("A Discord member", false), lichess("Or a Lichess username"),
      { type: 3, name: "reason", description: "Shown in the log", required: false }] },
  { name: "take", description: "Take Protons or Electrons from a member or Lichess account", default_member_permissions: ADMIN, ...GUILD_ONLY,
    options: [currency(true),
      { type: 4, name: "amount", description: "How many", required: true, min_value: 1, max_value: 1000000 },
      user("A Discord member", false), lichess("Or a Lichess username"),
      { type: 3, name: "reason", description: "Shown in the log", required: false }] },
  { name: "payout", description: "Preview the payout for a tournament (Lichess or atomicchesstheory.com link)", default_member_permissions: ADMIN, ...GUILD_ONLY,
    options: [{ type: 3, name: "link", description: "Tournament link", required: true }] },
  { name: "backfill", description: "Convert every past TC tournament into Protons (one summary to approve)", default_member_permissions: ADMIN, ...GUILD_ONLY },
  { name: "alt", description: "Make a Lichess account an alt: everything it earns goes to the main account", default_member_permissions: ADMIN, ...GUILD_ONLY,
    options: [{ type: 3, name: "main", description: "The main Lichess account", required: true },
      { type: 3, name: "alt", description: "The alt Lichess account", required: true },
      { type: 5, name: "remove", description: "Undo: the alt earns for itself again", required: false }] },
  { name: "config", description: "Bot settings", default_member_permissions: ADMIN, ...GUILD_ONLY,
    options: [
      { type: 1, name: "show", description: "Show the current settings" },
      { type: 1, name: "channel", description: "Where tournament results and payouts are posted",
        options: [{ type: 7, name: "channel", description: "The channel", required: true, channel_types: [0, 5] }] },
      { type: 1, name: "lottery", description: "Where the daily lottery is announced and drawn",
        options: [{ type: 7, name: "channel", description: "The channel", required: true, channel_types: [0, 5] }] },
      { type: 1, name: "income", description: "Where the daily chip income is posted",
        options: [{ type: 7, name: "channel", description: "The channel", required: true, channel_types: [0, 5] }] },
      { type: 1, name: "prizes", description: "Fallback Protons per place when a tournament lists no TC prizes",
        options: [{ type: 3, name: "places", description: "Comma list; 15x7 means 15 for the next 7 places", required: true },
          { type: 4, name: "participation", description: "Protons for everyone else who played a game", required: false, min_value: 0 }] },
      { type: 1, name: "mode", description: "Ask for approval before paying, or pay automatically",
        options: [{ type: 3, name: "mode", description: "approve or auto", required: true,
          choices: [{ name: "approve (post a preview with buttons)", value: "approve" }, { name: "auto (pay as soon as it ends)", value: "auto" }] }] },
      { type: 1, name: "electrons", description: "How Electrons are earned",
        options: [
          { type: 4, name: "daily", description: "Electrons per /daily", required: false, min_value: 0 },
          { type: 4, name: "streak_bonus", description: "Bonus every 7th day in a row", required: false, min_value: 0 },
          { type: 4, name: "win", description: "Electrons for a win on atomicchesstheory.com", required: false, min_value: 0 },
          { type: 4, name: "draw", description: "Electrons for a draw", required: false, min_value: 0 },
          { type: 4, name: "loss", description: "Electrons for a loss", required: false, min_value: 0 },
          { type: 4, name: "game_cap", description: "Most Electrons from games per day", required: false, min_value: 0 },
          { type: 4, name: "chat_per", description: "Discord messages per Electron (0 = off)", required: false, min_value: 0 },
          { type: 4, name: "chat_cap", description: "Most chat Electrons per day (0 = no limit)", required: false, min_value: 0 },
          { type: 7, name: "summary_channel", description: "Where the daily Electrons summary is posted", required: false, channel_types: [0, 5] }] },
      { type: 1, name: "titles", description: "Discord title roles earned from Protons and Electrons",
        options: [
          { type: 5, name: "on", description: "Give out title roles", required: false },
          { type: 3, name: "protons", description: "Ladder, e.g. 10:Quark,50:Proton,100:Nucleus", required: false },
          { type: 3, name: "electrons", description: "Ladder, e.g. 25:Spark,100:Charged,250:Ion", required: false }] },
      { type: 1, name: "sources", description: "Which tournaments are tracked",
        options: [
          { type: 5, name: "lichess", description: "Lichess team tournaments", required: false },
          { type: 5, name: "site", description: "atomicchesstheory.com tournaments", required: false },
          { type: 5, name: "only_tc", description: "Only pay tournaments that list TC prizes (default on)", required: false },
          { type: 4, name: "min_players", description: "Ignore tournaments with fewer players", required: false, min_value: 1 },
          { type: 4, name: "proton_cap", description: "Most Protons printed per year (0 = no limit)", required: false, min_value: 0 }] },
    ] },
];

export function commandsHash() {
  const s = JSON.stringify(COMMANDS);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return String(h >>> 0);
}
