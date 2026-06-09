require("dotenv").config();
const { Client, GatewayIntentBits, EmbedBuilder } = require("discord.js");
const axios = require("axios");
const fs = require("fs");

// ── Config ────────────────────────────────────────────────────────────────────
const DISCORD_TOKEN      = process.env.DISCORD_TOKEN;
const DISCORD_CHANNEL_ID = process.env.DISCORD_CHANNEL_ID;
const STEAM_API_KEY      = process.env.STEAM_API_KEY;
const STEAM_USER_IDS     = process.env.STEAM_USER_ID.split(",").map(id => id.trim());
const PRICE_THRESHOLD    = parseFloat(process.env.PRICE_THRESHOLD ?? "10");
const POLL_INTERVAL_MS   = parseInt(process.env.POLL_INTERVAL_MS  ?? "300000");
const CURRENCY_CODE      = process.env.CURRENCY_CODE ?? "us";
const KNOWN_GAMES_FILE   = "./known_games.json";
// ─────────────────────────────────────────────────────────────────────────────

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// ---------- Persistence ------------------------------------------------------
function loadKnownGames(userId) {
  try {
    const data = JSON.parse(fs.readFileSync(KNOWN_GAMES_FILE, "utf8"));
    return new Set(data[userId] ?? []);
  } catch {
    return new Set();
  }
}

function saveKnownGames(userId, set) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(KNOWN_GAMES_FILE, "utf8"));
  } catch {}
  data[userId] = [...set];
  fs.writeFileSync(KNOWN_GAMES_FILE, JSON.stringify(data));
}

// ---------- Steam helpers ----------------------------------------------------
async function getOwnedGames(userId) {
  const url = "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/";
  const { data } = await axios.get(url, {
    params: {
      key: STEAM_API_KEY,
      steamid: userId,
      include_appinfo: true,
      include_played_free_games: false,
    },
  });
  return data.response?.games ?? [];
}

async function getGameDetails(appId) {
  const url = "https://store.steampowered.com/api/appdetails";
  const { data } = await axios.get(url, {
    params: { appids: appId, cc: CURRENCY_CODE, filters: "price_overview,basic" },
  });
  const game = data?.[appId];
  if (!game?.success) return null;
  return game.data;
}

function parsePriceUSD(priceOverview) {
  if (!priceOverview) return null;
  return priceOverview.final / 100;
}

async function getSteamUserInfo(userId) {
  const url = "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/";
  const { data } = await axios.get(url, {
    params: {
      key: STEAM_API_KEY,
      steamids: userId,
    },
  });
  const player = data?.response?.players?.[0];
  return {
    name: player?.personaname ?? "Unknown",
    avatar: player?.avatarfull ?? null,
  };
}

// ---------- Discord helper ---------------------------------------------------
async function sendPurchaseAlert(channel, game, details, pricePaid, userId) {
  const storeUrl = `https://store.steampowered.com/app/${game.appid}`;
  const thumb    = details?.header_image
    ?? `https://cdn.cloudflare.steamstatic.com/steam/apps/${game.appid}/header.jpg`;

  const priceDisplay = pricePaid.toLocaleString("en-US", {
    style: "currency",
    currency: details?.price_overview?.currency ?? "USD",
  });

  const user = await getSteamUserInfo(userId);

  const embed = new EmbedBuilder()
    .setColor(0x1b2838)
    .setAuthor({ name: `${user.name} just bought a game`, iconURL: user.avatar })
    .setTitle(game.name)
    .setURL(storeUrl)
    .setThumbnail(thumb)
    .addFields(
      { name: "💰 Price Paid", value: priceDisplay, inline: true },
      { name: "🎮 App ID",     value: String(game.appid), inline: true },
    )
    .setFooter({ text: `Steam • ${new Date().toUTCString()}` });

  if (details?.short_description) {
    embed.setDescription(details.short_description.slice(0, 200) + "…");
  }

  await channel.send({ embeds: [embed] });
  console.log(`[alert] Sent alert for "${game.name}" — ${priceDisplay}`);
}

// ---------- Poll loop --------------------------------------------------------
async function poll(channel, userId) {
  console.log(`[poll] Checking Steam library for ${userId}…`);
  let knownGames = loadKnownGames(userId);

  let games;
  try {
    games = await getOwnedGames(userId);
  } catch (err) {
    console.error(`[poll] Failed to fetch owned games for ${userId}:`, err.message);
    return;
  }

  if (knownGames.size === 0) {
    games.forEach((g) => knownGames.add(g.appid));
    saveKnownGames(userId, knownGames);
    console.log(`[poll] First run for ${userId}: seeded ${knownGames.size} known games.`);
    return;
  }

  const newGames = games.filter((g) => !knownGames.has(g.appid));

  if (newGames.length === 0) {
    console.log(`[poll] No new games for ${userId}.`);
    return;
  }

  console.log(`[poll] Found ${newGames.length} new game(s) for ${userId}. Checking prices…`);

  for (const game of newGames) {
    knownGames.add(game.appid);

    let details = null;
    let pricePaid = 0;

    try {
      details = await getGameDetails(game.appid);
      pricePaid = parsePriceUSD(details?.price_overview) ?? 0;
    } catch (err) {
      console.error(`[poll] Could not fetch details for ${game.name}:`, err.message);
    }

    console.log(`[poll] "${game.name}" — $${pricePaid.toFixed(2)} (threshold: $${PRICE_THRESHOLD})`);

    if (pricePaid >= PRICE_THRESHOLD) {
      try {
        await sendPurchaseAlert(channel, game, details, pricePaid, userId);
      } catch (err) {
        console.error(`[poll] Failed to send alert for ${game.name}:`, err.message);
      }
    }

    await new Promise((r) => setTimeout(r, 1500));
  }

  saveKnownGames(userId, knownGames);
}

// ---------- Bot startup ------------------------------------------------------
client.once("ready", async () => {
  console.log(`[bot] Logged in as ${client.user.tag}`);

  const channel = await client.channels.fetch(DISCORD_CHANNEL_ID).catch(() => null);
  if (!channel) {
    console.error("[bot] Could not find Discord channel. Check DISCORD_CHANNEL_ID.");
    process.exit(1);
  }

  console.log(`[bot] Monitoring ${STEAM_USER_IDS.length} user(s) | threshold $${PRICE_THRESHOLD}`);

  const runAllPolls = async () => {
    for (const userId of STEAM_USER_IDS) {
      await poll(channel, userId);
    }
  };

  await runAllPolls();
  setInterval(runAllPolls, POLL_INTERVAL_MS);
});

// Keep-alive web server for Render
const http = require("http");
http.createServer((req, res) => res.end("Bot is running")).listen(process.env.PORT || 3000);

client.login(DISCORD_TOKEN);
