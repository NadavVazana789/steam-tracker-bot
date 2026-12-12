require("dotenv").config();

const { Client, Events, GatewayIntentBits, EmbedBuilder } = require("discord.js");
const axios = require("axios");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// -- Config -------------------------------------------------------------------
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const DISCORD_CHANNEL_ID = process.env.DISCORD_CHANNEL_ID;
const STEAM_API_KEY = process.env.STEAM_API_KEY;
const STEAM_USER_IDS = [
  ...new Set(
    (process.env.STEAM_USER_ID ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  ),
];
const PRICE_THRESHOLD = parseNumberConfig("PRICE_THRESHOLD", 10, 0);
const POLL_INTERVAL_MS = parseNumberConfig("POLL_INTERVAL_MS", 300_000, 1_000);
const STEAM_API_TIMEOUT_MS = parseNumberConfig("STEAM_API_TIMEOUT_MS", 15_000, 1_000);
const CURRENCY_CODE = process.env.CURRENCY_CODE ?? "us";
const KNOWN_GAMES_FILE = path.resolve("./known_games.json");
const STATE_VERSION = 2;
const DELIVERY_IDLE_MS = 5_000;
const DELIVERY_MAX_RETRY_MS = 300_000;
const USER_INFO_CACHE_MS = 3_600_000;

function parseNumberConfig(name, fallback, minimum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    console.warn(`[config] Invalid ${name}=${JSON.stringify(raw)}; using ${fallback}.`);
    return fallback;
  }
  return parsed;
}

if (!DISCORD_TOKEN || !DISCORD_CHANNEL_ID || !STEAM_API_KEY || STEAM_USER_IDS.length === 0) {
  throw new Error(
    "Missing required configuration. Check DISCORD_TOKEN, DISCORD_CHANNEL_ID, " +
      "STEAM_API_KEY, and STEAM_USER_ID.",
  );
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const userInfoCache = new Map();
let state = loadState();

// -- State and outbox ---------------------------------------------------------
function createEmptyState() {
  return { version: STATE_VERSION, users: {} };
}

function ensureUserState(userId) {
  if (!state.users[userId]) {
    state.users[userId] = {
      initialized: false,
      knownGames: [],
      alerts: {},
    };
  }

  const user = state.users[userId];
  user.initialized = Boolean(user.initialized);
  user.knownGames = Array.isArray(user.knownGames)
    ? [...new Set(user.knownGames.map(Number).filter(Number.isFinite))]
    : [];
  user.alerts = user.alerts && typeof user.alerts === "object" ? user.alerts : {};
  return user;
}

function loadState() {
  if (!fs.existsSync(KNOWN_GAMES_FILE)) return createEmptyState();

  let data;
  try {
    data = JSON.parse(fs.readFileSync(KNOWN_GAMES_FILE, "utf8"));
  } catch (err) {
    throw new Error(`Could not read ${KNOWN_GAMES_FILE}: ${err.message}`);
  }

  if (data?.version === STATE_VERSION && data.users && typeof data.users === "object") {
    return data;
  }

  // Migrate the original { steamUserId: [appId, ...] } file in place.
  const migrated = createEmptyState();
  if (data && typeof data === "object" && !Array.isArray(data)) {
    for (const [userId, appIds] of Object.entries(data)) {
      if (!Array.isArray(appIds)) continue;
      migrated.users[userId] = {
        initialized: true,
        knownGames: [...new Set(appIds.map(Number).filter(Number.isFinite))],
        alerts: {},
      };
    }
  }
  console.log("[state] Migrated legacy known_games.json format.");
  return migrated;
}

function saveState() {
  state.version = STATE_VERSION;
  state.updatedAt = new Date().toISOString();

  const temporaryFile = `${KNOWN_GAMES_FILE}.${process.pid}.tmp`;
  const payload = JSON.stringify(state);
  let fileDescriptor;

  try {
    fileDescriptor = fs.openSync(temporaryFile, "w");
    fs.writeFileSync(fileDescriptor, payload, "utf8");
    fs.fsyncSync(fileDescriptor);
    fs.closeSync(fileDescriptor);
    fileDescriptor = undefined;
    fs.renameSync(temporaryFile, KNOWN_GAMES_FILE);
  } catch (err) {
    if (fileDescriptor !== undefined) {
      try {
        fs.closeSync(fileDescriptor);
      } catch {}
    }
    try {
      fs.unlinkSync(temporaryFile);
    } catch {}
    throw err;
  }
}

function alertNonce(userId, appId) {
  return crypto.createHash("sha256").update(`${userId}:${appId}`).digest("hex").slice(0, 25);
}

function queueNewGames(userId, games) {
  const user = ensureUserState(userId);
  const previousUserState = JSON.parse(JSON.stringify(user));
  const knownGames = new Set(user.knownGames);

  if (!user.initialized) {
    for (const game of games) knownGames.add(game.appid);
    user.knownGames = [...knownGames];
    user.initialized = true;
    try {
      saveState();
    } catch (err) {
      state.users[userId] = previousUserState;
      throw err;
    }
    console.log(`[poll] First run for ${userId}: seeded ${knownGames.size} known games.`);
    return 0;
  }

  const newGames = games.filter((game) => !knownGames.has(game.appid));
  if (newGames.length === 0) return 0;

  for (const game of newGames) {
    const appId = Number(game.appid);
    const alertKey = String(appId);
    knownGames.add(appId);

    // Persist the alert before any profile, store, or Discord request. A
    // duplicate poll sees the known app ID and cannot create another job.
    if (!user.alerts[alertKey]) {
      user.alerts[alertKey] = {
        appId,
        gameName: game.name ?? `Steam app ${appId}`,
        status: "pending",
        nonce: alertNonce(userId, appId),
        detectedAt: new Date().toISOString(),
        attempts: 0,
        nextAttemptAt: 0,
      };
    }
  }

  user.knownGames = [...knownGames];
  try {
    saveState();
  } catch (err) {
    state.users[userId] = previousUserState;
    throw err;
  }
  return newGames.length;
}

function findNextPendingAlert() {
  const now = Date.now();
  let next = null;
  let nextWakeAt = Infinity;

  for (const [userId, user] of Object.entries(state.users)) {
    for (const [alertKey, alert] of Object.entries(user.alerts ?? {})) {
      if (alert.status !== "pending") continue;

      const dueAt = Number(alert.nextAttemptAt) || 0;
      if (dueAt <= now && (!next || alert.detectedAt < next.alert.detectedAt)) {
        next = { userId, alertKey, alert };
      } else if (dueAt < nextWakeAt) {
        nextWakeAt = dueAt;
      }
    }
  }

  return { next, nextWakeAt };
}

// -- Steam helpers ------------------------------------------------------------
async function getOwnedGames(userId) {
  const url = "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/";
  const { data } = await axios.get(url, {
    timeout: STEAM_API_TIMEOUT_MS,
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
    timeout: STEAM_API_TIMEOUT_MS,
    params: { appids: appId, cc: CURRENCY_CODE, filters: "price_overview,basic" },
  });
  const game = data?.[appId];
  if (!game?.success) return null;
  return game.data;
}

function parsePrice(priceOverview) {
  if (!priceOverview) return 0;
  return priceOverview.final / 100;
}

async function getSteamUserInfo(userId) {
  const cached = userInfoCache.get(userId);
  if (cached && Date.now() - cached.cachedAt < USER_INFO_CACHE_MS) return cached.user;

  const url = "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/";
  const { data } = await axios.get(url, {
    timeout: STEAM_API_TIMEOUT_MS,
    params: { key: STEAM_API_KEY, steamids: userId },
  });
  const player = data?.response?.players?.[0];
  const user = {
    name: player?.personaname ?? "Unknown",
    avatar: player?.avatarfull ?? null,
  };
  userInfoCache.set(userId, { user, cachedAt: Date.now() });
  return user;
}

// -- Discord delivery ---------------------------------------------------------
async function sendPurchaseAlert(channel, alert, details, price, steamUser) {
  const game = { appid: alert.appId, name: alert.gameName };
  const storeUrl = `https://store.steampowered.com/app/${game.appid}`;
  const thumbnail =
    details?.header_image ??
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${game.appid}/header.jpg`;
  const currency = details?.price_overview?.currency ?? "USD";
  const priceDisplay = price.toLocaleString("en-US", { style: "currency", currency });
  const author = { name: `${steamUser.name} just bought a game` };
  if (steamUser.avatar) author.iconURL = steamUser.avatar;

  const embed = new EmbedBuilder()
    .setColor(0x1b2838)
    .setAuthor(author)
    .setTitle(game.name)
    .setURL(storeUrl)
    .setThumbnail(thumbnail)
    .addFields(
      { name: "💰 Price Paid", value: priceDisplay, inline: true },
      { name: "🎮 App ID", value: String(game.appid), inline: true },
    )
    .setFooter({ text: `Steam • ${new Date().toUTCString()}` });

  if (details?.short_description) {
    const description = details.short_description.slice(0, 200);
    embed.setDescription(description + (details.short_description.length > 200 ? "…" : ""));
  }

  console.log(`[delivery] Sending "${game.name}" with nonce ${alert.nonce}.`);
  const message = await channel.send({
    embeds: [embed],
    nonce: alert.nonce,
    enforceNonce: true,
  });
  console.log(`[alert] Sent alert for "${game.name}" — ${priceDisplay} (message ${message.id})`);
  return message;
}

async function deliverAlert(channel, userId, alertKey, alert) {
  alert.attempts = (Number(alert.attempts) || 0) + 1;
  alert.lastAttemptAt = new Date().toISOString();

  try {
    const details = await getGameDetails(alert.appId);
    const price = parsePrice(details?.price_overview);
    console.log(
      `[delivery] "${alert.gameName}" — $${price.toFixed(2)} (threshold: $${PRICE_THRESHOLD})`,
    );

    if (price < PRICE_THRESHOLD) {
      alert.status = "skipped";
      alert.skippedAt = new Date().toISOString();
      alert.skipReason = `Price ${price} was below threshold ${PRICE_THRESHOLD}`;
      saveState();
      console.log(`[delivery] Skipped "${alert.gameName}" because it was below the threshold.`);
      return;
    }

    const steamUser = await getSteamUserInfo(userId);
    const message = await sendPurchaseAlert(channel, alert, details, price, steamUser);

    // Only a confirmed Discord response transitions the durable job to sent.
    alert.status = "sent";
    alert.sentAt = new Date().toISOString();
    alert.discordMessageId = message.id;
    alert.lastError = null;
    saveState();
  } catch (err) {
    const retryDelay = Math.min(
      DELIVERY_MAX_RETRY_MS,
      5_000 * 2 ** Math.min(alert.attempts - 1, 6),
    );
    alert.lastError = err.message;
    alert.nextAttemptAt = Date.now() + retryDelay;

    try {
      saveState();
    } catch (saveError) {
      console.error(`[state] Failed to save retry state: ${saveError.message}`);
    }
    console.error(
      `[delivery] Attempt ${alert.attempts} failed for ${userId}/${alertKey}: ${err.message}. ` +
        `Retrying in ${Math.round(retryDelay / 1000)}s.`,
    );
  }
}

async function deliveryLoop(channel) {
  console.log("[delivery] Durable outbox worker started.");

  while (true) {
    const { next, nextWakeAt } = findNextPendingAlert();
    if (next) {
      await deliverAlert(channel, next.userId, next.alertKey, next.alert);
      continue;
    }

    const waitMs = Number.isFinite(nextWakeAt)
      ? Math.max(250, Math.min(DELIVERY_IDLE_MS, nextWakeAt - Date.now()))
      : DELIVERY_IDLE_MS;
    await delay(waitMs);
  }
}

// -- Polling ------------------------------------------------------------------
async function pollUser(userId) {
  console.log(`[poll] Checking Steam library for ${userId}…`);

  let games;
  try {
    games = await getOwnedGames(userId);
  } catch (err) {
    console.error(`[poll] Failed to fetch owned games for ${userId}: ${err.message}`);
    return;
  }

  try {
    const wasInitialized = ensureUserState(userId).initialized;
    const queued = queueNewGames(userId, games);
    if (queued === 0 && wasInitialized) {
      console.log(`[poll] No new games for ${userId}.`);
    } else if (queued > 0) {
      console.log(`[poll] Queued ${queued} durable alert(s) for ${userId}.`);
    }
  } catch (err) {
    // Do not attempt delivery unless the pending job was saved successfully.
    console.error(`[state] Failed to persist detected games for ${userId}: ${err.message}`);
  }
}

async function pollLoop() {
  console.log(`[poll] Serialized poll loop started; interval ${POLL_INTERVAL_MS}ms.`);

  while (true) {
    for (const userId of STEAM_USER_IDS) {
      await pollUser(userId);
    }
    await delay(POLL_INTERVAL_MS);
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// -- Startup ------------------------------------------------------------------
client.once(Events.ClientReady, async () => {
  console.log(`[bot] Logged in as ${client.user.tag}`);

  const channel = await client.channels.fetch(DISCORD_CHANNEL_ID).catch(() => null);
  if (!channel?.isSendable?.()) {
    console.error("[bot] Discord channel was not found or is not sendable. Check DISCORD_CHANNEL_ID.");
    process.exit(1);
  }

  for (const userId of STEAM_USER_IDS) ensureUserState(userId);
  console.log(
    `[bot] Monitoring ${STEAM_USER_IDS.length} user(s) | threshold $${PRICE_THRESHOLD} | ` +
      `state ${KNOWN_GAMES_FILE}`,
  );

  void deliveryLoop(channel).catch((err) => {
    console.error("[delivery] Outbox worker stopped unexpectedly:", err);
    process.exit(1);
  });
  void pollLoop().catch((err) => {
    console.error("[poll] Poll loop stopped unexpectedly:", err);
    process.exit(1);
  });
});

const http = require("http");
// UptimeRobot's keyword monitor alerts when "Bot is running" is missing.
http
  .createServer((req, res) => res.end(client.isReady() ? "Bot is running" : "Bot not logged in"))
  .listen(process.env.PORT || 3000);

// Render shares outbound IPs between customers; when Discord's Cloudflare blocks
// one, login hangs with no error. Log Discord's real answer and exit so Render restarts us.
client.rest.on("rateLimited", (info) => console.warn("[discord] Rate limited:", JSON.stringify(info)));
setTimeout(async () => {
  if (client.isReady()) return;
  try {
    const res = await fetch("https://discord.com/api/v10/gateway/bot", {
      headers: { Authorization: `Bot ${DISCORD_TOKEN}` },
    });
    const body = (await res.text()).slice(0, 300);
    console.error(
      `[bot] Not logged in after 60s. Discord /gateway/bot -> ${res.status} ` +
        `${res.headers.get("content-type")}: ${body}`,
    );
  } catch (err) {
    console.error(`[bot] Not logged in after 60s; Discord unreachable: ${err.message}`);
  }
  process.exit(1);
}, 60_000);

client.login(DISCORD_TOKEN);
