// Archipelago wiring for the browser client. Mirrors apbo/client/context.py:
// the session holds the game, this holds the socket, the UI reads both.
//
// Same save key and payload as the desktop client, so the two can take turns
// on one slot. Nothing is saved until the restore has landed, or the empty
// stats built on connect would overwrite the real ones.

import { Client } from "../node_modules/archipelago.js/dist/index.js?v=9e244cdd";

import {
  AP_POINT, DISCARD_PILE, GAME_NAME, TABLE_COUNT, tableUnlock,
} from "./data.js?v=9e244cdd";
import { GOAL_ALL_TABLES, BoSession, Stats, resultText } from "./session.js?v=9e244cdd";

/** Free play is the printed game: every table open, four discard piles. */
const FREE_PLAY_SLOT = Object.freeze({ goal: GOAL_ALL_TABLES, checks_per_table: 3, store_slots: 0 });
const FREE_PLAY_ITEMS = [
  ...Array.from({ length: TABLE_COUNT }, (_, i) => tableUnlock(i + 1)),
  DISCARD_PILE, DISCARD_PILE,
];
const FREE_PLAY_KEY = "apbo_free_play";
/** Said when the room drops; the desktop client says the same. */
export const DROPPED = "Disconnected. Nothing you play counts until you reconnect.";

/** How long a room gets to answer before we give up on it. */
const ANSWER_MS = 30000;

/**
 * `work`, or an error once the socket closes or nothing has come back in
 * time. archipelago.js waits forever for a reply that a dropped line lost.
 */
export function answered(client, work, ms = ANSWER_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => giveUp("the room didn't answer."), ms);
    const giveUp = (why) => {
      clearTimeout(timer);
      reject(new Error(why));
      // If it does come through after all, don't leave it logged in.
      work.then(() => client.socket.disconnect(), () => {});
    };
    client.socket.on("disconnected", () => giveUp("the room closed the connection."));
    work.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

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
    this.killed = false;
    this.slotName = "";
    this.connectError = ""; // why the last attempt failed, until it is old news
    this.attempt = 0; // bumped by every connect and Just play: only the last one counts
  }

  /** The tests put a stand-in here. */
  makeClient() {
    return new Client();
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
      this.onLog(`DeathLink from ${source}${cause ? `: ${cause}` : ""}`, true);
      if (!this.session.table || this.session.gameOver) {
        this.onLog("No game in progress, so nothing to lose.");
        return;
      }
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
    this.attempt += 1;
    this.connectError = "";
    this.connected = false;
    this.disconnected = false;
    this.client.socket.disconnect();
    this.offline = true;
    this.goalSent = false;
    this.session = new BoSession(FREE_PLAY_SLOT);
    this.session.setItems(FREE_PLAY_ITEMS);
    this.session.autoStock = this.autoStockPref;
    if (fresh) this.#writeLocal(null);
    const stored = this.#readLocal();
    if (stored && stored.gamesPlayed) {
      this.session.stats = stored;
      this.onLog(`Free play: restored ${stored.gamesPlayed} game(s), ${stored.gamesWon} won.`);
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
  /**
   * Join a room. Nothing you have now is let go of until the new room has
   * answered in full, so a mistyped slot name does not cost you the game on
   * the table. Resolves to null if Just play was pressed meanwhile.
   */
  async connect(url, slotName, password = "") {
    // Omit the key when there is no password: archipelago.js spreads options
    // over its defaults, and `password: undefined` hangs the login.
    const options = {};
    if (password) options.password = password;
    this.attempt += 1;
    const { attempt } = this;
    // A client of its own per connection: archipelago.js does not tie a
    // socket's close to that socket, so on a shared client an old connection
    // finally timing out closed the new one.
    const client = this.makeClient();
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
      throw err;
    }
    if (attempt !== this.attempt) {
      client.socket.disconnect();
      return null;
    }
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
        if (name.startsWith("Table ") || name === AP_POINT) continue;
        const fresh = n - (counts[name] ?? 0);
        if (fresh > 0) this.onLog(`Received: ${name}${fresh > 1 ? ` x${fresh}` : ""}.`, true);
      }
    }
    this.onUpdate();
  }

  restore(stats) {
    if (stats) {
      this.session.stats = stats;
      this.onLog(`Restored ${stats.gamesPlayed} game(s), ${stats.gamesWon} won.`);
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
        this.onLog(`Sending ${fresh.length} ${fresh.length === 1 ? "check" : "checks"}.`);
        changed = true;
      }
    }
    if (changed) this.save();
    if (s.goalMet && !this.goalSent && this.connected) {
      this.client.goal();
      this.goalSent = true;
      if (!this.goalKnown) this.onLog("Goal complete!", true);
    }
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

  setAutoStock(on) {
    this.session.autoStock = on;
    try {
      localStorage.setItem("apbo_auto_stock", on ? "1" : "0");
    } catch { /* fine */ }
    if (on && this.session.myTurn) this.session.afterHumanAction();
    this.afterAction();
  }
}
