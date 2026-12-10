// The browser client's wiring, with the room stubbed out.

import { BoClient, DROPPED } from "../src/client.js";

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

for (const f of failures) console.log(`FAIL ${f}`);
console.log(`client: ${checks} checks, ${failures.length} failures`);
process.exit(failures.length ? 1 : 0);
