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

await import("../src/ui.js");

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
{
  key("Escape");
  const pile = () => $("mine").elements[2].elements[1];
  pile().click();
  ok(prompt().startsWith("Select a hand card first"), `an empty discard pile said nothing: ${prompt()}`);
  pile().click();
  pile().click();
  ok(prompt().split("Select a hand card").length === 2, `the same message piled up: ${prompt()}`);
  key("Escape");
  ok(prompt().startsWith("Your turn."), `Esc left the message up: ${prompt()}`);
  key("s");
  pile().click();
  ok(prompt() === "Only hand cards can be discarded.", `the stockpile card on a discard pile: ${prompt()}`);
  key("Escape");
}

// -- keys ---------------------------------------------------------------------------
{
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
  $("url").value = "localhost:38281";
  $("slot").value = "Bob";
  $("connect").dispatch("submit");
  ok($("status").textContent === "connecting...", "connecting is not shown");
  await sleep(20);
  ok($("status").textContent === 'No slot called "Bob" in this room.', `a wrong slot name: ${$("status").textContent}`);
  ok(!$("connect-button").disabled && page.offline, "a failed connect did not leave free play as it was");
  $("cancel-edit").click();
  ok($("status").textContent === "free play" && !prompt().includes("Bob"), "Cancel left the old error up");
}

// -- the room drops mid-game: the buttons stay ----------------------------------
page.offline = false;
page.connected = true;
page.connectError = "An old error.";
page.dropped();
ok($("status").textContent === "disconnected: play doesn't count", `an old error hid the drop: ${$("status").textContent}`);
ok(!$("actions").hidden && !$("summary").hidden,
  "a drop hid the action buttons: a phone had no way to pass, undo or forfeit");
ok(!$("connect").hidden, "a drop did not offer the connect form");
ok(!action("auto").disabled, "Auto turn is greyed after a drop");
{
  let asked = "";
  globalThis.window.confirm = (text) => { asked = text; return false; };
  action("forfeit").click();
  ok(asked === "Forfeit this game? It won't count: you're disconnected.", `forfeiting offline asked: ${asked}`);
  globalThis.window.confirm = () => true;
}
page.offline = true;
page.disconnected = false;

action("forfeit").click();
await sleep(20);
ok($("prompt").textContent.startsWith("You forfeited Table 1. It counts as a loss."),
  `a forfeit read as a called game: ${$("prompt").textContent}`);

for (const f of failures) console.log(`FAIL ${f}`);
console.log(`ui: ${checks} checks, ${failures.length} failures`);
process.exit(failures.length ? 1 : 0);
