// The page itself, driven through a small fake DOM: enough of one for ui.js to
// render, take clicks and keys, and run its opponents' timers.

import { readFileSync } from "node:fs";

let checks = 0;
const failures = [];
function ok(cond, what) {
  checks += 1;
  if (!cond) failures.push(what);
}

class El {
  constructor(tag = "div", id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.dataset = {};
    this.attributes = {};
    this.style = {};
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    this.className = "";
    this.value = "";
    this.disabled = false;
    this.hidden = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this._text = "";
  }
  get textContent() {
    return this._text + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  set innerHTML(v) {
    this.textContent = String(v).replace(/<[^>]*>/g, "");
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n instanceof El) n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    this._text = ""; // as a real DOM: the old text node goes too
    this.children = [];
    this.append(...nodes);
  }
  get elements() {
    return this.children.filter((c) => c instanceof El);
  }
  get firstElementChild() {
    return this.elements[0] ?? null;
  }
  get childElementCount() {
    return this.elements.length;
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  dispatch(type, extra = {}, target = this) {
    const event = { target, preventDefault() {}, ...extra };
    for (const fn of this.listeners[type] ?? []) fn(event);
    if (this.parent) this.parent.dispatch(type, extra, target);
    else if (this !== documentNode) documentNode.dispatch(type, extra, target);
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  blur() {
    globalThis.document.activeElement = documentNode;
  }
  click() {
    this.dispatch("click");
  }
  matches(sel) {
    return sel.split(",").some((part) => {
      const m = part.trim().match(/^([a-z]*)(?:\[data-act(?:="([^"]+)")?\])?$/);
      if (!m) return false;
      const [, tag, act] = m;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      if (part.includes("[data-act") && !this.dataset.act) return false;
      return !act || this.dataset.act === act;
    });
  }
  closest(sel) {
    for (let n = this; n instanceof El; n = n.parent) if (n.matches(sel)) return n;
    return null;
  }
  querySelector(sel) {
    for (const c of this.elements) {
      if (c.matches(sel)) return c;
      const deeper = c.querySelector(sel);
      if (deeper) return deeper;
    }
    return null;
  }
}

const documentNode = new El("body");
const byId = new Map();
globalThis.document = {
  body: documentNode,
  documentElement: new El("html"),
  activeElement: documentNode,
  getElementById(id) {
    if (!byId.has(id)) {
      const node = new El("div", id);
      documentNode.append(node);
      byId.set(id, node);
    }
    return byId.get(id);
  },
  createElement: (tag) => new El(tag),
  querySelector: (sel) => documentNode.querySelector(sel),
  addEventListener: (type, fn) => documentNode.addEventListener(type, fn),
};
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = { confirm: () => true };
globalThis.location = { search: "", protocol: "http:" };

// The action buttons, as the page has them.
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
for (const [, act] of html.matchAll(/data-act="([^"]+)"/g)) {
  const b = new El("button");
  b.dataset.act = act;
  document.getElementById("actions").append(b);
}

// An earlier visit: two rooms joined, then a slot name mistyped.
store.set("apbo_recent_rooms", JSON.stringify([{ server: "last:1", slot: "Last" }, { server: "old:1", slot: "Old" }]));
store.set("apbo_slot", "Typo");
store.set("apbo_colors", "lavender");

// The color schemes, read from the real stylesheet.
const css = readFileSync(new URL("../style.css", import.meta.url), "utf8");
const themes = {};
for (const [, name, body] of css.matchAll(/^:root(?:\[data-theme="(\w+)"\])? \{\n([^}]*)\}/gm)) {
  themes[name ?? "garden"] = Object.fromEntries([...body.matchAll(/--([a-z-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
}
globalThis.getComputedStyle = (node) => ({
  getPropertyValue: (name) => ` ${themes[node.dataset.theme][name.slice(2)]}`,
});
const resized = [];
globalThis.ResizeObserver = class {
  constructor(fn) { this.fn = fn; }
  observe() { resized.push(this.fn); }
};
await import("../src/ui.js");
{
  const at = (id) => document.getElementById(id);
  ok(at("url").value === "last:1" && at("slot").value === "Last", `filled in on load: ${at("slot").value} @ ${at("url").value}`);
  ok(at("board").hidden && at("prompt").textContent.startsWith("Connect to your"), "an empty board is on the front page");
  ok(at("recent").elements.length === 2, "the recent rooms are not offered on load");
  ok(at("header").className === "front", "the big header is not up on arrival");

  // The colors: remembered, switched at once, and never an unknown one.
  const now = () => document.documentElement.dataset.theme;
  ok(now() === "lavender" && at("colors").value === "lavender", `the saved colors were not used: ${now()}`);
  for (const name of Object.keys(themes)) {
    at("colors").value = name;
    at("colors").dispatch("change");
    ok(now() === name && store.get("apbo_colors") === name, `picking ${name}: ${now()}, saved ${store.get("apbo_colors")}`);
    ok(at("theme-color").attributes.content === themes[name].panel, `${name}: the browser bar is ${at("theme-color").attributes.content}`);
  }
  at("colors").value = "nonsense";
  at("colors").dispatch("change");
  ok(now() === "garden" && store.get("apbo_colors") === "garden", `unknown colors: ${now()}`);
  store.clear();
}

// Every scheme sets the same colors, is on the menu, and can be read.
{
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const menu = [...html.match(/<select id="colors"[^>]*>[^]*?<\/select>/)[0].matchAll(/value="(\w+)"/g)].map((m) => m[1]);
  ok(menu.join() === "garden,linen,sky,lavender" && Object.keys(themes).join() === menu.join(),
    `menu ${menu}, stylesheet ${Object.keys(themes)}`);
  const light = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => {
    const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const text = `text/bg text/panel text/btn text/slot muted/bg muted/panel muted/slot note/bg note/panel target/bg target/panel
    danger/bg danger/panel won-text/won open-text/open trap-text/trap you/panel room/panel`;
  const marks = "accent/bg accent/panel select/bg select/panel target/slot playable/bg playable/panel stock/bg slot-line/bg";
  for (const [name, colors] of Object.entries(themes)) {
    ok(Object.keys(colors).join() === Object.keys(themes.garden).join(), `${name} does not set the same colors as garden`);
    for (const [pairs, least] of [[text, 4.5], [marks, 3]]) {
      const poor = pairs.trim().split(/\s+/).map((pair) => [pair, contrast(...pair.split("/").map((c) => colors[c]))])
        .filter(([, c]) => !(c >= least)).map(([pair, c]) => `${pair} ${c.toFixed(2)}`);
      ok(poor.length === 0, `${name}, under ${least}:1: ${poor.join(", ")}`);
    }
    // The stockpile always has a ring: it must not pass for a selected card.
    const apart = contrast(colors.select, colors.stock);
    ok(apart >= 1.35, `${name}: selected and stockpile are ${apart.toFixed(2)}:1`);
  }
}

// The page keeps its client to itself: catch it as Just play goes through it.
const [clientUrl] = readFileSync(new URL("../src/ui.js", import.meta.url), "utf8").match(/client\.js\?v=\w+/);
const { BoClient } = await import(`../src/${clientUrl}`);
let page = null;
const { startFreePlay } = BoClient.prototype;
BoClient.prototype.startFreePlay = function start(...args) {
  page = this;
  return startFreePlay.apply(this, args);
};

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tableButtons = () => $("tables").elements;
const logText = () => $("log").elements.map((n) => n.textContent);
const action = (act) => document.querySelector(`[data-act="${act}"]`);

$("free-play").click();
await sleep(20);
ok(tableButtons().length === 10 && !tableButtons()[0].disabled, "free play opens table 1");

// -- opponents still moving when the session is replaced -----------------------
$("speed").value = "40";
tableButtons()[0].click();
action("auto").click(); // plays your turn, then the opponents on a timer
ok(tableButtons()[0].disabled, "tables are locked while the opponents move");
$("new-run").click(); // a fresh free-play session, mid-run
await sleep(300);
ok(!tableButtons()[0].disabled,
  "a reset while the opponents moved left every table disabled until a reload");

// -- shortcuts with a modifier belong to the browser -----------------------------
$("speed").value = "0";
tableButtons()[0].click();
await sleep(20);
const before = logText().length;
documentNode.dispatch("keydown", { key: "a", ctrlKey: true });
documentNode.dispatch("keydown", { key: "a", metaKey: true });
documentNode.dispatch("keydown", { key: "1", ctrlKey: true });
await sleep(20);
ok(logText().length === before, "Ctrl/Cmd+A played the whole turn (select-all)");
documentNode.dispatch("keydown", { key: "a" });
await sleep(20);
ok(logText().length > before, "a bare A still plays the turn");

// -- refusals and results show next to the hand, not only in the log ---------
$("speed").value = "0";
tableButtons()[0].click();
await sleep(20);
$("builds").elements[0].elements[1].click(); // a build pile, with nothing selected
ok($("prompt").textContent.startsWith("Select a card first"),
  "a tap on a build pile with nothing selected showed nothing next to the hand");
// -- a Cancel leaves the board as it was ---------------------------------------
{
  const pick = () => $("hand").elements[0];
  pick().click();
  const said = $("prompt").textContent;
  ok(/fits build pile|doesn't fit any/.test(said), `a selected card has no prompt: ${said}`);
  globalThis.window.confirm = () => false;
  for (const [what, press] of [["Forfeit", () => action("forfeit").click()],
    ["Auto game", () => action("autogame").click()], ["another table", () => tableButtons()[1].click()]]) {
    press();
    // A redraw shows what is really selected, not what was left on screen.
    $("edit-connection").click();
    $("cancel-edit").click();
    ok($("prompt").textContent === said, `cancelling ${what} dropped the selection: ${$("prompt").textContent}`);
  }
  globalThis.window.confirm = () => true;
}

// -- wrong taps, and saying a thing once ------------------------------------------
const key = (k, extra = {}) => documentNode.dispatch("keydown", { key: k, ...extra });
const prompt = () => $("prompt").textContent;

// -- a card is played only by choosing its pile -----------------------------------
{
  key("Escape");
  const { table } = page.session;
  const me = table.seats[0];
  me.hand[0] = 0; // a wild: it fits all four piles
  me.stock[me.stock.length - 1] = 0;
  page.onUpdate();
  const built = () => { // undo puts a copy of the table back, so ask for it each time
    const { builds, seats } = page.session.table;
    return JSON.stringify([builds, seats[0].hand, seats[0].stock.length]);
  };
  const before = built();
  const cards = {
    "hand card": () => $("hand").elements[0],
    stockpile: () => $("mine").elements[0].elements[1],
  };
  for (const [what, card] of Object.entries(cards)) {
    for (const [how, press] of [["tap", () => card().click()], ["key", () => key(what === "stockpile" ? "s" : "1")]]) {
      press();
      ok(card().attributes["aria-pressed"] === "true", `${what}: a ${how} did not select it`);
      press();
      ok(built() === before, `${what}: a second ${how} played it`);
      ok(card().attributes["aria-pressed"] === "false", `${what}: a second ${how} did not deselect it`);
    }
  }
  cards["hand card"]().click();
  $("builds").elements[2].elements[1].click();
  ok(table.builds[2].length === 1 && built() !== before, "the build pile that was tapped did not get the card");
  action("undo").click();
  ok(built() === before, "undo did not give the card back");
}
{
  key("Escape");
  const pile = () => $("mine").elements[2].elements[1];
  pile().click();
  ok(prompt().startsWith("Select a hand card first"), `an empty discard pile said nothing: ${prompt()}`);
  pile().click();
  pile().click();
  ok(prompt().split("Select a hand card").length === 2, `the same message piled up: ${prompt()}`);
  $("builds").elements[0].elements[1].click();
  ok(prompt() === "Select a card first, then the build pile to play it on.", `two refusals ran together: ${prompt()}`);
  key("Escape");
  ok(prompt().startsWith("Your turn."), `Esc left the message up: ${prompt()}`);
  key("s");
  pile().click();
  ok(prompt() === "Only hand cards can be discarded.", `the stockpile card on a discard pile: ${prompt()}`);
  key("Escape");
}

// -- the wrong pile keeps the card, and what you did is said ------------------------
{
  const { table } = page.session;
  const me = table.seats[0];
  me.hand[0] = 9;
  page.onUpdate();
  $("hand").elements[0].click();
  $("builds").elements[0].elements[1].click();
  ok(prompt() === "Build pile 1 needs a 1, not a 9.", `the wrong build pile said: ${prompt()}`);
  ok($("hand").elements[0].attributes["aria-pressed"] === "true", "the wrong build pile dropped the card");
  key("Escape");
  ok(prompt().includes("First to empty their stockpile wins."), `the aim is not said on turn 1: ${prompt()}`);
  page.session.setItems([...Array(10).keys()].map((n) => `Table ${n + 1} Unlocked`).concat("Spare Wild", "Mulligan"));
  page.session.syncReserve();
  tableButtons()[0].click(); // a Mulligan is only for the first move
  action("mulligan").click();
  ok(prompt() === "You redraw your hand.", `a Mulligan said: ${prompt()}`);
  action("wild").click();
  const last = $("hand").elements.at(-1).attributes["aria-label"];
  ok(prompt() === "You add a wild to your hand." && last.includes("wild") && last.includes("just drawn"),
    `a Spare Wild said: ${prompt()} ${last}`);
  key("Escape");
}

// -- keys ---------------------------------------------------------------------------
{
  key("d");
  $("hand").elements[0].click(); // the mouse instead
  ok(!prompt().includes("Press 1-4"), "a click left D waiting");
  key("2");
  ok($("hand").elements[1].attributes["aria-pressed"] === "true", "D, a click, then 2 did not pick hand card 2");
  key("Escape");
  const label = () => $("hand").elements[0].attributes["aria-pressed"];
  key("1", { shiftKey: true, code: "Digit1" }); // AZERTY: Shift types the digit
  ok(label() === "true", "Shift+1 on an AZERTY keyboard did not pick hand card 1");
  key("Escape");
  ok(label() === "false", "a card is not announced as let go");
  key("b");
  ok(prompt() === "Press 1-4 for a build pile.", `B gave no sign: ${prompt()}`);
  key("q");
  ok(prompt().startsWith("Your turn."), "another key left B's line up");
  const turn = () => $("pile-info").textContent.match(/turn (\d+)/)[1];
  ok(turn() === "1", `the first turn is ${turn()}`);
  key("1");
  key("d");
  key("1");
  await sleep(20);
  ok(turn() === "2" || !page.session.myTurn, `D then 1 did not discard, or turns count every seat: ${turn()}`);
}

// -- the keyboard keeps its place ------------------------------------------------------
{
  $("speed").value = "20";
  if (page.session.myTurn) {
    action("auto").focus();
    action("auto").click();
    document.activeElement = documentNode; // a browser drops a disabled button's focus
    await sleep(200);
    ok(page.session.gameOver || document.activeElement === action("auto"), "Auto turn lost the keyboard's place");
    ok(/^You (played|discarded|passed)/.test($("recap").textContent) && $("recap").textContent.includes("CPU 1"),
      `the recap leaves out what Auto turn played for you: ${$("recap").textContent}`);
  }
  $("speed").value = "0";
}

// -- the result stays up -----------------------------------------------------------------
{
  if (page.session.myTurn) action("forfeit").click();
  page.onLog("Received: Bo Card.", true);
  page.onUpdate();
  ok(/Table 1/.test(prompt()) && prompt().includes("Received: Bo Card."), `news covered the result: ${prompt()}`);
  key("Escape");
  tableButtons()[0].click();
  await sleep(20);
  let asked = "";
  globalThis.window.confirm = (text) => { asked = text; return false; };
  $("new-run").click();
  ok(asked.includes("ends the game on the table"), `Reset did not say it ends the game: ${asked}`);
  globalThis.window.confirm = () => true;
}

// -- a failed connect says why, from free play too ------------------------------------------
{
  const refusal = Object.assign(new Error("Reason(s): [InvalidSlot"), { errors: ["InvalidSlot"] });
  page.makeClient = () => ({
    socket: { on() {}, disconnect() {} },
    storage: {},
    login: () => Promise.reject(refusal),
  });
  $("edit-connection").click();
  ok($("cancel-edit").hidden === false, "no Cancel on the form");
  $("url").value = "localhost:38281";
  $("slot").value = "Bob";
  $("connect").dispatch("submit");
  ok($("status").textContent === "connecting...", "connecting is not shown");
  await sleep(20);
  ok($("status").textContent === 'No slot called "Bob" in this room.', `a wrong slot name: ${$("status").textContent}`);
  ok(!$("connect-button").disabled && page.offline, "a failed connect did not leave free play as it was");
  $("cancel-edit").click();
  ok($("status").textContent === "free play" && !prompt().includes("Bob"), "Cancel left the old error up");
  $("edit-connection").click();
  ok(!$("connect").hidden && $("header").className === "", "changing rooms put the big header over a game");
  $("cancel-edit").click();
}

// -- one click back to a recent room, and the last one filled in ------------------------------
{
  const recent = () => $("recent").elements.map((room) => room.elements[0]);
  const texts = () => recent().map((b) => b.textContent).join(", ");
  ok(recent().length === 0, `a failed connect was remembered as a room: ${texts()}`);
  const tried = [];
  let answer = () => Promise.resolve({});
  page.makeClient = () => ({
    socket: { on() {}, disconnect() {} },
    items: { on() {}, received: [] },
    messages: { on() {} },
    deathLink: { on() {} },
    room: { checkedLocations: [] },
    players: { self: { team: 0, slot: 1, name: "x" } },
    storage: { fetch: async () => null },
    login: (url, slot, _game, options) => { tried.push([url, slot, options.password]); return answer(); },
  });
  const join = async (server, slot, password = "") => {
    $("url").value = server;
    $("slot").value = slot;
    $("password").value = password;
    $("connect").dispatch("submit");
    await sleep(5);
  };
  // The room you are in is not offered; every other one is.
  const saved = () => JSON.parse(store.get("apbo_recent_rooms")).map((r) => `${r.slot} @ ${r.server}`).join(", ");
  for (const [server, slot] of [["a:1", "Ann"], ["b:2", "Ben"], ["c:3", "Cat"], ["b:2", "Ben"], ["d:4", "Dee"]]) {
    await join(server, slot, "secret");
  }
  ok(saved() === "Dee @ d:4, Ben @ b:2, Cat @ c:3", `the last three rooms, newest first: ${saved()}`);
  ok(texts() === "Ben @ b:2, Cat @ c:3", `offered while in Dee's room: ${texts()}`);
  ok(![...store.values()].some((v) => v.includes("secret")), "a password was stored");
  tried.length = 0;
  recent()[1].click();
  ok(recent().every((b) => b.disabled), "a second room could be clicked while connecting");
  await sleep(5);
  ok(tried.length === 1 && tried[0].join() === "ws://c:3,Cat,", `one click did not connect, or sent another room's password: ${tried}`);
  ok($("status").textContent === "connected as Cat" && saved().startsWith("Cat @ c:3"), `after the click: ${$("status").textContent}, ${saved()}`);
  answer = () => Promise.reject(Object.assign(new Error("no"), { errors: ["InvalidPassword"] }));
  $("edit-connection").click();
  recent()[1].click();
  await sleep(5);
  ok($("status").textContent === "This room needs a password." && document.activeElement === $("password"),
    `a room with a password: ${$("status").textContent}`);
  ok(saved().startsWith("Cat @ c:3"), `a refused room was moved to the front: ${saved()}`);
  $("recent").elements[0].elements[1].click();
  ok(saved() === "Cat @ c:3, Ben @ b:2" && texts() === "Ben @ b:2", `taking a room off the list left: ${saved()}`);

  // Cancel, or Just play, while a room is slow to answer.
  const answers = [];
  answer = () => new Promise((resolve) => { answers.push(resolve); });
  const connecting = () => $("status").textContent === "connecting...";
  page.session.setItems(["Table 1 Unlocked"]);
  await join("slow:1", "Slow");
  ok(connecting() && $("connect-button").disabled && tableButtons()[0].disabled, "a new game could be started while connecting");
  $("cancel-edit").click();
  ok(!connecting() && !$("connect-button").disabled && !tableButtons()[0].disabled, "Cancel left the page waiting");
  answers.pop()({});
  await sleep(5);
  ok($("status").textContent === "connected as Cat" && !saved().includes("Slow"), "a cancelled room took over when it answered");
  $("edit-connection").click();
  await join("slow:1", "Slow");
  $("free-play").click();
  ok(!$("connect-button").disabled, "Connect stayed grey after Just play");
  await join("slow:2", "Slower");
  answers.shift()({}); // the abandoned one answers first
  await sleep(5);
  ok(connecting() && $("connect-button").disabled, "an abandoned connect ended the one after it");
  answers.shift()({});
  await sleep(5);
  ok($("status").textContent === "connected as Slower", `the second connect: ${$("status").textContent}`);
  store.set("apbo_recent_rooms", '[1, {"server": 5}, {"server": "ok:1", "slot": "Ok"}]');
  page.onUpdate();
  ok(texts() === "Ok @ ok:1", `junk in storage: ${texts()}`);
  store.set("apbo_recent_rooms", "{nonsense");
  page.onUpdate();
  ok(recent().length === 0, "unreadable storage broke the form");
  $("cancel-edit").click();
  $("free-play").click();
  tableButtons()[0].click();
  await sleep(20);
}

// -- the room drops mid-game: the buttons stay ----------------------------------
page.offline = false;
page.connected = true;
page.connectError = "An old error.";
page.dropped();
ok($("status").textContent === "disconnected: play doesn't count", `an old error hid the drop: ${$("status").textContent}`);
ok(!$("connect").hidden && $("header").className === "", "a drop put the big header over the game");
ok(!$("actions").hidden && !$("summary").hidden,
  "a drop hid the action buttons: a phone had no way to pass, undo or forfeit");
ok(!$("connect").hidden, "a drop did not offer the connect form");
ok(!action("auto").disabled, "Auto turn is greyed after a drop");
key("Escape");
ok(prompt().startsWith("Disconnected: play doesn't count. Your turn."), `the next tap hid that you are disconnected: ${prompt()}`);
page.connectError = "Could not connect: no.";
page.onUpdate();
ok($("status").textContent === "Could not connect: no. You're still disconnected: play doesn't count.",
  `a failed reconnect: ${$("status").textContent}`);
page.connectError = "";
{
  let asked = "";
  globalThis.window.confirm = (text) => { asked = text; return false; };
  action("forfeit").click();
  ok(asked === "Forfeit this game? It won't count: you're disconnected.", `forfeiting offline asked: ${asked}`);
  globalThis.window.confirm = () => true;
}
page.offline = true;
page.disconnected = false;

// -- the log follows the game until you scroll up ----------------------------------------
{
  const box = $("log");
  const line = () => { box.scrollHeight += 100; page.onLog("a line"); };
  const atEnd = () => box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
  // A real box can't scroll past its end; the page asks for scrollHeight.
  let top = 0;
  Object.defineProperty(box, "scrollTop", { get: () => top,
    set: (v) => { top = Math.max(0, Math.min(v, box.scrollHeight - box.clientHeight)); } });
  Object.assign(box, { clientWidth: 300, clientHeight: 600, scrollHeight: 2000 });
  resized.forEach((fn) => fn());
  line();
  ok(atEnd(), "the log is not at its newest line");
  box.clientHeight = 560; // a shorter window
  box.dispatch("scroll"); // and a scroll event of the page's own, still on its way
  line();
  ok(atEnd(), "a shorter window stopped the log");
  box.clientHeight = 500;
  resized.forEach((fn) => fn());
  ok(atEnd(), "a shorter window left the log short of its newest line");
  box.scrollTop = 700; // you, reading back
  box.dispatch("scroll");
  line();
  ok(box.scrollTop === 700, `a new line moved the log you were reading: ${box.scrollTop}`);
  box.clientHeight = 450;
  resized.forEach((fn) => fn());
  ok(box.scrollTop === 700, "a resize moved the log you were reading");
  box.scrollTop = 1e9; // back to the end
  box.dispatch("scroll");
  line();
  ok(atEnd(), "the log does not follow again from the end");
}

// -- what the opponents changed, and what Auto-stock did ---------------------------------
{
  $("speed").value = "30";
  tableButtons()[9].click(); // three opponents
  await sleep(20);
  const { session } = page;
  session.autoStock = false;
  const { table } = session;
  const me = table.seats[0];
  const build = (b) => $("builds").elements[b].elements[1];
  const discard = (seat, p) => $("opponents").elements[seat - 1].elements[1].elements[2 + p];
  me.hand[0] = 4;
  me.stock[me.stock.length - 1] = 2;
  me.stock[me.stock.length - 2] = 12;
  table.builds = [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], [], [], []];
  for (const seat of table.seats.slice(1)) seat.stock[seat.stock.length - 1] = 9;
  table.seats[1].stock[table.seats[1].stock.length - 1] = 12; // it completes pile 1
  page.onUpdate();
  $("hand").elements[0].click();
  $("mine").elements[2].elements[1].click(); // discard pile 1: your turn ends
  ok($("hand").className.includes("waiting"), "the hand does not look like it is waiting");
  await sleep(45);
  const twelve = build(0).elements.find((n) => n.className === "finished");
  ok(twelve?.src.includes("card_12"), "the 12 that completed a pile was never shown");
  ok(build(0).className.includes("changed") && !build(0).className.includes("fading"),
    `a pile the opponent changed is not ringed until your turn: ${build(0).className}`);
  await sleep(200);
  ok(session.myTurn && !$("hand").className.includes("waiting"), "the hand still looks like it is waiting");
  ok(build(0).className.includes("changed fading"), `the ring does not fade on your turn: ${build(0).className}`);
  ok([1, 2, 3].every((seat) => [0, 1, 2, 3].some((p) => discard(seat, p).className.includes("changed"))),
    "an opponent's discard is not ringed");
  ok(prompt().includes($("recap").textContent) && $("recap").textContent.includes("CPU 3"),
    `the prompt does not tell what the opponents did: ${prompt()}`);
  ok($("prompt").className === "against-3", `no room is kept for three opponents: ${$("prompt").className}`);

  // Auto-stock says what it did.
  session.autoStock = true;
  me.stock[me.stock.length - 1] = 12;
  table.builds = [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], [], [], []];
  me.stock[me.stock.length - 2] = 9;
  me.hand[0] = 0;
  page.onUpdate();
  $("hand").elements[0].click();
  build(1).click();
  const stock = () => $("mine").elements[0].elements[1];
  ok(session.autoPlayed === 1 && stock().className.includes("changed"), "a stockpile card moved by itself, unmarked");
  ok(stock().elements.at(-1).textContent === String(me.stock.length), "your stockpile does not show its count");
  session.autoStock = false;
  $("speed").value = "0";
}

// -- a redraw waits for the finger to come up -------------------------------------------
{
  const card = $("hand").elements[0];
  card.closest = () => card;
  card.dispatch("pointerdown");
  page.onUpdate();
  ok($("hand").elements[0] === card, "a redraw took the card away under the finger");
  card.dispatch("pointerup");
  card.click();
  ok($("hand").elements[0].attributes["aria-pressed"] === "true", "the tap was lost");
  key("Escape");
  const again = $("hand").elements[0];
  again.closest = () => again;
  again.dispatch("pointerdown");
  page.onUpdate();
  again.dispatch("pointercancel"); // it was a scroll
  await sleep(90);
  ok($("hand").elements[0] !== again, "the redraw never came");
}

// -- many items at once are one line, and a refusal does not look like news --------------
{
  for (const n of ["Bo Card x2", "Mulligan", "Spare Wild", "AP Point"]) page.onLog(`Received: ${n}.`, true);
  page.onUpdate();
  ok(prompt() === "Received 5 items: Bo Card x2, Mulligan and 2 more kinds.", `a batch of items said: ${prompt()}`);
  key("Escape");
  $("builds").elements[0].elements[1].click();
  ok($("prompt").elements[0].className === "refusal", "a refusal looks like good news");
  key("Escape");
}

// -- the goal stays up until the next table -----------------------------------------------
{
  const { session } = page;
  const parts = () => $("prompt").elements.map((n) => n.className);
  for (let n = 1; n <= 10; n += 1) if (n !== session.tableNumber) session.stats.tablesWon.add(n);
  const { table } = session;
  table.state = "won";
  table.winner = 0;
  page.afterAction();
  ok(parts().join() === "result win goal,result win", `the win and the goal: ${parts()}`);
  key("Escape"); // a tap clears the news, not this
  ok(prompt().startsWith("Goal complete! You won at Table 10"), `the goal did not stay up: ${prompt()}`);
  ok($("summary").elements[0].className === "chip done", "the goal is not marked done");
  tableButtons()[0].click();
  await sleep(20);
  ok(!prompt().includes("Goal"), "the goal is still up in the next game");
}

// -- a new game comes into view, and How to play opens -----------------------------------
{
  let seen = 0;
  $("opponents").scrollIntoView = () => { seen += 1; };
  $("opponents").getBoundingClientRect = () => ({ top: 100 });
  globalThis.window.innerHeight = 800;
  tableButtons()[0].click();
  ok(seen === 0, "a board in full view was scrolled");
  $("opponents").getBoundingClientRect = () => ({ top: -240 });
  tableButtons()[0].click();
  ok(seen === 1, "a new game was left above the screen");
  $("open-help").click();
  ok($("help").open === true, "How to play did not open");
}

action("forfeit").click();
await sleep(20);
ok($("prompt").textContent.startsWith("You forfeited Table 1. It counts as a loss."),
  `a forfeit read as a called game: ${$("prompt").textContent}`);

for (const f of failures) console.log(`FAIL ${f}`);
console.log(`ui: ${checks} checks, ${failures.length} failures`);
process.exit(failures.length ? 1 : 0);
