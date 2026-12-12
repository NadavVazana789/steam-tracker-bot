// Self-check with Steam and Discord faked: `node test.js`
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "steam-bot-")));
Object.assign(process.env, {
  DISCORD_TOKEN: "t",
  DISCORD_CHANNEL_ID: "c",
  STEAM_API_KEY: "k",
  STEAM_USER_ID: "u1",
  PRICE_THRESHOLD: "10",
});

let owned = [{ appid: 1, name: "Old A" }, { appid: 2, name: "Old B" }];
const prices = { 3: 2000, 4: 199, 5: 1500 };
let discordStatus = 200;
let posts = [];
let privateProfile = false;

global.fetch = async (url, options) => {
  const ok = (body, status = 200) => ({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  if (url.includes("GetOwnedGames")) return ok({ response: privateProfile ? {} : { games: owned } });
  if (url.includes("GetPlayerSummaries")) return ok({ response: { players: [{ personaname: "Nadav" }] } });
  if (url.includes("appdetails")) {
    const id = new URL(url).searchParams.get("appids");
    return ok({ [id]: { success: true, data: { price_overview: { final: prices[id], currency: "USD" } } } });
  }
  if (url.includes("discord.com")) {
    if (discordStatus === 200) posts.push(JSON.parse(options.body));
    return ok({ id: "m" }, discordStatus);
  }
  throw new Error(`unexpected ${url}`);
};

const { main } = require(path.join(__dirname, "index.js"));
const known = () => JSON.parse(fs.readFileSync("known_games.json", "utf8")).u1;
const run = async () => {
  process.exitCode = 0;
  posts = [];
  await main();
  return process.exitCode;
};

(async () => {
  // First run seeds silently.
  assert.equal(await run(), 0);
  assert.deepEqual(known(), [1, 2]);
  assert.equal(posts.length, 0);

  // $20 purchase alerts once; $1.99 is below the threshold and is only marked known.
  owned = [...owned, { appid: 3, name: "New $20" }, { appid: 4, name: "Cheap" }];
  assert.equal(await run(), 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].embeds[0].title, "New $20");
  assert.deepEqual(known(), [1, 2, 3, 4]);

  // Nothing new: no posts.
  assert.equal(await run(), 0);
  assert.equal(posts.length, 0);

  // Discord down: run fails, game stays unknown, next run sends it.
  owned = [...owned, { appid: 5, name: "Retry me" }];
  discordStatus = 429;
  assert.equal(await run(), 1);
  assert.ok(!known().includes(5));
  discordStatus = 200;
  assert.equal(await run(), 0);
  assert.equal(posts.length, 1);
  assert.ok(known().includes(5));

  // Private profile / empty Steam answer: fails without touching the list.
  privateProfile = true;
  const before = known();
  assert.equal(await run(), 1);
  assert.deepEqual(known(), before);

  process.exitCode = 0;
  console.log("All checks passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
