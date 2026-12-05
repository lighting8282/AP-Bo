// The browser client's wiring, with the room stubbed out.

import { BoClient } from "../src/client.js";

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
  c.client = {
    socket: { disconnect() { left = true; } },
    items: { received: [{ name: "Table 1 Unlocked" }] },
  };
  c.connected = true;
  c.startFreePlay();
  ok(left, "Just play left the room's socket open");
  c.syncItems(); // an item arriving from the room
  ok(c.session.unlockedTables.size === 10,
    "an item from the room replaced the free-play deck (tables locked)");
  ok(c.session.discardPiles === 4, "an item from the room took the free-play discard piles");
}

for (const f of failures) console.log(`FAIL ${f}`);
console.log(`client: ${checks} checks, ${failures.length} failures`);
process.exit(failures.length ? 1 : 0);
