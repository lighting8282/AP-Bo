// The JS session against what the Python session decided.
// Regenerate the fixture with `python tools/export_session_fixtures.py`.

import { readFileSync } from "node:fs";

import { ITEM_NAME_TO_ID, LOCATION_NAME_TO_ID, TABLES, describeTable } from "../src/data.js";
import { BoSession, Stats, resultText, youText } from "../src/session.js";
import { PLAYING, STALLED, WON } from "../src/engine.js";
import { ScriptedRng } from "./scripted_rng.mjs";

const fx = JSON.parse(readFileSync(new URL("./session_fixtures.json", import.meta.url), "utf8"));
let checks = 0;
const failures = [];
function same(actual, expected, what) {
  checks += 1;
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${what}\n    python ${JSON.stringify(expected)}\n    js     ${JSON.stringify(actual)}`);
  }
}

same(ITEM_NAME_TO_ID, fx.itemIds, "item ids");
same(LOCATION_NAME_TO_ID, fx.locationIds, "location ids");
for (const [n, t] of Object.entries(fx.tables)) {
  same({ opponents: TABLES[n].opponents, stock: TABLES[n].stock, description: describeTable(Number(n)) },
    t, `table ${n}`);
}

fx.configs.forEach((c, i) => {
  const s = new BoSession({});
  s.setItems(c.items);
  s.stats.trapsUsed = c.trapsUsed;
  s.stats.fillersUsed = c.fillersUsed;
  same({
    unlocked: [...s.unlockedTables].sort((a, b) => a - b),
    discardPiles: s.discardPiles, handSize: s.handSize, bonusWilds: s.bonusWilds,
    power: s.power, points: s.points,
    stockSizes: Object.fromEntries(Object.keys(TABLES).map((t) => [t, s.stockSize(Number(t))])),
    pending: Object.fromEntries(Object.keys(c.pending).map((n) => [n, s.pending(n)])),
  }, {
    unlocked: c.unlocked, discardPiles: c.discardPiles, handSize: c.handSize,
    bonusWilds: c.bonusWilds, power: c.power, points: c.points, stockSizes: c.stockSizes,
    pending: c.pending,
  }, `config ${i}`);
});

fx.earned.forEach((e, i) => {
  const s = new BoSession(e.slot);
  s.stats = Stats.fromPayload(e.payload);
  same([...s.earned()].sort((a, b) => a - b), e.earned, `earned ${i}`);
  same([s.goalMet, s.goalText], [e.goalMet, e.goalText], `goal ${i}`);
  same(s.stats.toPayload(), e.payload, `payload round trip ${i}`);
});

fx.payloads.forEach((p, i) => {
  const stats = Stats.fromPayload(p.input);
  same(stats ? stats.toPayload() : null, p.output, `payload case ${i}`);
});

fx.starts.forEach((st, i) => {
  const s = new BoSession({}, new ScriptedRng(st.rng));
  s.setItems(st.items);
  const t = s.start(st.table);
  same({
    notes: s.trapNotes, lockedPile: s.lockedPile, trapsUsed: s.stats.trapsUsed, levels: s.levels,
    seats: t.seats.map((x) => ({ stock: x.stock, hand: x.hand, slots: x.discardSlots, handSize: x.handSize })),
  }, { notes: st.notes, lockedPile: st.lockedPile, trapsUsed: st.trapsUsed, levels: st.levels, seats: st.seats }, `start ${i}`);
});

fx.mulligans.forEach((m, i) => {
  const s = new BoSession({}, new ScriptedRng(m.rng));
  s.setItems(m.items);
  const t = s.start(1);
  same(t.seat.hand, m.before, `mulligan ${i} deal`);
  s.mulligan();
  same(t.seat.hand, m.after, `mulligan ${i} redeal`);
  same(t.seat.hand.length, m.before.length, `mulligan ${i} keeps the hand size`);
});

fx.results.forEach((r, i) => {
  const s = new BoSession({ checks_per_table: 3 }, new ScriptedRng(r.rng));
  s.setItems(Array.from({ length: 10 }, (_, k) => `Table ${k + 1} Unlocked`));
  const t = s.start(r.table);
  r.oppStock.forEach((n, k) => { t.seats[k + 1].stock = t.seats[k + 1].stock.slice(0, n); });
  t.turns = r.turns;
  if (r.end === "won") [t.state, t.winner] = [WON, 0];
  else if (r.end === "lost") [t.state, t.winner] = [WON, 1];
  else if (r.end === "forfeit") s.forfeit();
  else if (r.end === "death") s.forfeit("Ada");
  else t.state = STALLED;
  const res = s.settle();
  same({ text: resultText(res), lost: res.lost, called: res.called, payload: s.stats.toPayload() },
    { text: r.text, lost: r.lost, called: r.called, payload: r.payload }, `result ${i} (${r.end})`);
  same(resultText({ ...res, counted: false }), r.uncounted, `result ${i} while disconnected`);
});

// What each client says for the same event, refusal or dry hand.
for (const [event, text] of fx.words.events) same(youText(event), text, `event "${event}"`);
// The desktop client names its commands; the page has only the buttons.
const onPage = (text) => text.replace("Use a Spare Wild (/wild), or Auto turn (/auto) to pass.",
  "Use a Spare Wild, or press Auto turn to pass.").replace("Use Auto turn (/auto) to pass.", "Press Auto turn to pass.");
for (const h of fx.words.hints) {
  const s = new BoSession({});
  s.setItems(["Table 1 Unlocked", ...(h.spare ? ["Spare Wild"] : [])]);
  const [me] = s.start(1).seats;
  [me.hand, me.stock, me.discards] = [[], h.stock, [[], [], [], []]];
  same(s.hint().text, onPage(h.text), `dry hint with ${h.spare} Spare Wilds on a ${h.stock}`);
}
{
  const s = new BoSession({ store_slots: 8 });
  s.setItems(["Table 1 Unlocked"]);
  s.start(1);
  const tries = { undo: () => s.undo(), "discard 3": () => s.discard(0, 3),
    "discard 4": () => s.discard(0, 4), "discard -1": () => s.discard(0, -1) };
  for (const [name, text] of fx.words.refusals) {
    let said = null;
    try { tries[name](); } catch (err) { said = err.message; }
    same(said, text, `refusal of ${name}`);
  }
  fx.words.store.forEach((text, n) => same(s.canBuy(n), text, `store slot ${n}`));
}

{
  // An unspent Spare Wild keeps a dry game going: you can still play it.
  const s = new BoSession({});
  s.setItems(["Table 1 Unlocked", "Spare Wild"]);
  const t = s.start(1);
  for (const seat of t.seats) {
    seat.hand = [];
    seat.discards = seat.discards.map(() => []);
  }
  t.seats[0].stock = [5];
  t.seats[1].stock = [7, 9];
  t.builds = t.builds.map(() => [1, 2, 3]);
  t.drawPile = [];
  t.setAside = [];
  t.current = 1;
  t.passes = 0;
  s.syncReserve();
  t.startTurn();
  same(t.state, PLAYING, "a pending Spare Wild keeps the game from being called");
  s.setItems(["Table 1 Unlocked"]);
  t.startTurn();
  same(t.state, STALLED, "without one, the same table is called");
}

{
  // What new AP Points opened, said the way context.py's test expects.
  const s = new BoSession({ store_slots: 8 });
  const said = (had, have) => {
    s.setItems(Array(have).fill("AP Point"));
    return s.openedText(had);
  };
  same([said(0, 1), said(0, 3), said(4, 5), said(4, 6)], [" Store slot 1 is open.",
    " Store slots 1, 2 and 3 are open.", "", " Store slot 5 is open."], "store slots opened");
}

{
  // A dry deck and an empty hand, but a wild on a discard pile still fits.
  const s = new BoSession({});
  s.setItems(["Table 1 Unlocked"]);
  const t = s.start(1);
  t.current = 0;
  t.seat.hand = [];
  t.seat.stock = [9]; // out of reach, so no line is worth playing
  t.seat.discards = t.seat.discards.map(() => []);
  t.seat.discards[0] = [0];
  t.builds = t.builds.map(() => [1, 2, 3]);
  t.drawPile = [];
  t.setAside = [];
  same(s.hint().text, "Nothing worth playing (you could still play the top of discard pile 1 onto build pile 1). "
    + "Press Auto turn to pass.", "hint names a legal play it would not make");
}

{
  // An empty hand on your turn: the deck ran dry.
  const s = new BoSession({});
  s.setItems(["Table 1 Unlocked"]);
  const t = s.start(1);
  t.seat.hand = [];
  t.seat.stock = [5];
  t.seat.discards = t.seat.discards.map(() => []);
  t.drawPile = [];
  t.setAside = [];
  same(s.hint().text, "You have no cards to discard and nothing to play. Press Auto turn to pass.", "hint with an empty hand");
}

{
  const { LOCATION_NAME_TO_ID, checksText } = await import("../src/data.js");
  const ids = ["Table 1 - Won", "Games Won: 1", "Store Slot 2", "Table 2 - Won"].map((n) => LOCATION_NAME_TO_ID[n]);
  same(checksText(ids.slice(0, 1)), "Check sent: Table 1 - Won.", "one check");
  same(checksText(ids.slice(0, 3)), "3 checks sent: Table 1 - Won, Games Won: 1, Store Slot 2.", "three checks");
  same(checksText(ids), "4 checks sent: Table 1 - Won, Games Won: 1 and 2 more.", "four checks");
}

{
  // Taking back your first move: a Mulligan is allowed again.
  const s = new BoSession({});
  s.setItems(["Table 1 Unlocked", "Mulligan"]);
  const t = s.start(1);
  t.seat.hand.splice(0, 3, 1, 2, 9);
  s.play(["hand", 0], 0);
  s.play(["hand", 0], 0);
  s.undo();
  same(s.mulliganOpen, false, "a Mulligan with one move still played");
  s.undo();
  same(s.mulliganOpen, true, "a Mulligan once the first move is taken back");
  s.mulligan();
  same([s.mulliganOpen, s.canUndo], [false, false], "a Mulligan is one move");
}

for (const f of failures.slice(0, 10)) console.log(`FAIL ${f}`);
console.log(`session: ${checks} checks, ${failures.length} mismatches`);
process.exit(failures.length ? 1 : 0);
