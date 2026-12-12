// Self-check with Steam and Discord faked: `node test.js`
// Coverage: node --test --experimental-test-coverage --test-coverage-include=index.js test.js
const assert = require("assert");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const INDEX = path.join(__dirname, "index.js");
const ENV_KEYS = ["DISCORD_TOKEN", "DISCORD_CHANNEL_ID", "STEAM_API_KEY", "STEAM_USER_ID", "PRICE_THRESHOLD", "CURRENCY_CODE", "TEST_ALERT"];
const BASE_ENV = { DISCORD_TOKEN: "t", DISCORD_CHANNEL_ID: "c", STEAM_API_KEY: "k", STEAM_USER_ID: "u1", PRICE_THRESHOLD: "10" };

// Fresh state dir, env and module load (index.js reads env when loaded).
function fresh(env) {
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "steam-bot-")));
  for (const key of ENV_KEYS) {
    delete process.env[key];
    if (env[key] !== undefined) process.env[key] = env[key];
  }
  delete require.cache[INDEX];
  return require(INDEX).main;
}

// Fake Steam + Discord. Tests change these between runs.
let owned; // { userId: games[] }, or "http500" / "noResponse" / "noGames"
let details; // { appId: data | null }; null = Steam says the app doesn't exist
let players; // { userId: player }
let discordStatus;
let posts;
let detailUrls;

global.fetch = async (url, options) => {
  const reply = (body, status = 200) => ({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const params = new URL(url).searchParams;
  if (url.includes("GetOwnedGames")) {
    const games = owned[params.get("steamid")];
    if (games === "http500") return reply({}, 500);
    if (games === "noResponse") return reply({});
    if (games === "noGames") return reply({ response: {} });
    return reply({ response: { games } });
  }
  if (url.includes("GetPlayerSummaries")) {
    const player = players[params.get("steamids")];
    return reply({ response: { players: player ? [player] : [] } });
  }
  if (url.includes("appdetails")) {
    detailUrls.push(url);
    const id = params.get("appids");
    return reply(details[id] ? { [id]: { success: true, data: details[id] } } : { [id]: { success: false } });
  }
  if (url.includes("discord.com")) {
    if (discordStatus < 400) posts.push(JSON.parse(options.body));
    return reply({ id: "m" }, discordStatus);
  }
  throw new Error(`unexpected ${url}`);
};

let main;
const known = (userId = "u1") => JSON.parse(fs.readFileSync("known_games.json", "utf8"))[userId];
async function run() {
  process.exitCode = 0;
  posts = [];
  detailUrls = [];
  await main();
  const code = process.exitCode;
  process.exitCode = 0;
  return code;
}
const game = (appid) => ({ appid, name: `Game ${appid}` });

(async () => {
  // --- Alerts: two users (list is trimmed and de-duplicated), CURRENCY_CODE unset.
  main = fresh({ ...BASE_ENV, STEAM_USER_ID: "u1, u2 ,u1" });
  owned = { u1: [game(1), game(2)], u2: [game(10)] };
  details = {};
  players = { u1: { personaname: "Nadav", avatarfull: "https://avatar" } };
  discordStatus = 200;

  // First run seeds silently.
  assert.equal(await run(), 0);
  assert.deepEqual(known("u1"), [1, 2]);
  assert.deepEqual(known("u2"), [10]);
  assert.equal(posts.length, 0);

  const long = "x".repeat(250);
  owned.u1.push(game(3), game(4), game(5), game(6), game(7));
  owned.u2.push(game(11));
  details = {
    3: { price_overview: { final: 2000, currency: "EUR" }, header_image: "https://header", short_description: long },
    4: { price_overview: { final: 199, currency: "USD" } }, // under threshold
    // 5: Steam says the app doesn't exist -> price 0 -> skipped
    6: { short_description: "free game" }, // no price_overview -> price 0 -> skipped
    7: { price_overview: { final: 1000, currency: "USD" }, short_description: "short" }, // exactly the threshold
    11: { price_overview: { final: 1500 } }, // no currency, image or description
  };
  assert.equal(await run(), 0);
  assert.ok(detailUrls.every((url) => url.includes("cc=us")), "default currency code");
  assert.deepEqual(posts.map((p) => p.embeds[0].title), ["Game 3", "Game 7", "Game 11"]);

  const [rich, plain, other] = posts.map((p) => p.embeds[0]);
  assert.equal(rich.author.name, "Nadav just bought a game");
  assert.equal(rich.author.icon_url, "https://avatar");
  assert.equal(rich.thumbnail.url, "https://header");
  assert.equal(rich.description, "x".repeat(200) + "…");
  assert.equal(rich.fields[0].value, "€20.00");
  assert.equal(rich.url, "https://store.steampowered.com/app/3");
  assert.equal(plain.description, "short");
  assert.equal(plain.fields[0].value, "$10.00");
  assert.equal(other.author.name, "Unknown just bought a game");
  assert.equal(other.author.icon_url, undefined);
  assert.equal(other.thumbnail.url, "https://cdn.cloudflare.steamstatic.com/steam/apps/11/header.jpg");
  assert.equal(other.description, undefined);
  assert.equal(other.fields[0].value, "$15.00");
  // Nonce is derived from user + app, so a re-send of the same purchase matches.
  const nonce = (key) => require("crypto").createHash("sha256").update(key).digest("hex").slice(0, 25);
  assert.equal(posts[1].nonce, nonce("u1:7"));
  assert.equal(posts[2].nonce, nonce("u2:11"));
  assert.equal(posts[0].enforce_nonce, true);
  assert.deepEqual(known("u1"), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(known("u2"), [10, 11]);

  // Nothing new: no posts.
  assert.equal(await run(), 0);
  assert.equal(posts.length, 0);

  // Discord down: run fails, game stays unknown, next run sends it.
  owned.u1.push(game(8));
  details[8] = { price_overview: { final: 5000, currency: "USD" } };
  discordStatus = 429;
  assert.equal(await run(), 1);
  assert.ok(!known("u1").includes(8));
  discordStatus = 200;
  assert.equal(await run(), 0);
  assert.equal(posts.length, 1);
  assert.ok(known("u1").includes(8));

  // Bad Steam answers fail the run without touching the list; the other user still runs.
  for (const bad of ["http500", "noResponse", "noGames"]) {
    const before = known("u1");
    owned.u1 = bad;
    owned.u2.push(game(12 + ["http500", "noResponse", "noGames"].indexOf(bad)));
    assert.equal(await run(), 1, bad);
    assert.deepEqual(known("u1"), before, bad);
    assert.ok(known("u2").length > 2, `${bad}: user 2 still checked`);
  }

  // --- Defaults: empty PRICE_THRESHOLD means $10; CURRENCY_CODE is passed to Steam.
  main = fresh({ ...BASE_ENV, PRICE_THRESHOLD: "", CURRENCY_CODE: "gb" });
  owned = { u1: [game(1)] };
  players = {};
  assert.equal(await run(), 0);
  owned.u1.push(game(20), game(21));
  details = { 20: { price_overview: { final: 999, currency: "GBP" } }, 21: { price_overview: { final: 1000, currency: "GBP" } } };
  assert.equal(await run(), 0);
  assert.deepEqual(posts.map((p) => p.embeds[0].title), ["Game 21"]);
  assert.ok(detailUrls.every((url) => url.includes("cc=gb")));

  // --- Test alert (manual run): user 1's most-played game is re-sent, labelled,
  // even under the threshold; user 2 is untouched; the saved list has no duplicates.
  main = fresh({ ...BASE_ENV, STEAM_USER_ID: "u1,u2", PRICE_THRESHOLD: "100", TEST_ALERT: "true" });
  owned = {
    u1: [
      { appid: 1, name: "A", playtime_forever: 5 },
      { appid: 2, name: "Most played", playtime_forever: 900 },
      { appid: 3, name: "C", playtime_forever: 50 },
    ],
    u2: [game(10)],
  };
  details = { 2: { price_overview: { final: 999, currency: "USD" } } };
  players = { u1: { personaname: "Nadav" } };
  assert.equal(await run(), 0); // first run only seeds
  assert.equal(posts.length, 0);
  assert.equal(await run(), 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].embeds[0].title, "Most played");
  assert.equal(posts[0].embeds[0].author.name, "🧪 TEST — Nadav just bought a game");
  assert.deepEqual([...known("u1")].sort(), [1, 2, 3]);
  assert.deepEqual(known("u2"), [10]);
  owned.u1 = []; // nothing to test with: no alert, no error
  assert.equal(await run(), 0);
  assert.equal(posts.length, 0);

  // --- Bad config is rejected before any request.
  for (const key of ["DISCORD_TOKEN", "DISCORD_CHANNEL_ID", "STEAM_API_KEY", "STEAM_USER_ID"]) {
    main = fresh({ ...BASE_ENV, [key]: undefined });
    await assert.rejects(main(), /Missing/, key);
  }
  main = fresh({ ...BASE_ENV, STEAM_USER_ID: " , " });
  await assert.rejects(main(), /Missing/);
  main = fresh({ ...BASE_ENV, PRICE_THRESHOLD: "ten" });
  await assert.rejects(main(), /not a number/);

  // --- Run as a script: a config error prints and exits 1.
  const env = { ...process.env };
  for (const key of ENV_KEYS) delete env[key];
  const child = spawnSync(process.execPath, [INDEX], { env, encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /Missing/);

  console.log("All checks passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
