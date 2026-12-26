// The page. Reads the session, acts only through it and the client, and
// redraws the whole board after every change -- it is a few dozen elements.
//
// Input model (same as the desktop tab): tap a source to select it, and the
// build piles it fits light up; tap one to play. Tapping the selected card
// again sends it to the first pile it fits. A selected hand card plus a tap
// on one of your discard piles discards it and ends the turn.

import { WILD, cardFile, cardName } from "./cards.js?v=3542268b";
import {
  MULLIGAN, LOCKED_DISCARD, RIVAL_WILD, SPARE_WILD, STACKED_STOCK, STOCK_SHRINK, STORE_PRICES,
  TABLES, TIERS, describeTable,
} from "./data.js?v=3542268b";
import { BUILD_PILES, MAX_DISCARD_PILES, PLAYING } from "./engine.js?v=3542268b";
import { HUMAN, resultText } from "./session.js?v=3542268b";
import { BoClient } from "./client.js?v=3542268b";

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
  flash: null,          // {text, until}: a refusal or news, shown next to the hand
  flashTimer: 0,
  connectError: "",     // shown in the header until the next connect
  recap: "",            // what the opponents just did
  fresh: null,          // hand cards from this index on were just drawn
  buildKey: false,      // B was pressed: the next 1-4 picks a build pile
};

const client = new BoClient({
  onUpdate: () => render(),
  onLog: (text, notice) => {
    log(text, "sys");
    if (notice) flash(text, 8000);
  },
  onMessage: (text) => log(text, "room"),
});
const session = () => client.session;
const gameInProgress = () => Boolean(session().table) && session().table.state === PLAYING;
const deathLinkOn = () => client.connected && session().deathLink;

// -- log ---------------------------------------------------------------------
function log(text, cls = "") {
  const box = $("log");
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
  const line = el("div", cls, text);
  box.append(line);
  while (box.childElementCount > 400) box.firstElementChild.remove();
  if (stick) box.scrollTop = box.scrollHeight;
}

/**
 * Show a refusal or a piece of news in the prompt, next to the hand: on a
 * phone the log is below the fold, so a wrong tap there did nothing visible.
 */
function flash(text, ms = 4000) {
  const now = Date.now();
  const joined = ui.flash && ui.flash.until > now ? `${ui.flash.text} ${text}` : text;
  ui.flash = { text: joined, until: now + ms };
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

function drainEvents() {
  const s = session();
  const t = s.table;
  if (!t) return;
  if (s.gameId !== ui.eventGame) {
    ui.eventGame = s.gameId;
    ui.eventCursor = 0;
  }
  ui.eventCursor = Math.min(ui.eventCursor, t.events.length); // an undo shortens it
  for (const e of t.events.slice(ui.eventCursor)) {
    if (e.seat === HUMAN) {
      const [verb, ...rest] = e.text.split(" ");
      log(`You ${verb.endsWith("s") ? verb.slice(0, -1) : verb} ${rest.join(" ")}`.trim(), "you");
    } else {
      log(e.seat < 0 ? e.text : `${t.seats[e.seat].name} ${e.text}`);
    }
  }
  ui.eventCursor = t.events.length;
}

/** "CPU 1 played 3 cards (1 from the stockpile), then discarded 8." per opponent. */
function turnSummary(t, from) {
  const per = new Map();
  for (const e of t.events.slice(from)) {
    if (e.seat <= 0) continue;
    const s = per.get(e.seat) ?? { plays: 0, stock: 0, end: "" };
    if (e.text.startsWith("plays the last")) s.end = "won";
    else if (e.text.startsWith("plays ")) {
      s.plays += 1;
      if (e.text.includes("from stockpile")) s.stock += 1;
    } else if (e.text.startsWith("discards ")) s.end = `discarded ${e.text.split(" ")[1]}`;
    else if (e.text.includes("passes")) s.end = "passed";
    per.set(e.seat, s);
  }
  return [...per].map(([seat, s]) => {
    const parts = [];
    if (s.plays) parts.push(`played ${plural(s.plays, "card")}${s.stock ? ` (${s.stock} from the stockpile)` : ""}`);
    if (s.end) parts.push(s.end);
    return `${t.seats[seat].name} ${parts.join(s.end === "won" ? " and " : ", then ") || "did nothing"}.`;
  }).join(" ");
}

// -- actions -----------------------------------------------------------------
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

/** Run each opponent's turn with a pause between, so you can follow it. */
async function runOpponents() {
  const s = session();
  const delay = Number($("speed").value);
  const run = ++ui.run;
  const from = s.table ? s.table.events.length : 0;
  ui.busy = true;
  ui.recap = "";
  render();
  while (s.table && s.table.state === PLAYING && s.table.current !== HUMAN) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (s !== session()) {
      // Reconnected or reset mid-turn. Let go of `busy` unless a newer run
      // holds it: returning with it set disabled every table and action
      // until a reload.
      if (ui.run === run) ui.busy = false;
      render();
      return;
    }
    s.opponentStep();
    drainEvents();
    render();
  }
  if (s.table) ui.recap = turnSummary(s.table, from);
  ui.busy = false;
  client.afterAction();
  drainEvents();
}

/** The question to ask before an action that ends the game, if it needs one. */
function warning(name) {
  const dl = deathLinkOn();
  if (name === "autogame") {
    return "Let the computer play the rest of this game? You can't undo it."
      + `${dl ? " If it loses, that sends a DeathLink to everyone linked." : ""}`;
  }
  if (name === "forfeit") {
    return "Forfeit this game? It counts as a loss."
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
  ui.buildKey = false;
  switch (name) {
    case "hint":
      attempt(() => { ui.hint = s.hint(); });
      break;
    case "undo":
      if (attempt(() => s.undo())) log("You take back your last play.", "you");
      break;
    case "auto":
      if (attempt(() => s.autoTurn())) {
        ui.fresh = null;
        runOpponents();
      }
      break;
    case "autogame":
      attempt(() => s.autoGame());
      break;
    case "mulligan":
      if (attempt(() => s.mulligan())) {
        ui.fresh = 0;
        client.save();
      }
      break;
    case "wild":
      if (attempt(() => s.spareWild())) client.save();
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
  if (leaving && !window.confirm("Leave the current game? It counts as a loss."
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
    log(`-- Table ${n}: ${describeTable(n)}`, "sys");
    for (const note of s.trapNotes) {
      log(`Trap: ${note}`, "sys");
      flash(`Trap: ${note}.`, 8000);
    }
    client.save();
    s.afterHumanAction();
    drainEvents();
  }
  client.afterAction();
}

const sameSource = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];
const fitsAny = (t, card) => card !== null && card !== undefined && [0, 1, 2, 3].some((b) => t.fits(card, b));

function select(source) {
  const s = session();
  if (ui.busy || !s.myTurn) return;
  const t = s.table;
  const card = t.sourceCard(source);
  if (card === null) return;
  ui.hint = null;
  clearFlash();
  if (sameSource(ui.selected, source)) {
    ui.selected = null;
    const fits = [0, 1, 2, 3].filter((b) => t.fits(card, b));
    if (fits.length) play(source, fits[0]);
    else render();
    return;
  }
  ui.selected = source;
  render();
}

function play(source, build) {
  const s = session();
  clearFlash();
  const refills = s.table.refills;
  if (attempt(() => s.play(source, build))) {
    // A hand played empty is refilled: every card in it is new.
    ui.fresh = s.table && s.table.refills !== refills && s.myTurn ? 0 : null;
    client.afterAction();
  }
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
  play(source, b);
}

function clickDiscard(p) {
  if (ui.busy) return;
  const s = session();
  if (ui.selected && ui.selected[0] === "hand") {
    const [, i] = ui.selected;
    ui.selected = null;
    if (attempt(() => s.discard(i, p))) {
      ui.fresh = s.table ? s.table.seats[HUMAN].hand.length : null;
      runOpponents();
    }
    return;
  }
  select(["discard", p]);
}

// -- rendering ---------------------------------------------------------------
/** Controls rebuilt by render(), by a key naming the same logical control. */
let focusables = new Map();

function cardEl(card, {
  cls = "", empty = "", mini = false, onClick = null, count = null, label = "", focus = "",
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
  if (count !== null) node.append(el("span", "count", String(count)));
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

function render() {
  const s = session();
  const t = s.table;
  const focused = document.activeElement;
  const active = focused && typeof focused === "object" ? focused.dataset?.focus : undefined;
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
  const again = active && focusables.get(active);
  if (again && !again.disabled && typeof again.focus === "function") again.focus();
}

function renderHeader() {
  const status = $("status");
  if (client.connected) {
    status.textContent = `connected as ${$("slot").value}`;
    status.className = "ok";
  } else if (client.offline) {
    status.textContent = "free play";
    status.className = "ok";
  } else if (ui.connectError) {
    status.textContent = ui.connectError;
    status.className = "err";
  } else if (client.disconnected) {
    status.textContent = "disconnected: play doesn't count";
    status.className = "err";
  } else {
    status.textContent = "not connected";
    status.className = "";
  }
  const playing = client.connected || client.offline;
  $("connect").hidden = playing && !ui.editing;
  $("edit-connection").hidden = !playing || ui.editing;
  $("cancel-edit").hidden = !playing || !ui.editing;
  $("say").hidden = !client.connected;
  $("new-run").hidden = !client.offline;
  // Before you connect or press Just play there is no session of yours to show.
  // After a drop there still is: the game goes on, and a phone has no A key to
  // pass with.
  const inGame = playing || client.disconnected;
  $("summary").hidden = !inGame;
  $("actions").hidden = !inGame;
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
  const goal = el("span", "chip");
  goal.append(el("b", "", s.goalText));
  box.append(goal);
  add("Won", `${s.stats.gamesWon}/${s.stats.gamesPlayed}`,
    "Games won out of games played. A called game (nobody out) counts as neither.");
  add("Stockpile cards", s.stats.stockPlayed, "Stockpile cards played, across all tables (milestone checks)");
  add("Build piles", s.stats.piles, "Build piles you completed, across all tables (milestone checks)");
  add("Discard piles", s.discardPiles, "How many discard piles you have; each Extra Discard Pile opens one more");
  add("Hand size", s.handSize, "Your hand is refilled to this many cards");
  add("Bo Cards", s.bonusWilds, "Wilds dealt into your hand at the start of every game, on top of your hand size");
  add("Stockpile Shrinks", s.count(STOCK_SHRINK), "Each takes 2 cards off your stockpile");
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
        mini: true, count: seat.discards[p].length || null,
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
    label.append("needs ", el("b", "", String(t.needed(b))));
    let cls = glow.has(b) ? "target" : "";
    if (ui.hint && ui.hint.build === b) cls += " hinted";
    const what = top === null ? "empty" : `top ${top === WILD ? `wild as ${t.builds[b].length}` : top}`;
    pile.append(label, cardEl(top, {
      cls, empty: "", onClick: () => clickBuild(b), count: t.builds[b].length || null,
      label: `Build pile ${b + 1}, ${what}, needs ${t.needed(b)}${glow.has(b) ? ", the selected card fits" : ""}`,
      focus: `build-${b}`,
    }));
    box.append(pile);
  }
  const info = $("pile-info");
  info.textContent = t ? `deck ${t.drawPile.length} · set aside ${t.setAside.length} · turn ${t.turns + 1}` : "";
  info.title = "Set aside: completed build piles, shuffled back into the deck when it runs out";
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
  stock.append(el("span", "label", `Stockpile (${me.stock.length})`));
  const stockFits = myTurn && fitsAny(t, me.stockTop);
  let stockCls = sameSource(ui.selected, ["stock", 0]) ? "selected" : stockFits ? "playable" : "";
  if (sameSource(hint, ["stock", 0])) stockCls += " hinted";
  stock.append(cardEl(me.stockTop, {
    cls: stockCls, empty: "empty", onClick: () => select(["stock", 0]),
    label: me.stockTop === null ? "Your stockpile, empty"
      : `Your stockpile, ${me.stock.length} left, top ${spoken(me.stockTop)}${stockFits ? ", fits a build pile" : ""}`,
    focus: "stock",
  }));
  box.append(stock, el("span", "gap"));

  const handSelected = ui.selected && ui.selected[0] === "hand";
  for (let p = 0; p < MAX_DISCARD_PILES; p += 1) {
    const locked = p >= me.discardSlots;
    const stack = me.discards[p];
    const top = stack.length ? stack[stack.length - 1] : null;
    const pile = el("div", "pile");
    pile.append(el("span", "label", locked ? "locked" : `Discard ${p + 1}`));
    let cls = "";
    if (locked) cls = "locked";
    else if (sameSource(ui.selected, ["discard", p])) cls = "selected";
    else if (handSelected) cls = "discard-ok";
    else if (myTurn && fitsAny(t, top)) cls = "playable";
    if (sameSource(hint, ["discard", p]) || (ui.hint?.discard && ui.hint.discard[1] === p)) cls += " hinted";
    let label = `Your discard pile ${p + 1}`;
    if (locked) label += ", locked this game";
    else if (top === null) label += ", empty";
    else label += `, ${plural(stack.length, "card")}, top ${spoken(top)}${fitsAny(t, top) ? ", fits a build pile" : ""}`;
    if (handSelected && !locked) label += ". Discard the selected card here to end your turn";
    pile.append(cardEl(top, {
      cls, empty: locked ? "locked" : "empty", count: stack.length > 1 ? stack.length : null,
      onClick: locked ? null : () => clickDiscard(p), label, focus: `discard-${p}`,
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
      label: `Hand card ${i + 1}: ${spoken(card)}${fits ? ", fits a build pile" : ""}${isNew ? ", just drawn" : ""}`,
    }));
  });
}

function pileList(builds) {
  const names = builds.map((b) => String(b + 1));
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : names[0];
}

function renderPrompt(s, t) {
  const box = $("prompt");
  box.replaceChildren();
  const span = (cls, text) => box.append(el("span", cls, text));
  if (ui.flash && ui.flash.until > Date.now()) {
    span("flash", ui.flash.text);
  } else if (!t) {
    box.textContent = client.connected || client.offline
      ? "Pick a table to sit down."
      : "Connect to your Archipelago room, or press Just play.";
  } else if (t.state !== PLAYING) {
    const r = s.lastResult;
    if (r) span(r.won ? "win" : r.lost ? "lose" : "called", `${resultText(r)} `);
    box.append("Pick a table to play again.");
  } else if (ui.busy || !s.myTurn) {
    // The last opponent's step hands the turn back before `busy` is let go.
    box.textContent = t.current === HUMAN ? "Opponents are playing..." : `${t.seat.name} is playing...`;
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
    box.append("Your turn. Your hand is empty and the deck is dry: play what you can, then press Auto turn to pass.");
  } else {
    box.append("Your turn. Play onto the build piles; end your turn by discarding a hand card.");
  }
  $("recap").textContent = t && ui.recap ? ui.recap : "";
}

function renderActions(s, t) {
  const playing = s.myTurn && !ui.busy;
  const set = (name, enabled) => {
    document.querySelector(`[data-act="${name}"]`).disabled = !enabled;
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
    ? "Undo (U): can't go back past newly drawn cards, a stockpile play or a discard"
    : "Undo (U or Ctrl+Z)";
  const auto = document.querySelector('[data-act="autostock"]');
  auto.setAttribute("aria-pressed", String(s.autoStock));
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
    b.disabled = !open || ui.busy;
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
  if (!s.storeSlots) return;
  box.append(el("span", "", `AP Points: ${s.pointsLeft}`));
  for (let slot = 1; slot <= s.storeSlots; slot += 1) {
    const bought = s.stats.bought.has(slot);
    const b = el("button", "small", bought ? `Slot ${slot}: bought`
      : `Slot ${slot} · ${plural(STORE_PRICES[slot - 1], "point")}`);
    b.type = "button";
    const refusal = bought ? "Bought" : s.canBuy(slot);
    b.disabled = Boolean(refusal);
    if (refusal) b.title = refusal;
    b.dataset.focus = `slot-${slot}`;
    focusables.set(`slot-${slot}`, b);
    b.addEventListener("click", () => {
      try {
        client.buy(slot);
        log(`Bought store slot ${slot}.`, "sys");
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

/** Connecting or Just play replaces the session: say so before a game is lost. */
function leaveGameOk() {
  return !gameInProgress() || window.confirm("Leave this game? It won't count.");
}

function connectError(url, err) {
  const local = /^ws:\/\//.test(url) || /^wss?:\/\/(localhost|127\.|\[::1\]|192\.168\.|10\.)/.test(url);
  if (location.protocol === "https:" && local) {
    return "This page can only reach secure (wss://) rooms. Use the desktop client for a room on your own PC.";
  }
  return `Could not connect: ${err.message ?? err}`;
}

$("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  let url = $("url").value.trim();
  const slot = $("slot").value.trim();
  if (!url || !slot) {
    ui.connectError = "Enter the server address and your slot name.";
    log(ui.connectError, "sys");
    flash(ui.connectError);
    render();
    return;
  }
  if (!leaveGameOk()) return;
  // The published page is HTTPS, which can only open wss:// sockets.
  if (!/^wss?:\/\//.test(url)) url = `${location.protocol === "https:" ? "wss" : "ws"}://${url}`;
  remember("apbo_url", $("url").value.trim());
  remember("apbo_slot", slot);
  $("connect-button").disabled = true;
  $("status").textContent = "connecting...";
  try {
    await client.connect(url, slot, $("password").value);
    ui.editing = false;
    ui.connectError = "";
    ui.selected = null;
    ui.hint = null;
    ui.recap = "";
  } catch (err) {
    ui.connectError = connectError(url, err);
    log(ui.connectError, "sys");
    flash(ui.connectError, 8000);
  } finally {
    $("connect-button").disabled = false;
    render();
  }
});

$("free-play").addEventListener("click", () => {
  if (!leaveGameOk()) return;
  ui.editing = false;
  ui.connectError = "";
  ui.recap = "";
  client.startFreePlay();
});
$("new-run").addEventListener("click", () => {
  if (window.confirm("Reset your free-play stats?")) client.startFreePlay({ fresh: true });
});
$("edit-connection").addEventListener("click", () => {
  ui.editing = true;
  render();
});
$("cancel-edit").addEventListener("click", () => {
  ui.editing = false;
  render();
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
$("actions").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-act]");
  if (button && !button.disabled) act(button.dataset.act);
});

document.addEventListener("keydown", (event) => {
  if (event.target.closest("input, select, textarea")) return;
  const key = event.key.toLowerCase();
  const modified = event.ctrlKey || event.metaKey || event.altKey;
  // Ctrl/Cmd+Z is undo. Any other chord is the browser's: Ctrl+A is select
  // all, not "play my turn", and Ctrl+1..9 switches tabs.
  if (modified && key !== "z") return;
  // Shift+1-4 is a discard pile; read the key's place, since Shift+1 types "!".
  const digit = /^Digit([0-9])$/.exec(event.code ?? "");
  const buildKey = ui.buildKey;
  ui.buildKey = false;
  if (event.shiftKey && digit && digit[1] >= "1" && digit[1] <= "4") {
    clickDiscard(Number(digit[1]) - 1);
  } else if (buildKey && /^[1-4]$/.test(key)) {
    clickBuild(Number(key) - 1);
  } else if (key === "escape") {
    ui.selected = null;
    render();
  } else if (/^[1-9]$/.test(key)) {
    select(["hand", Number(key) - 1]);
  } else if (key === "0" || key === "-") {
    select(["hand", key === "0" ? 9 : 10]); // hands reach 11 cards with Bo Cards and Spare Wilds
  } else if (key === "b") {
    ui.buildKey = true;
  } else if (key === "s") {
    select(["stock", 0]);
  } else if (key === "h") {
    act("hint");
  } else if (key === "u" || (key === "z" && (event.ctrlKey || event.metaKey))) {
    act("undo");
  } else if (key === "a") {
    act("auto");
  } else {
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

// Prefill, and accept ?server=...&slot=... links (e.g. from a room page).
const params = new URLSearchParams(location.search);
$("url").value = params.get("server") ?? recall("apbo_url") ?? $("url").value;
$("slot").value = params.get("slot") ?? recall("apbo_slot") ?? "";
render();
