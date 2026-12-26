"""Record what the Python session decides, for the JS session to match.

Covers the tables shared with the world (item/location IDs, the ten tables),
what a set of received items does to the deal, which location IDs a set of
stats has earned, how saves are read, and how traps are applied at the start
of a game.

    python tools/export_session_fixtures.py   # writes docs/test/session_fixtures.json
"""

from __future__ import annotations

import dataclasses
import importlib
import json
import pathlib
import random
import sys
import types

ROOT = pathlib.Path(__file__).resolve().parent.parent

# Import apbo.client.session without apbo/__init__.py, which needs an
# Archipelago checkout: register an empty package and let the relative
# imports resolve inside it.
pkg = types.ModuleType("apbo")
pkg.__path__ = [str(ROOT / "apbo")]
sys.modules["apbo"] = pkg

data = importlib.import_module("apbo.data")
tables = importlib.import_module("apbo.game.tables")
engine = importlib.import_module("apbo.game.engine")
session_mod = importlib.import_module("apbo.client.session")
sys.path.insert(0, str(ROOT / "tools"))
from export_traces import RecordingRandom  # noqa: E402

OUT = ROOT / "docs" / "test" / "session_fixtures.json"
ALL_ITEMS = list(data.ITEM_NAME_TO_ID)


def random_items(rng: random.Random) -> list[str]:
    return [rng.choice(ALL_ITEMS) for _ in range(rng.randint(0, 40))]


def configs(rng: random.Random) -> list[dict]:
    out = []
    for _ in range(150):
        items = random_items(rng)
        s = session_mod.BoSession({}, random.Random(0))
        s.set_items(items)
        for name in data.TRAPS + data.FILLERS:
            if rng.random() < 0.4:
                bucket = s.stats.traps_used if name in data.TRAPS else s.stats.fillers_used
                bucket[name] = rng.randint(0, 3)
        out.append({
            "items": items,
            "trapsUsed": s.stats.traps_used, "fillersUsed": s.stats.fillers_used,
            "unlocked": sorted(s.unlocked_tables),
            "discardPiles": s.discard_piles, "handSize": s.hand_size,
            "bonusWilds": s.bonus_wilds, "power": s.power, "points": s.points,
            "stockSizes": {t: s.stock_size(t) for t in tables.TABLES},
            "pending": {n: s.pending(n) for n in data.TRAPS + data.FILLERS},
        })
    return out


def earned(rng: random.Random) -> list[dict]:
    out = []
    for _ in range(200):
        slot = {"goal": rng.randint(0, 2), "games_to_win": rng.randint(3, 20),
                "checks_per_table": rng.randint(1, 3), "store_slots": rng.randint(0, 8)}
        s = session_mod.BoSession(slot, random.Random(0))
        st = s.stats
        st.games_won = rng.randint(0, 25)
        st.games_played = st.games_won + rng.randint(0, 10)
        st.stock_played = rng.randint(0, 250)
        st.piles = rng.randint(0, 30)
        st.tables_won = set(rng.sample(range(1, 11), rng.randint(0, 10)))
        st.tables_dominant = set(rng.sample(range(1, 11), rng.randint(0, 4)))
        st.tables_piled = set(rng.sample(range(1, 11), rng.randint(0, 10)))
        st.bought = set(rng.sample(range(1, 9), rng.randint(0, 4)))
        out.append({"slot": slot, "payload": st.to_payload(),
                    "earned": sorted(s.earned()), "goalMet": s.goal_met, "goalText": s.goal_text})
    return out


def payloads() -> list[dict]:
    good = session_mod.Stats(games_played=3, games_won=2, stock_played=40, piles=5,
                             tables_won={1, 4}, tables_dominant={1}, tables_piled={1, 4, 9},
                             traps_used={"Rival Wild": 1}, fillers_used={"Mulligan": 2},
                             bought={1, 2}, history=[{"table": 1, "won": True}]).to_payload()
    cases = [good, None, [], {"version": 99}, {**good, "games_won": -1},
             {**good, "tables_won": [1, 99, 4]}, {**good, "traps_used": []},
             {**good, "history": [1, {"table": 2}]}, {k: v for k, v in good.items() if k != "bought"},
             {**good, "tables_won": [1, "2", 3.5, True]}, {**good, "bought": ["1", 2]},
             {**good, "tables_piled": 5}, {**good, "history": "x"}, {**good, "games_won": True},
             # No 2.0 case: JSON gives JS no way to tell it from 2, and
             # neither client ever writes one.
             {**good, "fillers_used": {"Mulligan": "2"}},
             {**good, "bought": [0, 2, 9, -1, 8]}, {**good, "version": True},
             {k: v for k, v in good.items() if k not in ("tables_dominant", "tables_piled", "history")}]
    out = []
    for case in cases:
        stats = session_mod.Stats.from_payload(case)
        out.append({"input": case, "output": stats.to_payload() if stats else None})
    return out


def starts(rng: random.Random) -> list[dict]:
    out = []
    for seed in range(60):
        items = random_items(rng) + [data.TABLE_UNLOCK.format(t) for t in range(1, 11)]
        table = rng.randint(1, 10)
        rec = RecordingRandom(seed)
        s = session_mod.BoSession({}, rec)
        s.set_items(items)
        t = s.start(table)
        out.append({
            "items": items, "table": table, "rng": rec.log, "notes": s.trap_notes,
            "lockedPile": s.locked_pile,
            "trapsUsed": s.stats.traps_used, "levels": s.levels,
            "seats": [{"stock": x.stock, "hand": x.hand, "slots": x.discard_slots,
                       "handSize": x.hand_size} for x in t.seats],
        })
    return out


def mulligans() -> list[dict]:
    """A Mulligan with Bo Cards in hand, replayed by the JS session."""
    out = []
    for seed in range(40):
        bo = seed % 5
        items = [data.TABLE_UNLOCK.format(1), data.MULLIGAN] + [data.BO_CARD] * bo
        rec = RecordingRandom(seed)
        s = session_mod.BoSession({}, rec)
        s.set_items(items)
        t = s.start(1)
        if t.current != session_mod.HUMAN or not s.mulligan_open:
            continue
        before = list(t.seat.hand)
        s.mulligan()
        out.append({"items": items, "rng": rec.log, "before": before, "after": t.seat.hand})
    return out


def results(rng: random.Random) -> list[dict]:
    """How a finished game is banked and reported: won (and Dominant, at
    every opponent stockpile size around the third), lost, forfeited, lost
    to a DeathLink, and called with nobody out."""
    out = []
    ends = ["won", "lost", "forfeit", "death", "called"]
    for seed in range(80):
        table = rng.randint(1, 10)
        end = ends[seed % len(ends)] if seed >= 30 else "won"
        rec = RecordingRandom(seed)
        s = session_mod.BoSession({"checks_per_table": 3}, rec)
        s.set_items([data.TABLE_UNLOCK.format(t) for t in range(1, 11)])
        t = s.start(table)
        spec = tables.TABLES[table]
        opp_stock = [rng.randint(0, spec.stock) for _ in spec.opponents]
        for i, n in enumerate(opp_stock, 1):
            t.seats[i].stock = t.seats[i].stock[:n]
        turns = rng.randint(0, 80)
        t.turns = turns
        if end == "won":
            t.state, t.winner = engine.State.WON, 0
        elif end == "lost":
            t.state, t.winner = engine.State.WON, 1
        elif end == "forfeit":
            s.forfeit()
        elif end == "death":
            s.forfeit(death_from="Ada")
        else:
            t.state = engine.State.STALLED
        r = s.settle()
        out.append({"rng": rec.log, "table": table, "oppStock": opp_stock, "turns": turns,
                    "end": end, "text": str(r),
                    "uncounted": str(dataclasses.replace(r, counted=False)), "lost": r.lost, "called": r.called,
                    "payload": s.stats.to_payload()})
    return out


def words() -> dict:
    """What each client says for the same event, refusal or dry hand."""
    events = ["plays 3 from hand onto build pile 1", "completes build pile 2",
              "discards W to discard pile 1", "has nothing to discard and passes",
              "forfeits", "plays the last stockpile card. Game over!"]
    refusals, hints = [], []
    for spare in (0, 1):
        for stock in ([5], [1]):
            s = session_mod.BoSession({"store_slots": 8}, random.Random(0))
            s.set_items([data.TABLE_UNLOCK.format(1)] + [data.SPARE_WILD] * spare)
            t = s.start(1)
            t.seats[0].hand, t.seats[0].stock = [], stock
            t.seats[0].discards = [[], [], [], []]
            hints.append({"spare": spare, "stock": stock, "text": s.hint()})
    s = session_mod.BoSession({"store_slots": 8}, random.Random(0))
    s.set_items([data.TABLE_UNLOCK.format(1)])
    s.start(1)
    for name, fn in (("undo", s.undo), ("discard 3", lambda: s.discard(0, 3)),
                     ("discard 4", lambda: s.discard(0, 4)), ("discard -1", lambda: s.discard(0, -1))):
        try:
            fn()
        except RuntimeError as e:
            refusals.append([name, str(e)])
    return {"events": [[e, session_mod.you_text(e)] for e in events], "hints": hints,
            "refusals": refusals, "store": [s.can_buy(n) for n in range(0, 10)]}


def main() -> int:
    rng = random.Random(2026)
    fixture = {
        "itemIds": data.ITEM_NAME_TO_ID,
        "locationIds": data.LOCATION_NAME_TO_ID,
        "tables": {n: {"opponents": list(t.opponents), "stock": t.stock,
                       "description": t.description} for n, t in tables.TABLES.items()},
        "configs": configs(rng),
        "earned": earned(rng),
        "payloads": payloads(),
        "starts": starts(rng),
        "mulligans": mulligans(),
        "results": results(rng),
        "words": words(),
    }
    OUT.write_text(json.dumps(fixture, separators=(",", ":")), encoding="utf-8")
    print(f"{OUT.relative_to(ROOT)}: {OUT.stat().st_size / 1024:.0f} KB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
