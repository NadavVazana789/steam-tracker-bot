// Runs once per GitHub Actions schedule: finds newly owned Steam games and posts
// them to Discord over REST. No gateway login, so a Cloudflare block on one
// runner IP only costs one run; the next run gets a fresh machine.
const crypto = require("crypto");
const fs = require("fs");

const { DISCORD_TOKEN, DISCORD_CHANNEL_ID, STEAM_API_KEY } = process.env;
const STEAM_USER_IDS = [
  ...new Set(
    (process.env.STEAM_USER_ID ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  ),
];
const PRICE_THRESHOLD = Number(process.env.PRICE_THRESHOLD || 10);
const CURRENCY_CODE = process.env.CURRENCY_CODE || "us";
const TEST_ALERT = process.env.TEST_ALERT === "true"; // manual run: re-alert user 1's most-played game
const STATE_FILE = "known_games.json"; // { steamUserId: [appId, ...] }, kept in the Actions cache

async function getJson(url, params) {
  const res = await fetch(`${url}?${new URLSearchParams(params)}`, {
    signal: AbortSignal.timeout(15_000),
  });
  // The URL holds the API key, so only the path goes in the error.
  if (!res.ok) throw new Error(`${new URL(url).pathname} -> HTTP ${res.status}`);
  return res.json();
}

async function getOwnedGames(userId) {
  const { response } = await getJson(
    "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/",
    { key: STEAM_API_KEY, steamid: userId, include_appinfo: true, include_played_free_games: false },
  );
  // A private profile or Steam hiccup returns {}; treating that as "no games"
  // would seed an empty list and then alert on the whole library.
  if (!Array.isArray(response?.games)) throw new Error("Steam returned no game list (private profile?)");
  return response.games;
}

async function getGameDetails(appId) {
  const data = await getJson("https://store.steampowered.com/api/appdetails", {
    appids: appId,
    cc: CURRENCY_CODE,
    filters: "price_overview,basic",
  });
  return data?.[appId]?.success ? data[appId].data : null;
}

async function getPlayer(userId) {
  const data = await getJson("https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/", {
    key: STEAM_API_KEY,
    steamids: userId,
  });
  return data?.response?.players?.[0];
}

async function sendAlert(userId, game, details, price) {
  const player = await getPlayer(userId);
  const currency = details?.price_overview?.currency ?? "USD";
  const embed = {
    color: 0x1b2838,
    author: {
      name: `${game.test ? "🧪 TEST — " : ""}${player?.personaname ?? "Unknown"} just bought a game`,
      icon_url: player?.avatarfull,
    },
    title: game.name,
    url: `https://store.steampowered.com/app/${game.appid}`,
    thumbnail: {
      url: details?.header_image ?? `https://cdn.cloudflare.steamstatic.com/steam/apps/${game.appid}/header.jpg`,
    },
    fields: [
      { name: "💰 Price Paid", value: price.toLocaleString("en-US", { style: "currency", currency }), inline: true },
      { name: "🎮 App ID", value: String(game.appid), inline: true },
    ],
    footer: { text: `Steam • ${new Date().toUTCString()}` },
  };
  const description = details?.short_description;
  if (description) embed.description = description.slice(0, 200) + (description.length > 200 ? "…" : "");

  const res = await fetch(`https://discord.com/api/v10/channels/${DISCORD_CHANNEL_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${DISCORD_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      embeds: [embed],
      // Same nonce for the same purchase, so Discord drops a quick duplicate.
      nonce: crypto.createHash("sha256").update(`${userId}:${game.appid}`).digest("hex").slice(0, 25),
      enforce_nonce: true,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Discord -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function main() {
  if (!DISCORD_TOKEN || !DISCORD_CHANNEL_ID || !STEAM_API_KEY || STEAM_USER_IDS.length === 0) {
    throw new Error("Missing DISCORD_TOKEN, DISCORD_CHANNEL_ID, STEAM_API_KEY or STEAM_USER_ID.");
  }
  if (!Number.isFinite(PRICE_THRESHOLD)) throw new Error("PRICE_THRESHOLD is not a number.");

  const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {};
  const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  let failed = false;

  for (const [index, userId] of STEAM_USER_IDS.entries()) {
    const label = `user ${index + 1}`; // Actions logs are public; keep Steam IDs out of them
    try {
      const games = await getOwnedGames(userId);
      if (!state[userId]) {
        state[userId] = games.map((game) => game.appid);
        save();
        console.log(`[${label}] First run: seeded ${games.length} known games.`);
        continue;
      }

      if (TEST_ALERT && index === 0 && games.length > 0) {
        // Pretend the most-played game was just bought, so a manual run exercises
        // the real Steam -> Discord -> saved-state path without a real purchase.
        const test = games.reduce((a, b) => (b.playtime_forever > a.playtime_forever ? b : a));
        test.test = true;
        state[userId] = state[userId].filter((appId) => appId !== test.appid);
        console.log(`[${label}] Test alert for "${test.name}".`);
      }

      const known = new Set(state[userId]);
      const newGames = games.filter((game) => !known.has(game.appid));
      console.log(`[${label}] ${newGames.length} new game(s).`);
      for (const game of newGames) {
        const details = await getGameDetails(game.appid);
        const price = (details?.price_overview?.final ?? 0) / 100;
        if (game.test || price >= PRICE_THRESHOLD) await sendAlert(userId, game, details, price);
        // Marked known only after a send or a skip, so a failed send retries next run.
        state[userId].push(game.appid);
        save();
      }
    } catch (err) {
      failed = true;
      console.error(`[${label}] ${err.message}`);
    }
  }

  if (failed) process.exitCode = 1; // GitHub emails you about failed runs
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
