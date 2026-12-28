// Archipelago wiring for the browser client. Mirrors apbo/client/context.py:
// the session holds the game, this holds the socket, the UI reads both.
//
// Same save key and payload as the desktop client, so the two can take turns
// on one slot. Nothing is saved until the restore has landed, or the empty
// stats built on connect would overwrite the real ones.

import { Client } from "../node_modules/archipelago.js/dist/index.js?v=f55942cb";

import {
  AP_POINT, DISCARD_PILE, GAME_NAME, TABLE_COUNT, checksText, tableUnlock,
} from "./data.js?v=f55942cb";
import { GOAL_ALL_TABLES, BoSession, Stats, resultText } from "./session.js?v=f55942cb";

/** Free play is the printed game: every table open, four discard piles. */
const FREE_PLAY_SLOT = Object.freeze({ goal: GOAL_ALL_TABLES, checks_per_table: 3, store_slots: 0 });
const FREE_PLAY_ITEMS = [
  ...Array.from({ length: TABLE_COUNT }, (_, i) => tableUnlock(i + 1)),
  DISCARD_PILE, DISCARD_PILE,
];
const FREE_PLAY_KEY = "apbo_free_play";
/** Said when the room drops; the desktop client says the same. */
export const DROPPED = "Disconnected. Nothing you play counts until you reconnect.";

/** How long a room may stay silent before we give up on it. */
const ANSWER_MS = 30000;

/**
 * `work`, or an error once the socket closes or goes silent. archipelago.js
 * waits forever for a reply that a dropped line lost. The limit is on silence,
 * not on the whole login: a big room on a slow line takes longer than that.
 */
export function answered(client, work, ms = ANSWER_MS) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = 0;
    const wait = () => {
      clearTimeout(timer);
      if (!done) timer = setTimeout(() => giveUp("the room didn't answer."), ms);
    };
    const giveUp = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(why));
      // If it does come through after all, don't leave it logged in.
      work.then(() => client.socket.disconnect(), () => {});
    };
    client.socket.on("disconnected", () => giveUp("the room closed the connection."));
    client.socket.on("receivedPacket", wait);
    wait();
    const settle = (end) => (value) => {
      done = true;
      clearTimeout(timer);
      end(value);
    };
    work.then(settle(resolve), settle(reject));
  });
}

/**
 * Every game's item and location names, kept from one connection to the next.
 * Each connection has a client of its own, and downloaded them all again.
 */
const packages = new Map();
export function sharePackages(client) {
  client.package.setCache({
    getPackage: async (game, checksum) => {
      const kept = packages.get(game);
      return kept && kept.checksum === checksum ? kept : null;
    },
  });
  // As each one lands, so a login that fails halfway has not wasted them.
  client.socket.on("dataPackage", (packet) => {
    for (const [game, data] of Object.entries(packet.data.games)) packages.set(game, data);
  });
  return client;
}

/** "Ada fell in lava" as a sentence, to stand next to others. */
const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);
const games = (n) => `${n} ${n === 1 ? "game" : "games"}`;

function selfOf(client) {
  try {
    return client.players.self ?? null;
  } catch {
    return null;
  }
}

function saveKeyOf(client) {
  const self = selfOf(client);
  return `apbo_game_${self?.team ?? 0}_${self?.slot ?? 0}`;
}

export class BoClient {
  /**
   * onLog(text, notice): notice is true for news worth showing next to the
   * hand (a DeathLink, an item, the goal), not only in the log.
   */
  constructor({ onUpdate = () => {}, onLog = () => {}, onMessage = () => {} } = {}) {
    this.client = this.makeClient();
    this.session = new BoSession();
    this.onUpdate = onUpdate;
    this.onLog = onLog;
    this.onMessage = onMessage;
    this.connected = false;
    this.disconnected = false; // the room dropped while you were in it
    this.offline = false;
    this.restoreState = "needed";
    this.goalSent = false;
    this.goalKnown = false; // the goal was already met when you connected
    this.goalNews = false; // just reached: said until the next table starts
    this.killed = false;
    this.slotName = "";
    this.connectError = ""; // why the last attempt failed, until it is old news
    this.attempt = 0; // bumped by every connect, Cancel and Just play: only the last one counts
    this.pending = null; // the client of a connect still waiting for its room
  }

  /** The tests put a stand-in here. */
  makeClient() {
    return sharePackages(new Client());
  }

  // archipelago.js never drops a listener, so each one checks that its client
  // is still the one in use: a room you left can go on talking for a while.
  #listen(client) {
    const current = () => client === this.client && !this.offline;
    client.items.on("itemsReceived", () => {
      if (current()) this.syncItems();
    });
    client.messages.on("message", (text, nodes) => {
      if (current()) this.onMessage(text, nodes);
    });
    client.deathLink.on("deathReceived", (source, _time, cause) => {
      if (!current() || !this.connected || !this.session.deathLink) return;
      if (!this.session.table || this.session.gameOver) {
        this.onLog(`DeathLink from ${source}${cause ? `: ${sentence(cause)}` : "."} `
          + "No game in progress, so nothing to lose.", true);
        this.onUpdate();
        return;
      }
      // The result says who it came from: here only what happened to them.
      if (cause) this.onLog(sentence(cause), true);
      this.killed = true;
      this.session.forfeit(source || "another player");
      this.afterAction();
    });
    client.socket.on("disconnected", () => {
      if (current()) this.dropped();
    });
  }

  /** The room closed: play goes on, but only play while connected counts. */
  dropped() {
    if (!this.connected) return;
    this.connected = false;
    this.disconnected = true;
    this.connectError = "";
    this.onLog(DROPPED, true);
    this.onUpdate();
  }

  get saveKey() {
    return saveKeyOf(this.client);
  }

  // -- free play -------------------------------------------------------------
  startFreePlay({ fresh = false } = {}) {
    // "Just play" is on the form "Connection…" opens while still connected.
    // Not connected first: leaving on purpose is not a dropped room.
    this.cancelConnect();
    this.connectError = "";
    this.connected = false;
    this.disconnected = false;
    this.client.socket.disconnect();
    this.offline = true;
    this.goalSent = false;
    this.goalNews = false;
    this.session = new BoSession(FREE_PLAY_SLOT);
    this.session.setItems(FREE_PLAY_ITEMS);
    this.session.autoStock = this.autoStockPref;
    if (fresh) this.#writeLocal(null);
    const stored = this.#readLocal();
    if (stored && stored.gamesPlayed) {
      this.session.stats = stored;
      this.onLog(`Free play: restored ${games(stored.gamesPlayed)}, ${stored.gamesWon} won.`);
    } else {
      this.onLog("Free play -- no server. Every table is open; pick one.");
    }
    this.restoreState = "done";
    this.onUpdate();
  }

  #writeLocal(payload) {
    try {
      if (payload === null) localStorage.removeItem(FREE_PLAY_KEY);
      else localStorage.setItem(FREE_PLAY_KEY, JSON.stringify(payload));
    } catch { /* storage refused (private window): play on */ }
  }

  #readLocal() {
    try {
      const raw = localStorage.getItem(FREE_PLAY_KEY);
      return raw === null ? null : Stats.fromPayload(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  // -- connection ------------------------------------------------------------
  /** Stop waiting for a room: whatever it says now, you stay where you are. */
  cancelConnect() {
    this.attempt += 1;
    this.pending?.socket.disconnect();
    this.pending = null;
  }

  /**
   * Join a room. Nothing you have now is let go of until the new room has
   * answered in full, so a mistyped slot name does not cost you the game on
   * the table. Resolves to null if Cancel or Just play was pressed meanwhile.
   */
  async connect(url, slotName, password = "") {
    // Omit the key when there is no password: archipelago.js spreads options
    // over its defaults, and `password: undefined` hangs the login.
    const options = {};
    if (password) options.password = password;
    this.cancelConnect(); // one at a time
    const { attempt } = this;
    // A client of its own per connection: archipelago.js does not tie a
    // socket's close to that socket, so on a shared client an old connection
    // finally timing out closed the new one.
    const client = this.makeClient();
    this.pending = client;
    let slotData;
    let stats;
    try {
      [slotData, stats] = await answered(client, (async () => [
        await client.login(url, slotName, GAME_NAME, options),
        // Also before the switch: without the saved stats, the empty ones
        // would be saved over them.
        await client.storage.fetch(saveKeyOf(client)),
      ])());
    } catch (err) {
      client.socket.disconnect();
      if (attempt !== this.attempt) return null;
      this.pending = null;
      throw err;
    }
    if (attempt !== this.attempt) {
      client.socket.disconnect();
      return null;
    }
    this.pending = null;
    const old = this.client;
    this.client = client;
    this.#listen(client);
    old.socket.disconnect();
    this.connected = false; // the starting items are not news
    this.offline = false;
    this.disconnected = false;
    this.connectError = "";
    this.slotName = slotName;
    this.session = new BoSession(slotData);
    this.session.autoStock = this.autoStockPref;
    this.session.reported = new Set(client.room.checkedLocations);
    this.goalSent = false;
    this.killed = false;
    if (this.session.deathLink) client.deathLink.enableDeathLink();
    this.syncItems();
    this.restore(Stats.fromPayload(stats));
    this.connected = true;
    this.onLog(`Connected as ${slotName}.`);
    this.afterAction();
    return slotData;
  }

  syncItems() {
    // Free play deals its own items; the room's are not part of it.
    if (this.offline) return;
    const before = this.session.unlockedTables;
    const counts = { ...this.session.counts };
    this.session.setItems(this.client.items.received.map((item) => item.name));
    if (this.connected) {
      for (const t of this.session.unlockedTables) if (!before.has(t)) this.onLog(`Table ${t} unlocked.`, true);
      // Power items, traps and fillers: say what arrived, not only tables.
      for (const [name, n] of Object.entries(this.session.counts)) {
        if (name.startsWith("Table ")) continue;
        const fresh = n - (counts[name] ?? 0);
        if (fresh <= 0) continue;
        const opened = name === AP_POINT ? this.session.openedText(counts[name] ?? 0) : "";
        this.onLog(`Received: ${name}${fresh > 1 ? ` x${fresh}` : ""}.${opened}`, true);
      }
    }
    this.onUpdate();
  }

  restore(stats) {
    if (stats) {
      this.session.stats = stats;
      this.onLog(`Restored ${games(stats.gamesPlayed)}, ${stats.gamesWon} won.`);
    }
    // Met on an earlier visit: tell the room again, but it is not news.
    this.goalKnown = this.session.goalMet;
    this.restoreState = "done";
  }

  async save() {
    if (this.restoreState !== "done") return;
    const payload = this.session.stats.toPayload();
    if (this.offline) {
      this.#writeLocal(payload);
      return;
    }
    if (!this.connected) return;
    try {
      await this.client.storage.prepare(this.saveKey, {}).replace(payload).commit();
    } catch (err) {
      this.onLog(`Could not save: ${err.message}`);
    }
  }

  // -- after every action ----------------------------------------------------
  /** Settle a finished game, send new checks, save, and trip the goal. */
  afterAction() {
    const s = this.session;
    const metBefore = s.goalMet;
    let changed = false;
    if (s.gameOver && !s.lastResult) {
      const result = s.settle();
      result.counted = !this.disconnected;
      this.onLog(resultText(result));
      changed = true;
      // A called game (nobody out) is not a loss and sends no death.
      if (result.lost && this.connected && s.deathLink && !this.killed) {
        const name = selfOf(this.client)?.name ?? "A player";
        this.client.deathLink.sendDeathLink(name, `${name} lost at AP Bo.`);
        this.onLog("Sending a DeathLink.");
      }
      this.killed = false;
    }
    if (this.restoreState === "done" && !this.offline) {
      const fresh = s.newChecks();
      if (fresh.length && this.connected) {
        this.client.check(...fresh);
        this.onLog(checksText(fresh), true);
        changed = true;
      }
    }
    if (changed) this.save();
    if (s.goalMet && !this.goalSent && this.connected) {
      this.client.goal();
      this.goalSent = true;
      if (!this.goalKnown) this.#reachGoal();
    }
    if (this.offline && s.goalMet && !metBefore) this.#reachGoal();
    this.onUpdate();
  }

  buy(slot) {
    if (this.disconnected) throw new Error("Reconnect to buy: nothing counts while you're disconnected.");
    const id = this.session.buy(slot);
    this.afterAction();
    return id;
  }

  /** The player's Auto-stock choice, kept across games and reconnects. */
  get autoStockPref() {
    try {
      return localStorage.getItem("apbo_auto_stock") === "1";
    } catch {
      return false;
    }
  }

  #reachGoal() {
    this.goalNews = true;
    this.onLog("Goal complete!");
  }

  setAutoStock(on) {
    this.session.autoStock = on;
    try {
      localStorage.setItem("apbo_auto_stock", on ? "1" : "0");
    } catch { /* fine */ }
    if (on && this.session.myTurn) this.session.afterHumanAction();
    this.afterAction();
  }
}
