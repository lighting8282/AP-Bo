// The page. Reads the session, acts only through it and the client, and
// redraws the whole board after every change -- it is a few dozen elements.
//
// Input model (same as the desktop tab): tap a source to select it, and the
// build piles it fits light up; tap one to play. Tapping the selected card
// again only deselects it: a card is never played without choosing its pile.
// A selected hand card plus a tap on one of your discard piles discards it and
// ends the turn.

import { WILD, cardFile, cardName } from "./cards.js?v=f55942cb";
import {
  MULLIGAN, LOCKED_DISCARD, RIVAL_WILD, SPARE_WILD, STACKED_STOCK, STOCK_SHRINK, STORE_PRICES,
  TABLES, TIERS, describeTable, storeGate,
} from "./data.js?v=f55942cb";
import { BUILD_PILES, MAX_DISCARD_PILES, PLAYING } from "./engine.js?v=f55942cb";
import { HUMAN, resultText, youText } from "./session.js?v=f55942cb";
import { BoClient, DROPPED } from "./client.js?v=f55942cb";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A card as a screen reader should say it: "wild", not "W". */
const spoken = (card) => (card === WILD ? "wild" : cardName(card));

const ui = {
  selected: null,       // ["hand", i] | ["stock", 0] | ["discard", p]
  hint: null,           // the last hint, until anything else happens
  busy: false,          // opponents are moving
  run: 0,               // which opponents' run owns `busy`
  eventCursor: 0,
  eventGame: -1,
  flash: null,          // {parts, until}: a refusal or news, shown next to the hand
  flashTimer: 0,
  connecting: false,
  connectRun: 0,        // which Connect owns `connecting`: Cancel and Just play take it away
  room: null,           // {server, slot} of the room you are in
  recap: "",            // what the opponents just did
  marks: new Map(),     // what just changed, "build-0" or "opp-1-2": since when, or Infinity until your turn
  finished: new Map(),  // build piles just completed: {card, at}
  resultOf: null,       // the result on screen, and when it came up
  resultAt: 0,
  pressed: 0,           // when a finger or the mouse went down on a button
  held: 0,              // the redraw waiting for it to come up
  fresh: null,          // hand cards from this index on were just drawn
  pileKey: "",          // "build" after B, "discard" after D: the next 1-4 picks one
  lostFocus: "",        // the control the keyboard was on when a redraw took it away
};

const client = new BoClient({
  onUpdate: () => render(),
  onLog: (text, notice) => {
    log(text, "sys");
    if (notice) flash(text, 8000, false);
  },
  onMessage: (text) => log(text, "room"),
});
const session = () => client.session;
const gameInProgress = () => Boolean(session().table) && session().table.state === PLAYING;
const deathLinkOn = () => client.connected && session().deathLink;

// -- log ---------------------------------------------------------------------
// It follows the newest line until you scroll up yourself. A window made shorter
// also leaves it short of the end, which is not you scrolling.
let following = true;
let logSize = "";
const sizeOf = (box) => `${box.clientWidth}x${box.clientHeight}`;
function followLog() {
  const box = $("log");
  if (following) box.scrollTop = box.scrollHeight;
  logSize = sizeOf(box);
}
$("log").addEventListener("scroll", () => {
  const box = $("log");
  if (sizeOf(box) === logSize) following = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
});
new ResizeObserver(followLog).observe($("log"));

function log(text, cls = "") {
  const box = $("log");
  const line = el("div", cls, text);
  box.append(line);
  while (box.childElementCount > 400) box.firstElementChild.remove();
  followLog();
}

/**
 * Show a refusal or a piece of news in the prompt, next to the hand: on a
 * phone the log is below the fold, so a wrong tap there did nothing visible.
 * News adds up; a refusal takes the place of the last one.
 */
function flash(text, ms = 4000, refusal = true) {
  const now = Date.now();
  const parts = (ui.flash && ui.flash.until > now ? ui.flash.parts : [])
    .filter((p) => p.text !== text && !(refusal && p.refusal));
  ui.flash = { parts: [...parts, { text, refusal }], until: now + ms };
  clearTimeout(ui.flashTimer);
  ui.flashTimer = setTimeout(() => {
    ui.flash = null;
    render();
  }, ms);
}

/** You acted again: the last refusal is old news. */
function clearFlash() {
  ui.flash = null;
  clearTimeout(ui.flashTimer);
}

// -- motion ------------------------------------------------------------------
const MARK_MS = 2000;   // the ring on a pile that changed, as in style.css
const FINISH_MS = 550;  // the 12 on a completed pile, as in style.css

/** Pick up an animation where the last redraw left it: each one is a new element. */
function since(node, at) {
  node.style.setProperty?.("--since", `${at - Date.now()}ms`);
}

const mark = (key) => ui.marks.set(key, ui.busy ? Infinity : Date.now());
const isMarked = (key) => ui.marks.has(key) && Date.now() - ui.marks.get(key) < MARK_MS;

/** Your turn again: the rings start to fade. */
function fadeMarks() {
  for (const [key, at] of ui.marks) if (at === Infinity) ui.marks.set(key, Date.now());
}

function clearMarks() {
  ui.marks.clear();
  ui.finished.clear();
}

/** Ring what opponents changed, and show the 12 a completed pile takes away. */
function markEvents(events) {
  let last = null;
  for (const { seat, text } of events) {
    const played = /^plays (W|\d+)\b.* onto build pile (\d)$/.exec(text);
    const done = /^completes build pile (\d)$/.exec(text);
    const discarded = /^discards .* to discard pile (\d)$/.exec(text);
    if (played) last = played[1] === "W" ? WILD : Number(played[1]);
    if (done) ui.finished.set(Number(done[1]) - 1, { card: last, at: Date.now() });
    if (seat === HUMAN || seat < 0) continue;
    if (played) mark(`build-${played[2] - 1}`);
    if (discarded) mark(`opp-${seat}-${discarded[1] - 1}`);
  }
}

/** Auto-stock moved your stockpile by itself: ring it and where it went. */
function markAutoStock() {
  const { table, autoPlayed } = session();
  if (!table || !autoPlayed) return "";
  mark("stock");
  table.events.filter((e) => e.seat === HUMAN && e.text.includes("from the stockpile")).slice(-autoPlayed)
    .forEach((e) => mark(`build-${/onto build pile (\d)/.exec(e.text)[1] - 1}`));
  return `Auto-stock played ${plural(autoPlayed, "card")}.`;
}

const still = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

function animate(node, frames, duration) {
  if (!still()) node?.animate?.(frames, { duration, easing: "cubic-bezier(.2,.8,.2,1)" });
}

const placeOf = (key) => focusables.get(key)?.getBoundingClientRect?.();

/** Slide the card now on `key` over from where it was. Never holds up a tap. */
function travel(from, key) {
  const node = focusables.get(key);
  const to = placeOf(key);
  const faces = node?.querySelectorAll?.("img") ?? [];
  if (!from || !to || !faces.length) return;
  const move = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width})`;
  node.style.zIndex = 3; // over the piles beside it
  // The last face is the one on top: the 12 of a pile just completed.
  animate(faces[faces.length - 1], [{ transformOrigin: "0 0", transform: move }, { transformOrigin: "0 0", transform: "none" }], 180);
}

const shake = (key) => animate(focusables.get(key),
  [0, 4, -4, 2, 0].map((x) => ({ transform: `translateX(${x}px)` })), 150);

function drainEvents() {
  const s = session();
  const t = s.table;
  if (!t) return;
  if (s.gameId !== ui.eventGame) {
    ui.eventGame = s.gameId;
    ui.eventCursor = 0;
  }
  ui.eventCursor = Math.min(ui.eventCursor, t.events.length); // an undo shortens it
  const fresh = t.events.slice(ui.eventCursor);
  markEvents(fresh);
  for (const e of fresh) {
    if (e.seat === HUMAN) log(youText(e.text), "you");
    else log(e.seat < 0 ? e.text : `${t.seats[e.seat].name} ${e.text}`);
  }
  ui.eventCursor = t.events.length;
}

/**
 * "CPU 1 played 3 cards (1 from the stockpile), then discarded 8." per
 * opponent, after yours if the computer played it (Auto turn).
 */
function turnSummary(t, from) {
  const per = new Map();
  for (const e of t.events.slice(from)) {
    if (e.seat < 0) continue;
    // Yours only if it came first: after the others it is your next turn.
    if (e.seat === HUMAN && per.size && !(per.size === 1 && per.has(HUMAN))) continue;
    const s = per.get(e.seat) ?? { plays: 0, stock: 0, end: "" };
    if (e.text.startsWith("plays the last")) s.end = "won";
    else if (e.text.startsWith("plays ")) {
      s.plays += 1;
      if (e.text.includes("from the stockpile")) s.stock += 1;
    } else if (e.text.startsWith("discards ")) s.end = `discarded ${e.text.split(" ")[1]}`;
    else if (e.text.includes("passes")) s.end = "passed";
    per.set(e.seat, s);
  }
  return [...per].map(([seat, s]) => {
    const parts = [];
    if (s.plays) parts.push(`played ${plural(s.plays, "card")}${s.stock ? ` (${s.stock} from the stockpile)` : ""}`);
    if (s.end) parts.push(s.end);
    return `${seat === HUMAN ? "You" : t.seats[seat].name} ${parts.join(s.end === "won" ? " and " : ", then ") || "did nothing"}.`;
  }).join(" ");
}

// -- actions -----------------------------------------------------------------
/** Something you did that the board alone doesn't make plain. */
function say(text) {
  log(text, "you");
  flash(text, 4000, false);
}

function attempt(fn) {
  try {
    fn();
    return true;
  } catch (err) {
    log(err.message, "sys");
    flash(err.message);
    render();
    return false;
  } finally {
    drainEvents();
  }
}

/**
 * Run each opponent's turn with a pause between, so you can follow it. The
 * recap tells of everything after event `since`.
 */
async function runOpponents(since = null) {
  const s = session();
  const delay = Number($("speed").value);
  const run = ++ui.run;
  const from = since ?? (s.table ? s.table.events.length : 0);
  ui.busy = true;
  ui.recap = "";
  ui.marks.clear();
  render();
  while (s.table && s.table.state === PLAYING && s.table.current !== HUMAN) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (s !== session()) {
      // Reconnected or reset mid-turn. Let go of `busy` unless a newer run
      // holds it: returning with it set disabled every table and action
      // until a reload.
      if (ui.run === run) ui.busy = false;
      clearMarks();
      render();
      return;
    }
    s.opponentStep();
    drainEvents();
    render();
  }
  if (s.table) ui.recap = [turnSummary(s.table, from), markAutoStock()].filter(Boolean).join(" ");
  ui.busy = false;
  fadeMarks();
  client.afterAction();
  drainEvents();
}

/** What giving up a game costs right now. */
const lossText = () => (client.disconnected ? "It won't count: you're disconnected." : "It counts as a loss.");

/** The question to ask before an action that ends the game, if it needs one. */
function warning(name) {
  const dl = deathLinkOn();
  if (name === "autogame") {
    return "Let the computer play the rest of this game? You can't undo it."
      + `${dl ? " If it loses, that sends a DeathLink to everyone linked." : ""}`;
  }
  if (name === "forfeit") {
    return `Forfeit this game? ${lossText()}`
      + `${dl ? " It also sends a DeathLink to everyone linked." : ""}`;
  }
  return "";
}

function act(name) {
  const s = session();
  // Ask first: a Cancel leaves your selection as it was, on screen and off.
  const ask = warning(name);
  if (ask && !window.confirm(ask)) return;
  clearFlash();
  ui.hint = null;
  ui.selected = null;
  ui.pileKey = "";
  switch (name) {
    case "hint":
      attempt(() => { ui.hint = s.hint(); });
      break;
    case "undo":
      clearMarks();
      if (attempt(() => s.undo())) log("You take back your last play.", "you");
      break;
    case "auto": {
      const from = s.table ? s.table.events.length : 0;
      if (attempt(() => s.autoTurn())) {
        ui.fresh = s.table.seats[HUMAN].hand.length; // the refill comes after these
        runOpponents(from);
      }
      break;
    }
    case "autogame":
      ui.recap = ""; // it told of a turn long gone by the end
      attempt(() => s.autoGame());
      clearMarks(); // a whole game at once: every pile changed
      break;
    case "mulligan":
      if (attempt(() => s.mulligan())) {
        ui.fresh = 0;
        client.save();
        say("You redraw your hand.");
      }
      break;
    case "wild":
      if (attempt(() => s.spareWild())) {
        ui.fresh = s.table.seats[HUMAN].hand.length - 1;
        client.save();
        say("You add a wild to your hand.");
      }
      break;
    case "autostock":
      client.setAutoStock(!s.autoStock);
      drainEvents();
      break;
    case "forfeit":
      attempt(() => s.forfeit());
      break;
    default:
      return;
  }
  client.afterAction();
}

function startTable(n) {
  const s = session();
  const leaving = gameInProgress();
  if (leaving && !window.confirm(`Leave the current game? ${lossText()}`
    + `${deathLinkOn() ? " It also sends a DeathLink to everyone linked." : ""}`)) return;
  clearFlash();
  ui.selected = null;
  ui.hint = null;
  if (leaving) {
    s.forfeit();
    client.afterAction();
  }
  if (attempt(() => s.start(n))) {
    ui.recap = "";
    ui.fresh = null;
    client.goalNews = false;
    clearMarks();
    log(`-- Table ${n}: ${describeTable(n)}`, "sys");
    for (const note of s.trapNotes) {
      log(`Trap: ${note}`, "sys");
      flash(`Trap: ${note}.`, 8000, false);
    }
    client.save();
    s.afterHumanAction();
    drainEvents();
    ui.recap = markAutoStock();
    client.afterAction();
    showBoard();
    return;
  }
  client.afterAction();
}

/** The tables are under the board: a game started there opens off the screen. */
function showBoard() {
  const top = $("opponents").getBoundingClientRect?.().top ?? 0;
  if (top < 0 || top > window.innerHeight / 2) $("opponents").scrollIntoView?.({ block: "start" });
}

const sameSource = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];
/** The key of a source's own card, as render() names it. */
const focusOf = ([kind, i]) => (kind === "stock" ? "stock" : `${kind}-${i}`);
const fitsAny = (t, card) => card !== null && card !== undefined && [0, 1, 2, 3].some((b) => t.fits(card, b));

function select(source) {
  const s = session();
  if (ui.busy || !s.myTurn) return;
  if (s.table.sourceCard(source) === null) return;
  ui.hint = null;
  clearFlash();
  ui.selected = sameSource(ui.selected, source) ? null : source;
  render();
  if (ui.selected && source[0] === "hand") {
    animate(focusables.get(focusOf(source)), [{ transform: "none" }, { transform: "translateY(-6px)" }], 80);
  }
}

function play(source, build) {
  const s = session();
  clearFlash();
  const refills = s.table.refills;
  const from = placeOf(focusOf(source));
  if (attempt(() => s.play(source, build))) {
    markAutoStock();
    // A hand played empty is refilled: every card in it is new.
    ui.fresh = s.table && s.table.refills !== refills && s.myTurn ? 0 : null;
    const covered = s.autoPlayed > 0; // Auto-stock may have put its card on yours
    client.afterAction();
    if (!covered) travel(from, `build-${build}`);
    return true;
  }
  return false;
}

function clickBuild(b) {
  if (ui.busy) return;
  if (!ui.selected) {
    if (session().myTurn) flash("Select a card first, then the build pile to play it on.");
    render();
    return;
  }
  const source = ui.selected;
  ui.selected = null;
  if (!play(source, b)) {
    ui.selected = source; // the wrong pile: keep the card, to try another
    render();
    shake(`build-${b}`);
  }
}

function clickDiscard(p) {
  if (ui.busy) return;
  const s = session();
  if (ui.selected && ui.selected[0] === "hand") {
    const source = ui.selected;
    ui.selected = null;
    const from = placeOf(focusOf(source));
    clearFlash();
    if (attempt(() => s.discard(source[1], p))) {
      ui.fresh = s.table ? s.table.seats[HUMAN].hand.length : null;
      runOpponents();
      travel(from, `discard-${p}`);
    } else {
      ui.selected = source;
      render();
      shake(`discard-${p}`);
    }
    return;
  }
  const { table } = s;
  if (s.myTurn && table.seats[HUMAN].discardTop(p) === null) {
    flash(ui.selected ? "Only hand cards can be discarded."
      : "Select a hand card first, then the discard pile to put it on.");
    render();
    shake(`discard-${p}`);
    return;
  }
  select(["discard", p]);
}

// -- rendering ---------------------------------------------------------------
/** Controls rebuilt by render(), by a key naming the same logical control. */
let focusables = new Map();

function cardEl(card, {
  cls = "", empty = "", mini = false, onClick = null, count = null, label = "", focus = "",
  selected = null, marked = "", finished = null,
} = {}) {
  const node = el(onClick ? "button" : "div", `card ${mini ? "mini " : ""}${cls}`);
  if (onClick) {
    node.type = "button";
    node.addEventListener("click", onClick);
  }
  if (card === null || card === undefined) {
    node.classList.add("empty");
    node.textContent = empty;
  } else {
    const img = el("img");
    img.src = `assets/cards/${cardFile(card)}`;
    img.alt = label ? "" : cardName(card);
    img.draggable = false;
    node.append(img);
  }
  if (label) {
    if (!onClick) node.setAttribute("role", "img");
    node.setAttribute("aria-label", label);
  } else if (card === null || card === undefined) {
    node.setAttribute("aria-label", empty || "empty");
  }
  if (selected !== null) node.setAttribute("aria-pressed", String(selected));
  if (count !== null) node.append(el("span", "count", String(count)));
  if (finished) {
    const last = el("img", "finished");
    last.src = `assets/cards/${cardFile(finished.card)}`;
    last.alt = "";
    since(last, finished.at);
    node.append(last);
  }
  if (marked && isMarked(marked)) {
    const at = ui.marks.get(marked);
    node.className += at === Infinity ? " changed" : " changed fading";
    if (at !== Infinity) since(node, at);
  }
  if (focus) {
    node.dataset.focus = focus;
    focusables.set(focus, node);
  }
  return node;
}

function targets(t) {
  if (!t || !ui.selected) return new Set();
  const card = t.sourceCard(ui.selected);
  if (card === null) return new Set();
  return new Set([0, 1, 2, 3].filter((b) => t.fits(card, b)));
}

/**
 * A redraw between press and release takes the button away, and the tap with
 * it: wait for the release. Not for long: a release can go missing.
 */
const HOLD_MS = 1000;
function holdRender() {
  if (!ui.pressed || Date.now() - ui.pressed >= HOLD_MS) return false;
  ui.held ||= setTimeout(flushRender, HOLD_MS);
  return true;
}
function flushRender() {
  if (!ui.held) return;
  ui.pressed = 0;
  render();
}
document.addEventListener("pointerdown", (event) => {
  if (event.target.closest?.("button")) ui.pressed = Date.now();
}, true);
for (const type of ["pointerup", "pointercancel"]) {
  document.addEventListener(type, () => {
    ui.pressed = 0;
    if (ui.held) setTimeout(flushRender, 60); // after the click this may be
  }, true);
}

function render() {
  if (holdRender()) return;
  clearTimeout(ui.held);
  ui.held = 0;
  const s = session();
  const t = s.table;
  const focused = document.activeElement;
  // Nowhere (the body) after an earlier redraw took your control away: go back
  // to it once it returns, unless you have moved on yourself.
  const active = focused?.dataset?.focus ?? focused?.dataset?.act
    ?? (!focused || focused === document.body ? ui.lostFocus : "");
  focusables = new Map();
  if (t && ui.selected && (!s.myTurn || t.sourceCard(ui.selected) === null)) ui.selected = null;
  renderHeader(s);
  renderSummary(s);
  renderOpponents(t);
  renderBuilds(t);
  renderMine(t);
  renderHand(t);
  renderPrompt(s, t);
  renderActions(s, t);
  renderTables(s);
  renderStore(s);
  // Every redraw replaced the control you were on: put the keyboard back on it.
  ui.lostFocus = "";
  if (!active) return;
  let again = focusables.get(active);
  // The last hand card was discarded: the one before it is the nearest.
  if (!again && active.startsWith("hand-") && t) again = focusables.get(`hand-${t.seats[HUMAN].hand.length - 1}`);
  // Without scrolling: a message running out must not move the page.
  if (again && !again.disabled && !again.hidden) again.focus?.({ preventScroll: true });
  else ui.lostFocus = active;
}

function renderHeader() {
  const status = $("status");
  const playing = client.connected || client.offline;
  if (ui.connecting) {
    status.textContent = "connecting...";
    status.className = "";
  } else if (client.connectError && (!playing || ui.editing)) {
    // First while the form is open: under a green "free play" a failed
    // connect looked like nothing had happened.
    status.textContent = client.connectError
      + (client.disconnected ? " You're still disconnected: play doesn't count." : "");
    status.className = "err";
  } else if (client.connected) {
    status.textContent = `connected as ${client.slotName}`;
    status.className = "ok";
  } else if (client.offline) {
    status.textContent = "free play";
    status.className = "ok";
  } else if (client.disconnected) {
    status.textContent = "disconnected: play doesn't count";
    status.className = "err";
  } else {
    status.textContent = "not connected";
    status.className = "";
  }
  $("connect").hidden = playing && !ui.editing;
  $("edit-connection").hidden = !playing || ui.editing;
  $("cancel-edit").hidden = !ui.connecting && (!playing || !ui.editing);
  renderRecent();
  $("say").hidden = !client.connected;
  $("new-run").hidden = !client.offline;
  // Before you connect or press Just play there is no session of yours to show.
  // After a drop there still is: the game goes on, and a phone has no A key to
  // pass with.
  const inGame = playing || client.disconnected;
  // The big centered header is for arriving; it would push a game off the screen.
  $("header").className = inGame ? "" : "front";
  $("summary").hidden = !inGame;
  $("actions").hidden = !inGame;
  $("board").hidden = !inGame;
}

function renderSummary(s) {
  const box = $("summary");
  box.replaceChildren();
  const add = (label, value, title = "") => {
    const span = el("span", "chip");
    if (label) span.append(`${label} `);
    span.append(el("b", "", String(value)));
    if (title) span.title = title;
    box.append(span);
  };
  const goal = el("span", s.goalMet ? "chip done" : "chip");
  goal.append(el("b", "", `${s.goalMet ? "✓ " : ""}${s.goalText}`));
  box.append(goal);
  add("Won", `${s.stats.gamesWon}/${s.stats.gamesPlayed}`,
    "Games won out of games played. A called game (nobody out) counts as neither.");
  add("Stockpile cards", s.stats.stockPlayed, "Stockpile cards played, across all tables (milestone checks)");
  add("Build piles", s.stats.piles, "Build piles you completed, across all tables (milestone checks)");
  add("Discard piles", s.discardPiles, "How many discard piles you have; each Extra Discard Pile opens one more");
  add("Hand size", s.handSize, "Your hand is refilled to this many cards");
  add("Bo Cards", s.bonusWilds, "Wilds dealt into your hand at the start of every game, on top of your hand size");
  add("Stockpile Shrinks", s.count(STOCK_SHRINK), "Each takes 2 cards off your stockpile");
  add("Power", s.power, "Power items you hold (only 2 Bo Cards count). Logic compares it with what each "
    + "table needs, and those tables also need a Stockpile Shrink or Hand Size Upgrade.");
  if (s.pending(MULLIGAN)) add("Mulligans", s.pending(MULLIGAN), "Redraw your opening hand, before your first move");
  if (s.pending(SPARE_WILD)) add("Spare Wilds", s.pending(SPARE_WILD), "Add a wild to your hand, any time on your turn");
  const traps = [STACKED_STOCK, LOCKED_DISCARD, RIVAL_WILD].filter((n) => s.pending(n));
  if (traps.length) {
    const chip = el("span", "chip trap", `Next game: ${traps.join(", ")}`);
    chip.title = "Traps from the room. Each hits only your next game.";
    box.append(chip);
  }
}

function renderOpponents(t) {
  const box = $("opponents");
  box.replaceChildren();
  if (!t) return;
  t.seats.slice(1).forEach((seat, k) => {
    const i = k + 1;
    const turn = t.state === PLAYING && t.current === i;
    const opp = el("div", `opp${turn ? " turn" : ""}`);
    const name = el("div", "name");
    name.append(el("b", "", seat.name));
    // Hands are dealt at the start of a seat's turn: "hand 0" before its
    // first one read like an empty hand.
    const hand = seat.hand.length || t.turns >= i ? `hand ${seat.hand.length}` : "not dealt yet";
    const level = TABLES[session().tableNumber].opponents[k];
    name.append(el("span", "", `${level} · stock ${seat.stock.length} · ${hand}${turn ? " · playing" : ""}`));
    opp.append(name);
    const cards = el("div", "cards");
    cards.append(cardEl(seat.stockTop, {
      empty: "out", count: seat.stock.length,
      label: seat.stockTop === null ? `${seat.name} stockpile: out`
        : `${seat.name} stockpile, ${seat.stock.length} left, top ${spoken(seat.stockTop)}`,
    }));
    cards.append(el("span", "sep"));
    for (let p = 0; p < MAX_DISCARD_PILES; p += 1) {
      const top = seat.discardTop(p);
      cards.append(cardEl(top, {
        mini: true, count: seat.discards[p].length || null, marked: `opp-${i}-${p}`,
        label: top === null ? `${seat.name} discard pile ${p + 1}, empty`
          : `${seat.name} discard pile ${p + 1}, ${plural(seat.discards[p].length, "card")}, top ${spoken(top)}`,
      }));
    }
    opp.append(cards);
    box.append(opp);
  });
}

function renderBuilds(t) {
  const box = $("builds");
  box.replaceChildren();
  const glow = targets(t);
  for (let b = 0; b < BUILD_PILES; b += 1) {
    const pile = el("div", "pile");
    if (!t) {
      pile.append(el("span", "label", `#${b + 1}`), cardEl(null, { empty: "--", label: `Build pile ${b + 1}` }));
      box.append(pile);
      continue;
    }
    const top = t.builds[b].length ? t.builds[b][t.builds[b].length - 1] : null;
    const label = el("span", "label");
    label.append(`#${b + 1} · needs `, el("b", "", String(t.needed(b))));
    let cls = glow.has(b) ? "target" : "";
    if (ui.hint && ui.hint.build === b) cls += " hinted";
    const finished = ui.finished.get(b);
    const what = top === null ? "empty" : `top ${top === WILD ? `wild as ${t.builds[b].length}` : top}`;
    pile.append(label, cardEl(top, {
      cls, empty: "", onClick: () => clickBuild(b), count: t.builds[b].length || null,
      label: `Build pile ${b + 1}, ${what}, needs ${t.needed(b)}${glow.has(b) ? ", the selected card fits" : ""}`,
      focus: `build-${b}`, marked: `build-${b}`,
      finished: finished && Date.now() - finished.at < FINISH_MS ? finished : null,
    }));
    box.append(pile);
  }
  const info = $("pile-info");
  info.textContent = t ? `deck ${t.drawPile.length} · set aside ${t.setAside.length} · turn ${session().turnNumber}` : "";
  info.title = "Set aside: completed build piles, shuffled back into the deck when it runs out. "
    + "Turn: which of your turns this is.";
}

function renderMine(t) {
  const box = $("mine");
  box.replaceChildren();
  if (!t) {
    box.append(el("p", "", "No game in progress -- pick a table below."));
    return;
  }
  const s = session();
  const me = t.seats[HUMAN];
  const myTurn = s.myTurn && !ui.busy;
  const hint = ui.hint?.source;
  const stock = el("div", "pile stock");
  stock.append(el("span", "label", "Stockpile"));
  const stockFits = myTurn && fitsAny(t, me.stockTop);
  let stockCls = sameSource(ui.selected, ["stock", 0]) ? "selected" : stockFits ? "playable" : "";
  if (sameSource(hint, ["stock", 0])) stockCls += " hinted";
  stock.append(cardEl(me.stockTop, {
    cls: stockCls, empty: "empty", onClick: () => select(["stock", 0]), marked: "stock",
    count: me.stock.length || null,
    label: me.stockTop === null ? "Your stockpile, empty"
      : `Your stockpile, ${me.stock.length} left, top ${spoken(me.stockTop)}${stockFits ? ", fits a build pile" : ""}`,
    focus: "stock", selected: sameSource(ui.selected, ["stock", 0]) ?? false,
  }));
  box.append(stock, el("span", "gap"));

  const handSelected = ui.selected && ui.selected[0] === "hand";
  for (let p = 0; p < MAX_DISCARD_PILES; p += 1) {
    const locked = p >= me.discardSlots;
    // A trap's doing, or a pile you haven't been sent yet.
    const shut = p === s.lockedPile ? "locked" : "not open";
    const stack = me.discards[p];
    const top = stack.length ? stack[stack.length - 1] : null;
    const pile = el("div", "pile");
    pile.append(el("span", "label", locked ? shut : `Discard ${p + 1}`));
    let cls = "";
    if (locked) cls = p === s.lockedPile ? "locked" : ""; // red is for the trap
    else if (sameSource(ui.selected, ["discard", p])) cls = "selected";
    else if (handSelected) cls = "discard-ok";
    else if (myTurn && fitsAny(t, top)) cls = "playable";
    if (sameSource(hint, ["discard", p]) || (ui.hint?.discard && ui.hint.discard[1] === p)) cls += " hinted";
    let label = `Your discard pile ${p + 1}`;
    if (locked) {
      label += p === s.lockedPile ? ", locked this game by a trap"
        : ", not open yet: each Extra Discard Pile opens one for your next game";
    }
    else if (top === null) label += ", empty";
    else label += `, ${plural(stack.length, "card")}, top ${spoken(top)}${fitsAny(t, top) ? ", fits a build pile" : ""}`;
    if (handSelected && !locked) label += ". Discard the selected card here to end your turn";
    pile.append(cardEl(top, {
      cls, empty: locked ? shut : "empty", count: stack.length > 1 ? stack.length : null,
      onClick: locked ? null : () => clickDiscard(p), label, focus: `discard-${p}`,
      selected: locked ? null : sameSource(ui.selected, ["discard", p]) ?? false,
    }));
    // What is buried under the top, so you can plan a dig.
    const buried = stack.slice(-5, -1).reverse().map(cardName).join(" ");
    const under = el("span", "under", buried);
    if (buried) under.title = `Under the top: ${buried}`;
    pile.append(under);
    box.append(pile);
  }
}

function renderHand(t) {
  const box = $("hand");
  box.replaceChildren();
  box.className = ui.busy ? "row hand waiting" : "row hand";
  if (!t) return;
  const me = t.seats[HUMAN];
  const myTurn = session().myTurn && !ui.busy;
  const hint = ui.hint?.source;
  me.hand.forEach((card, i) => {
    let cls = "";
    const fits = fitsAny(t, card);
    if (sameSource(ui.selected, ["hand", i])) cls = "selected";
    else if (myTurn && fits) cls = "playable";
    if (sameSource(hint, ["hand", i]) || (ui.hint?.discard && ui.hint.discard[0] === i)) cls += " hinted";
    const isNew = myTurn && ui.fresh !== null && i >= ui.fresh;
    if (isNew) cls += " new";
    box.append(cardEl(card, {
      cls, onClick: () => select(["hand", i]), focus: `hand-${i}`,
      selected: sameSource(ui.selected, ["hand", i]) ?? false,
      label: `Hand card ${i + 1}: ${spoken(card)}${fits ? ", fits a build pile" : ""}${isNew ? ", just drawn" : ""}`,
    }));
  });
}

function pileList(builds) {
  const names = builds.map((b) => String(b + 1));
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : names[0];
}

/**
 * The news to show, a string or a refusal each. A pile of items at once is
 * told in one line, or it pushes the buttons away.
 */
function newsParts() {
  const parts = ui.flash && ui.flash.until > Date.now() ? ui.flash.parts : [];
  const out = [];
  const group = (start, tell) => {
    const same = parts.filter((p) => p.text.startsWith(start));
    if (same.length > 3) out.push({ text: tell(same.map((p) => p.text.slice(start.length))) });
    else out.push(...same);
  };
  group("Received: ", (texts) => {
    const names = texts.map((text) => text.split(".")[0]);
    const total = names.reduce((n, name) => n + Number(/ x(\d+)$/.exec(name)?.[1] ?? 1), 0);
    const opened = texts.map((text) => text.slice(text.indexOf(".") + 1).trim()).filter(Boolean);
    return [`Received ${total} items: ${names.slice(0, 2).join(", ")} and ${names.length - 2} more kinds.`, ...opened.slice(-1)].join(" ");
  });
  group("Table ", (texts) => `${texts.length} tables unlocked: ${texts.map((text) => text.split(" ")[0]).join(", ")}.`);
  return [...parts.filter((p) => !/^(Received: |Table )/.test(p.text)), ...out];
}

function renderPrompt(s, t) {
  const box = $("prompt");
  box.replaceChildren();
  const span = (cls, text) => box.append(el("span", cls, text));
  const parts = newsParts();
  const news = parts.map((p) => p.text).join(" ");
  const tell = () => parts.forEach((p, i) => span(p.refusal ? "refusal" : "flash", `${i ? " " : ""}${p.text}`));
  // The opponents' moves are told here on a phone: room for them from the start.
  box.className = t && t.state === PLAYING ? `against-${t.seats.length - 1}` : "";
  // Your next tap clears the news of the drop, and on a phone the header that
  // also says it is off the screen: this stays until you reconnect.
  if (client.disconnected && !news.includes(DROPPED)) span("lose", "Disconnected: play doesn't count. ");
  if (t && t.state !== PLAYING) {
    // The result stays up: news goes after it, not over it.
    const r = s.lastResult;
    if (r) {
      if (ui.resultOf !== r) [ui.resultOf, ui.resultAt] = [r, Date.now()];
      const kind = r.won ? "win" : r.lost ? "lose" : "called";
      if (client.goalNews) {
        const goal = el("span", "result win goal", "Goal complete! ");
        since(goal, ui.resultAt);
        box.append(goal);
      }
      const result = el("span", `result ${kind}`, `${resultText(r)} `);
      since(result, ui.resultAt);
      box.append(result);
    }
    tell();
    box.append(`${news ? " " : ""}Pick a table to play again.`);
  } else if (news) {
    tell();
  } else if (ui.pileKey) {
    box.append(`Press 1-4 for a ${ui.pileKey} pile.`);
  } else if (!t) {
    box.append(client.connected || client.offline || client.disconnected
      ? "Pick a table to sit down."
      : "Connect to your Archipelago room, or press Just play.");
  } else if (ui.busy || !s.myTurn) {
    // The last opponent's step hands the turn back before `busy` is let go.
    box.append(t.current === HUMAN ? "Opponents are playing..." : `${t.seat.name} is playing...`);
  } else if (ui.hint && !ui.selected) {
    span("hint", "Hint: ");
    box.append(ui.hint.text);
  } else if (ui.selected) {
    const card = t.sourceCard(ui.selected);
    const fits = [...targets(t)];
    const fromHand = ui.selected[0] === "hand";
    if (fits.length) {
      box.append(`${cardName(card)} fits build pile ${pileList(fits)}. Tap ${fits.length > 1 ? "one" : "it"} to play`
        + `${fromHand ? ", or tap one of your discard piles to end your turn" : ""}.`);
    } else {
      box.append(`${cardName(card)} doesn't fit any build pile. `
        + `${fromHand ? "Tap one of your discard piles to discard it and end your turn." : "Pick another card."}`);
    }
  } else if (!t.seat.hand.length) {
    box.append("Your turn. Your hand is empty and the deck is dry: play what you can, then "
      + `${s.pending(SPARE_WILD) ? "use a Spare Wild, or " : ""}press Auto turn to pass.`);
  } else {
    // Two lines on a phone either way, or the buttons would move.
    const first = s.turnNumber === 1;
    span(ui.recap && !first ? "usual" : "", first
      ? "Your turn. Play cards, then discard one to end it. First to empty their stockpile wins."
      : "Your turn. Play onto the build piles; end your turn by discarding a hand card.");
    // On a phone the line under the buttons is off the screen: style.css shows one or the other.
    if (ui.recap && !first) span("story", `Your turn. ${ui.recap}`);
  }
  $("recap").textContent = t && ui.recap ? ui.recap : "";
}

function renderActions(s, t) {
  const playing = s.myTurn && !ui.busy;
  const set = (name, enabled) => {
    const button = document.querySelector(`[data-act="${name}"]`);
    button.disabled = !enabled;
    focusables.set(name, button);
  };
  set("hint", playing);
  set("undo", playing && s.canUndo);
  set("auto", playing);
  set("autogame", playing);
  set("mulligan", playing && s.mulliganOpen && s.pending(MULLIGAN) > 0);
  set("wild", playing && s.pending(SPARE_WILD) > 0);
  set("forfeit", Boolean(t) && t.state === PLAYING && !ui.busy);
  const undo = document.querySelector('[data-act="undo"]');
  undo.title = playing && !s.canUndo && s.table && s.table.refills > 1
    ? "Undo (U): can't go back past a stockpile play, newly drawn cards or a discard"
    : "Undo (U or Ctrl+Z)";
  const auto = document.querySelector('[data-act="autostock"]');
  auto.setAttribute("aria-pressed", String(s.autoStock));
  focusables.set("autostock", auto);
  auto.textContent = `Auto-stock: ${s.autoStock ? "on" : "off"}`;
  // Free play never deals these items, so their buttons would only ever be grey.
  for (const [act, item, name] of [["mulligan", MULLIGAN, "Mulligan"], ["wild", SPARE_WILD, "Spare Wild"]]) {
    const b = document.querySelector(`[data-act="${act}"]`);
    b.textContent = `${name} (${s.pending(item)})`;
    b.hidden = client.offline;
  }
}

function renderTables(s) {
  const box = $("tables");
  box.replaceChildren();
  const st = s.stats;
  const have = [st.tablesPiled, st.tablesWon, st.tablesDominant];
  const words = { "Pile Completed": "pile completed", Won: "won", Dominant: "dominant" };
  for (let n = 1; n <= 10; n += 1) {
    const b = el("button");
    b.type = "button";
    const marks = TIERS.map((tier, i) => (s.tiers.includes(tier) ? (have[i].has(n) ? tier[0] : "·") : ""))
      .join("");
    const spec = TABLES[n];
    b.append(el("b", "", String(n)), el("small", "who", `${spec.opponents.length} ${spec.opponents[0]}`),
      el("small", "who", `${spec.stock} cards`), el("small", "marks", marks || " "));
    const open = s.unlockedTables.has(n);
    const done = TIERS.filter((tier, i) => s.tiers.includes(tier) && have[i].has(n)).map((tier) => words[tier]);
    b.title = describeTable(n);
    b.setAttribute("aria-label", `Table ${n}, ${describeTable(n)}. ${open ? "" : "Locked. "}`
      + `${done.length ? `Done: ${done.join(", ")}.` : ""}`);
    b.className = st.tablesWon.has(n) ? "won" : open ? "open" : "";
    if (s.tableNumber === n && s.table && s.table.state === PLAYING) b.classList.add("current");
    b.disabled = !open || ui.busy || ui.connecting; // a room that answers would end a new game
    b.dataset.focus = `table-${n}`;
    focusables.set(`table-${n}`, b);
    b.addEventListener("click", () => startTable(n));
    box.append(b);
  }
  const legend = { "Pile Completed": "P pile", Won: "W won", Dominant: "D dominant" };
  $("tables-legend").textContent = `${s.tiers.map((tier) => legend[tier]).join(" · ")}, · = not yet`;
}

function renderStore(s) {
  const box = $("store");
  box.replaceChildren();
  $("store-title").hidden = !s.storeSlots;
  if (!s.storeSlots) return;
  box.append(el("span", "", `AP Points: ${s.pointsLeft}${client.disconnected ? " · reconnect to buy" : ""}`));
  for (let slot = 1; slot <= s.storeSlots; slot += 1) {
    const bought = s.stats.bought.has(slot);
    // When it opens is on the button: a phone has no hover to show a title.
    const opens = s.points < storeGate(slot) ? ` · opens at ${storeGate(slot)} received` : "";
    const b = el("button", "small", bought ? `Slot ${slot}: bought`
      : `Slot ${slot} · ${plural(STORE_PRICES[slot - 1], "point")}${opens}`);
    b.type = "button";
    const refusal = bought ? "Bought" : client.disconnected ? "Reconnect to buy" : s.canBuy(slot);
    b.disabled = Boolean(refusal);
    if (refusal) b.title = refusal;
    b.dataset.focus = `slot-${slot}`;
    focusables.set(`slot-${slot}`, b);
    b.addEventListener("click", () => {
      try {
        clearFlash();
        log(`Bought store slot ${slot}.`, "sys");
        client.buy(slot); // says which check it sent
      } catch (err) {
        log(err.message, "sys");
        flash(err.message);
      }
      client.save();
    });
    box.append(b);
  }
}

// -- wiring ------------------------------------------------------------------
function remember(key, value) {
  try { localStorage.setItem(key, value); } catch { /* fine */ }
}
function recall(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

// The last three rooms you joined, newest first, as AP_10 keeps them: server
// and slot only. A password is never stored.
const RECENT_KEY = "apbo_recent_rooms";
const RECENT_MAX = 3;

function recentRooms() {
  let list;
  try { list = JSON.parse(recall(RECENT_KEY)); } catch { /* not ours: start over */ }
  return (Array.isArray(list) ? list : [])
    .filter((r) => r && typeof r.server === "string" && typeof r.slot === "string").slice(0, RECENT_MAX);
}

const sameRoom = (a, b) => Boolean(a && b) && a.server === b.server && a.slot === b.slot;
const roomsBut = (room) => recentRooms().filter((r) => !sameRoom(r, room));

function rememberRoom(room) {
  remember(RECENT_KEY, JSON.stringify([room, ...roomsBut(room)].slice(0, RECENT_MAX)));
}

/** One button per recent room: a click fills the form in and connects. */
function renderRecent() {
  const box = $("recent");
  box.replaceChildren();
  // Not the room you are in: that button could only drop your game.
  (client.connected ? roomsBut(ui.room) : recentRooms()).forEach(({ server, slot }, i) => {
    const b = el("button", "small", `${slot} @ ${server}`);
    b.type = "button";
    b.title = `Connect to ${server} as ${slot}`;
    b.disabled = Boolean(ui.connecting);
    b.dataset.focus = `recent-${i}`;
    focusables.set(`recent-${i}`, b);
    b.addEventListener("click", () => {
      // A password typed for another room is not this one's.
      if ($("url").value.trim() !== server || $("slot").value.trim() !== slot) $("password").value = "";
      $("url").value = server;
      $("slot").value = slot;
      connect();
    });
    const forget = el("button", "small forget", "✕");
    forget.type = "button";
    forget.title = "Take this room off the list";
    forget.setAttribute("aria-label", `Take ${slot} @ ${server} off the list`);
    forget.disabled = Boolean(ui.connecting);
    forget.dataset.focus = `forget-${i}`;
    focusables.set(`forget-${i}`, forget);
    forget.addEventListener("click", () => {
      remember(RECENT_KEY, JSON.stringify(roomsBut({ server, slot })));
      render();
    });
    const room = el("span", "room");
    room.append(b, forget);
    box.append(room);
  });
}

/** Connecting or Just play replaces the session: say so before a game is lost. */
function leaveGameOk() {
  return !gameInProgress() || window.confirm("Leave this game? It won't count.");
}

function connectError(url, err) {
  const local = /^ws:\/\//.test(url) || /^wss?:\/\/(localhost|127\.|\[::1\]|192\.168\.|10\.)/.test(url);
  if (location.protocol === "https:" && local) {
    return "This page can only reach secure (wss://) rooms. Use the desktop client for a room on your own PC.";
  }
  const slot = $("slot").value.trim();
  const reasons = {
    InvalidSlot: `No slot called "${slot}" in this room.`,
    InvalidGame: `"${slot}" is not an AP Bo slot.`,
    InvalidPassword: $("password").value ? "Wrong password for this room." : "This room needs a password.",
    IncompatibleVersion: "This room runs an Archipelago version this page can't join.",
  };
  const known = (err.errors ?? []).map((e) => reasons[e]).filter(Boolean);
  if (known.length) return known.join(" ");
  if (err.errors?.length) return `The room refused the connection: ${err.errors.join(", ")}.`;
  return `Could not connect: ${err.message ?? err}`;
}

async function connect() {
  const server = $("url").value.trim();
  let url = server;
  const slot = $("slot").value.trim();
  if (!url || !slot) {
    client.connectError = "Enter the server address and your slot name.";
    log(client.connectError, "sys");
    clearFlash();
    flash(client.connectError);
    render();
    return;
  }
  if (!leaveGameOk()) return;
  // The published page is HTTPS, which can only open wss:// sockets.
  if (!/^wss?:\/\//.test(url)) url = `${location.protocol === "https:" ? "wss" : "ws"}://${url}`;
  $("connect-button").disabled = true;
  clearFlash();
  client.connectError = "";
  ui.connecting = true;
  const run = ++ui.connectRun;
  render();
  let needsPassword = false;
  try {
    if (!await client.connect(url, slot, $("password").value)) return; // Cancel or Just play instead
    ui.room = { server, slot };
    rememberRoom(ui.room);
    ui.editing = false;
    clearFlash(); // an old error, or the last room's "Disconnected"
    ui.lostFocus = "";
    $("edit-connection").hidden = false;
    $("edit-connection").focus?.();
    ui.selected = null;
    ui.hint = null;
    ui.recap = "";
  } catch (err) {
    client.connectError = connectError(url, err);
    needsPassword = err.errors?.includes("InvalidPassword");
    log(client.connectError, "sys");
    clearFlash();
    flash(client.connectError, 8000);
  } finally {
    if (run === ui.connectRun) { // or a later Connect is still waiting
      stopConnecting();
      render();
      if (needsPassword) $("password").focus?.();
    }
  }
}

/** Connect can be pressed again, and whatever it was waiting for is ignored. */
function stopConnecting() {
  ui.connectRun += 1;
  ui.connecting = false;
  $("connect-button").disabled = false;
}
$("connect").addEventListener("submit", (event) => {
  event.preventDefault();
  connect();
});

$("free-play").addEventListener("click", () => {
  if (!leaveGameOk()) return;
  ui.editing = false;
  ui.recap = "";
  stopConnecting();
  clearFlash();
  ui.lostFocus = "table-1"; // the form is about to go, and this button with it
  $("free-play").blur?.();
  client.startFreePlay();
});
$("new-run").addEventListener("click", () => {
  const ending = gameInProgress() ? " It also ends the game on the table." : "";
  if (!window.confirm(`Reset your free-play stats?${ending}`)) return;
  ui.recap = "";
  clearFlash();
  client.startFreePlay({ fresh: true });
});
$("edit-connection").addEventListener("click", () => {
  ui.editing = true;
  render();
  $("url").focus?.();
});
$("cancel-edit").addEventListener("click", () => {
  const waiting = ui.connecting;
  client.cancelConnect();
  stopConnecting();
  ui.editing = false;
  client.connectError = "";
  clearFlash();
  render();
  // On the front page, and after a drop, the form stays: back to its button.
  $(waiting && $("edit-connection").hidden ? "connect-button" : "edit-connection").focus?.();
});
$("open-help").addEventListener("click", () => {
  $("help").open = true;
  $("help").scrollIntoView?.({ block: "start" });
  $("help").querySelector("summary")?.focus?.({ preventScroll: true });
});
$("say").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("say-text").value.trim();
  if (!text) return;
  client.client.messages.say(text).catch((err) => log(err.message, "sys"));
  $("say-text").value = "";
});
$("speed").value = recall("apbo_speed") ?? "350";
$("speed").addEventListener("change", () => remember("apbo_speed", $("speed").value));

/** The color schemes live in style.css; anything it doesn't know is Garden felt. */
const COLORS = ["garden", "linen", "sky", "lavender"];
function setColors(name) {
  const theme = COLORS.includes(name) ? name : COLORS[0];
  document.documentElement.dataset.theme = theme;
  $("colors").value = theme;
  // The browser's own bar on a phone matches the page header.
  const panel = getComputedStyle(document.documentElement).getPropertyValue("--panel").trim();
  $("theme-color").setAttribute("content", panel);
}
setColors(recall("apbo_colors"));
$("colors").addEventListener("change", () => {
  setColors($("colors").value);
  remember("apbo_colors", $("colors").value);
});
$("actions").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-act]");
  if (button && !button.disabled) act(button.dataset.act);
});

// B or D waits for a number: a click instead means it no longer does.
document.addEventListener("click", () => {
  if (!ui.pileKey) return;
  ui.pileKey = "";
  renderPrompt(session(), session().table);
}, true);

document.addEventListener("keydown", (event) => {
  if (event.target.closest("input, select, textarea")) return;
  const key = event.key.toLowerCase();
  const modified = event.ctrlKey || event.metaKey || event.altKey;
  // Ctrl/Cmd+Z is undo. Any other chord is the browser's: Ctrl+A is select
  // all, not "play my turn", and Ctrl+1..9 switches tabs.
  if (modified && key !== "z") return;
  // Shift+1-4 is a discard pile; read the key's place, since Shift+1 types "!".
  const digit = /^Digit([0-9])$/.exec(event.code ?? "");
  const { pileKey } = ui;
  ui.pileKey = "";
  // Where digits need Shift (French AZERTY), Shift+1 types a plain "1": that
  // is a hand card. D then 1-4 discards on every layout.
  if (event.shiftKey && digit && digit[1] >= "1" && digit[1] <= "4" && !/^[0-9]$/.test(key)) {
    clickDiscard(Number(digit[1]) - 1);
  } else if (pileKey && /^[1-4]$/.test(key)) {
    (pileKey === "build" ? clickBuild : clickDiscard)(Number(key) - 1);
  } else if (key === "escape") {
    ui.selected = null;
    clearFlash();
    render();
  } else if (/^[1-9]$/.test(key)) {
    select(["hand", Number(key) - 1]);
  } else if (key === "0" || key === "-") {
    select(["hand", key === "0" ? 9 : 10]); // hands reach 11 cards with Bo Cards and Spare Wilds
  } else if ((key === "b" || key === "d") && session().myTurn && !ui.busy) {
    ui.pileKey = key === "b" ? "build" : "discard";
    clearFlash();
    render();
  } else if (key === "s") {
    select(["stock", 0]);
  } else if (key === "h") {
    act("hint");
  } else if (key === "u" || (key === "z" && (event.ctrlKey || event.metaKey))) {
    act("undo");
  } else if (key === "a") {
    act("auto");
  } else {
    if (pileKey && key !== "shift") render(); // take the "Press 1-4" line down
    if (key === "shift") ui.pileKey = pileKey;
    return;
  }
  event.preventDefault();
});

// A reload drops the game in progress uncounted: say so first.
window.addEventListener?.("beforeunload", (event) => {
  if (!gameInProgress()) return;
  event.preventDefault();
  event.returnValue = "";
});

// Fill in the last room you joined (not a typo you tried), and accept
// ?server=...&slot=... links (e.g. from a room page). apbo_url and apbo_slot
// are what this page kept before it had the list.
const params = new URLSearchParams(location.search);
const last = recentRooms()[0] ?? { server: recall("apbo_url"), slot: recall("apbo_slot") };
$("url").value = params.get("server") ?? last.server ?? $("url").value;
$("slot").value = params.get("slot") ?? last.slot ?? "";
render();
