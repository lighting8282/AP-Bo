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

// -- the room drops mid-game: the buttons stay ----------------------------------
page.offline = false;
page.connected = true;
page.dropped();
ok(!$("actions").hidden && !$("summary").hidden,
  "a drop hid the action buttons: a phone had no way to pass, undo or forfeit");
ok(!$("connect").hidden, "a drop did not offer the connect form");
ok(!action("auto").disabled, "Auto turn is greyed after a drop");
page.offline = true;
page.disconnected = false;

action("forfeit").click();
await sleep(20);
ok($("prompt").textContent.startsWith("You forfeited Table 1. It counts as a loss."),
  `a forfeit read as a called game: ${$("prompt").textContent}`);

for (const f of failures) console.log(`FAIL ${f}`);
console.log(`ui: ${checks} checks, ${failures.length} failures`);
process.exit(failures.length ? 1 : 0);
