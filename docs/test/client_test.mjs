// The browser client's wiring, with the room stubbed out.

import { BoClient, DROPPED, answered, sharePackages } from "../src/client.js";

let checks = 0;
const failures = [];
function ok(cond, what) {
  checks += 1;
  if (!cond) failures.push(what);
}

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

// -- a seed, then free play --------------------------------------------------
{
  const c = new BoClient();
  let left = false;
  const said = [];
  c.onLog = (text) => said.push(text);
  c.client = {
    // A real socket reports the close as it happens.
    socket: { disconnect() { left = true; c.dropped(); } },
    items: { received: [{ name: "Table 1 Unlocked" }] },
  };
  c.connected = true;
  c.startFreePlay();
  ok(left, "Just play left the room's socket open");
  ok(!said.includes(DROPPED) && !c.disconnected, "leaving the room for Just play was reported as a dropped room");
  c.syncItems(); // an item arriving from the room
  ok(c.session.unlockedTables.size === 10,
    "an item from the room replaced the free-play deck (tables locked)");
  ok(c.session.discardPiles === 4, "an item from the room took the free-play discard piles");
}

// -- the room drops mid-game ------------------------------------------------
{
  const c = new BoClient();
  const said = [];
  c.onLog = (text, notice) => said.push([text, notice]);
  c.connected = true;
  c.dropped();
  ok(c.disconnected && !c.connected, "a dropped room still counted as connected");
  ok(said.some(([t, n]) => t === DROPPED && n), "a dropped room was not said next to the hand");
  said.length = 0;
  c.dropped(); // the socket can report the same close twice
  ok(said.length === 0, "a second close repeated the warning");
}

/** A room that answers, refuses or goes quiet, in place of archipelago.js. */
function room({ slot = 1, items = ["Table 1 Unlocked"], saved = null, refuse = null, quiet = "" } = {}) {
  const on = {};
  const listen = (event, fn) => { (on[event] ??= []).push(fn); };
  const never = new Promise(() => {});
  const r = {
    open: true,
    sent: [],
    emit: (event, ...args) => (on[event] ?? []).forEach((fn) => fn(...args)),
    socket: { on: listen, disconnect() { if (r.open) { r.open = false; r.emit("disconnected"); } } },
    items: { on: listen, received: items.map((name) => ({ name })) },
    messages: { on: listen },
    deathLink: { on: listen, enableDeathLink() {}, sendDeathLink: (...a) => r.sent.push(["death", ...a]) },
    room: { checkedLocations: [] },
    players: { self: { team: 0, slot, name: "Ada" } },
    storage: {
      fetch: () => (quiet === "save" ? never : Promise.resolve(saved)),
      prepare: () => ({ replace: (v) => ({ commit: async () => r.sent.push(["save", v]) }) }),
    },
    login: () => (quiet === "login" ? never : refuse ? Promise.reject(refuse)
      : Promise.resolve({ checks_per_table: 2, death_link: 1, store_slots: 2 })),
    check: (...ids) => r.sent.push(["check", ...ids]),
    goal: () => r.sent.push(["goal"]),
  };
  return r;
}
const joined = (rooms) => {
  const c = new BoClient();
  const said = [];
  c.onLog = (text, notice) => said.push([text, Boolean(notice)]);
  c.makeClient = () => rooms.shift();
  return [c, said];
};
const news = (said) => said.filter(([, notice]) => notice).map(([text]) => text);

// -- connecting -----------------------------------------------------------------
{
  const [first, wrong, second] = [room(), room({ refuse: new Error("no") }), room({ slot: 2 })];
  const [c, said] = joined([first, wrong, second]);
  await c.connect("ws://a", "Ada");
  ok(c.connected && news(said).length === 0, `connecting made news of old items: ${news(said)}`);
  c.session.start(1);
  const game = c.session;
  await c.connect("ws://a", "Typo").then(() => ok(false, "a refusal was not reported"), () => {});
  ok(c.connected && c.session === game && first.open, "a refused connect lost the room and the game you were in");
  await c.connect("ws://b", "Ben");
  ok(c.connected && c.slotName === "Ben" && !first.open, "the old room was left open");
  ok(news(said).length === 0, `switching rooms on purpose was reported as a drop: ${news(said)}`);
  first.emit("disconnected"); // its socket gives up at last
  first.emit("itemsReceived");
  ok(c.connected, "the old connection's close disconnected the new one");
  second.emit("disconnected");
  ok(c.disconnected && news(said).includes(DROPPED), "a real drop was missed");
}
for (const quiet of ["login", "save"]) {
  const lost = room({ quiet });
  const [c] = joined([lost]);
  const attempt = c.connect("ws://a", "Ada").then(() => "joined", (err) => err.message);
  await new Promise((r) => setTimeout(r, 5));
  lost.socket.disconnect();
  const said = await Promise.race([attempt, new Promise((r) => setTimeout(() => r("still waiting"), 200))]);
  ok(said.includes("closed the connection"), `a drop during ${quiet} left Connect waiting: ${said}`);
  ok(!c.connected && c.restoreState !== "done", `a drop during ${quiet} could save over the real stats`);
}
{
  const silent = room({ quiet: "login" });
  const said = await answered(silent, silent.login(), 20).catch((err) => err.message);
  ok(said.includes("didn't answer"), "a room that never answers was waited on for good");
}
{
  // Slow, but never silent for long: a big room on a poor line.
  const slow = room();
  const login = new Promise((resolve) => { setTimeout(() => resolve("in"), 90); });
  const ticks = setInterval(() => slow.emit("receivedPacket"), 10);
  const said = await answered(slow, login, 40).catch((err) => err.message);
  clearInterval(ticks);
  ok(said === "in", `a slow login that kept receiving was given up on: ${said}`);
}
{
  // The names one connection downloaded serve the next.
  const wired = () => {
    const c = { on: {}, socket: { on: (event, fn) => { c.on[event] = fn; } }, package: { setCache: (cache) => { c.cache = cache; } } };
    return sharePackages(c);
  };
  wired().on.dataPackage({ data: { games: { Clique: { checksum: "abc", item_name_to_id: {} } } } });
  const { cache } = wired();
  ok((await cache.getPackage("Clique", "abc"))?.checksum === "abc", "the names were downloaded again");
  ok(await cache.getPackage("Clique", "new") === null && await cache.getPackage("Other", "abc") === null,
    "out-of-date or missing names were used");
}
{
  const [first, late] = [room(), room()];
  const [c] = joined([first, late]);
  await c.connect("ws://a", "Ada");
  c.session.start(1);
  const game = c.session;
  const attempt = c.connect("ws://b", "Ben");
  c.cancelConnect();
  ok(await attempt === null && c.session === game && c.connected && first.open && !late.open,
    "a cancelled room took over when it answered");
}
{
  // DeathLinks: said once, in full sentences.
  const r = room({ items: ["Table 1 Unlocked"] });
  const [c, said] = joined([r]);
  await c.connect("ws://a", "Ada");
  let drawn = 0;
  c.onUpdate = () => { drawn += 1; };
  r.emit("deathReceived", "Cyd", 0, "Cyd fell in lava");
  ok(news(said).join() === "DeathLink from Cyd: Cyd fell in lava. No game in progress, so nothing to lose." && drawn,
    `a death between games: ${news(said)}, drawn ${drawn}`);
  said.length = 0;
  c.session.start(1);
  r.emit("deathReceived", "Cyd", 0, "Cyd fell in lava");
  ok(said.map(([t]) => t).slice(0, 2).join(" ") === "Cyd fell in lava. You lost Table 1 to a DeathLink from Cyd.",
    `a death mid-game: ${said.map(([t]) => t)}`);
}
{
  // AP Points say what they opened.
  const r = room({ items: ["Table 1 Unlocked"] });
  const [c, said] = joined([r]);
  await c.connect("ws://a", "Ada");
  r.items.received.push({ name: "AP Point" });
  r.emit("itemsReceived");
  ok(news(said).join() === "Received: AP Point. Store slot 1 is open.", `an AP Point: ${news(said)}`);
}
{
  const late = room();
  const [c] = joined([late]);
  const attempt = c.connect("ws://a", "Ada");
  c.startFreePlay();
  ok(await attempt === null && c.offline && !late.open, "a room that answered late took over from Just play");
}

// -- what is said, and what counts -------------------------------------------------
{
  const r = room({ items: ["Table 1 Unlocked", "AP Point"] });
  const [c, said] = joined([r]);
  await c.connect("ws://a", "Ada");
  c.session.start(1);
  c.session.forfeit();
  c.afterAction();
  const death = r.sent.find(([what]) => what === "death");
  ok(death?.[2] === "Ada lost at AP Bo.", `the DeathLink does not say who: ${death}`);
  r.socket.disconnect();
  c.session.start(1);
  c.session.forfeit();
  c.afterAction();
  ok(said.some(([t]) => t === "You forfeited Table 1. Not counted: you're disconnected."),
    "a loss while disconnected claimed to count");
  ok(r.sent.filter(([what]) => what === "death").length === 1, "a loss while disconnected sent a death");
  let refused = "";
  try { c.buy(1); } catch (err) { refused = err.message; }
  ok(refused.startsWith("Reconnect to buy") && !c.session.stats.bought.size, "the store sold a slot while disconnected");
}
for (const before of [true, false]) {
  const { Stats } = await import("../src/session.js");
  const stats = new Stats();
  if (before) stats.tablesWon.add(10);
  const r = room({ saved: stats.toPayload() });
  const [c, said] = joined([r]);
  await c.connect("ws://a", "Ada");
  c.session.stats.tablesWon.add(10);
  c.afterAction();
  ok(r.sent.some(([what]) => what === "goal"), "the goal was not sent");
  ok(c.goalNews === !before && said.some(([t]) => t === "Goal complete!") === !before, `goal met before: ${before}, news: ${c.goalNews}`);
  ok(before || news(said).includes("Check sent: Table 10 - Won."), `the check sent is not named: ${news(said)}`);
}

for (const f of failures) console.log(`FAIL ${f}`);
console.log(`client: ${checks} checks, ${failures.length} failures`);
process.exit(failures.length ? 1 : 0);
