"""The bridge between Archipelago and the table.

Pure Python, no networking and no Kivy: received item names go in, a dealt
Table and the location IDs it earned come out. The context does the talking;
this does the deciding, so it can be tested without a server.

Checks are reported as they happen, not at the end of a game: completing a
build pile or reaching a stockpile milestone mid-game sends at once.
"""

from __future__ import annotations

import copy
import random
from dataclasses import dataclass, field, replace
from typing import Any

from ..data import (
    BASE_DISCARD_PILES, BASE_HAND_SIZE, DISCARD_PILE, GAMES_WON_MILESTONES, HAND_SIZE,
    LOCATION_NAME_TO_ID, LOCKED_DISCARD, MIN_STOCK, MULLIGAN, PILES_MILESTONES, RIVAL_WILD,
    SHRINK_STEP, BO_CARD, BO_CARD_POWER_CAP, SPARE_WILD, STACK_STEP, STACKED_STOCK, STOCK_PLAYED_MILESTONES,
    MAX_STORE_SLOTS, STOCK_SHRINK, STORE_PRICES, TABLE_COUNT, TABLE_UNLOCK, TIERS, AP_POINT, games_won_name,
    piles_name, stock_played_name, store_gate, store_location_name, table_location_name,
)
from ..game import ai
from ..game.cards import WILD
from ..game.engine import Event, Seat, State, Table
from ..game.tables import TABLES

PAYLOAD_VERSION = 1
HUMAN = 0

GOAL_TABLE_TEN, GOAL_ALL_TABLES, GOAL_GAMES_WON = 0, 1, 2


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _tables(values) -> set[int]:
    return {t for t in values if _is_int(t) and 1 <= t <= TABLE_COUNT}


@dataclass
class Stats:
    """Everything that has to survive a reconnect. Lives in Data Storage."""
    games_played: int = 0
    games_won: int = 0
    stock_played: int = 0
    piles: int = 0
    tables_won: set[int] = field(default_factory=set)
    tables_dominant: set[int] = field(default_factory=set)
    tables_piled: set[int] = field(default_factory=set)
    traps_used: dict[str, int] = field(default_factory=dict)
    fillers_used: dict[str, int] = field(default_factory=dict)
    bought: set[int] = field(default_factory=set)
    history: list[dict] = field(default_factory=list)

    def to_payload(self) -> dict:
        return {
            "version": PAYLOAD_VERSION,
            "games_played": self.games_played, "games_won": self.games_won,
            "stock_played": self.stock_played, "piles": self.piles,
            "tables_won": sorted(self.tables_won),
            "tables_dominant": sorted(self.tables_dominant),
            "tables_piled": sorted(self.tables_piled),
            "traps_used": self.traps_used, "fillers_used": self.fillers_used,
            "bought": sorted(self.bought), "history": self.history[-50:],
        }

    @classmethod
    def from_payload(cls, data: Any) -> "Stats | None":
        """None for anything malformed: a payload is untrusted."""
        try:
            # _is_int first: True == 1, and JS refuses a version of true.
            version = data.get("version") if isinstance(data, dict) else None
            if not _is_int(version) or version != PAYLOAD_VERSION:
                return None
            # Strict, and the same rules as docs/src/session.js: a save is
            # untrusted, and both clients must refuse the same ones.
            ints = {k: data[k] for k in ("games_played", "games_won", "stock_played", "piles")}
            if any(not _is_int(v) or v < 0 for v in ints.values()):
                return None
            for key in ("traps_used", "fillers_used"):
                if not isinstance(data[key], dict) or not all(map(_is_int, data[key].values())):
                    return None
            lists = ("tables_won", "bought", "tables_dominant", "tables_piled", "history")
            if any(not isinstance(data.get(k, []), list) for k in lists):
                return None
            return cls(
                **ints,
                tables_won=_tables(data["tables_won"]),
                tables_dominant=_tables(data.get("tables_dominant", [])),
                tables_piled=_tables(data.get("tables_piled", [])),
                traps_used={str(k): int(v) for k, v in dict(data["traps_used"]).items()},
                fillers_used={str(k): int(v) for k, v in dict(data["fillers_used"]).items()},
                # A slot outside the store is dropped: it indexed STORE_PRICES
                # from the end (0) or past it (9), and has no location.
                bought={b for b in data["bought"]
                        if _is_int(b) and 1 <= b <= MAX_STORE_SLOTS},
                history=[h for h in data.get("history", []) if isinstance(h, dict)][-50:],
            )
        except (KeyError, TypeError, ValueError):
            return None


#: Said when the room drops; the browser says the same.
DROPPED = "Disconnected. Nothing you play counts until you reconnect."
#: Added to the result of a game that ended while disconnected.
NOT_COUNTED = "Not counted: you're disconnected."


def you_text(event: str) -> str:
    """A table event of yours, said to you: "plays 3" is "You play 3"."""
    if event.startswith("has "):
        return "You have nothing to discard and pass"
    verb, _, rest = event.partition(" ")
    return f"You {verb[:-1] if verb.endswith('s') else verb} {rest}".rstrip()


@dataclass
class Result:
    table: int
    won: bool
    dominant: bool
    stock_left: int
    turns: int  # yours, not every seat's
    winner: str | None
    forfeited: bool = False
    #: Who sent the DeathLink that forfeited the game, if one did.
    death_from: str | None = None
    #: False for a game that ended while disconnected: the client sets it.
    counted: bool = True

    @property
    def called(self) -> bool:
        """Nobody could finish: not a loss, and no DeathLink."""
        return not self.won and self.winner is None and not self.forfeited

    @property
    def lost(self) -> bool:
        return not self.won and not self.called

    def __str__(self) -> str:
        if not self.counted:
            text = str(replace(self, counted=True))
            for claim in (" It counts as a loss.", " It doesn't count as a loss."):
                text = text.replace(claim, "")
            return f"{text} {NOT_COUNTED}"
        if self.won:
            extra = (" -- dominant! Every opponent still held at least a third of their stockpile."
                     if self.dominant else ".")
            turns = "turn" if self.turns == 1 else "turns"
            return f"You won at Table {self.table} in {self.turns} {turns}{extra}"
        if self.winner:
            cards = "card" if self.stock_left == 1 else "cards"
            return (f"{self.winner} won Table {self.table}; you had {self.stock_left} "
                    f"stockpile {cards} left.")
        if self.forfeited and self.death_from:
            return f"You lost Table {self.table} to a DeathLink from {self.death_from}."
        if self.forfeited:
            return f"You forfeited Table {self.table}. It counts as a loss."
        return (f"Table {self.table}: nobody could finish, so the game was called. "
                "It doesn't count as a loss.")


_ID_TO_LOCATION_NAME = {i: name for name, i in LOCATION_NAME_TO_ID.items()}


def checks_text(ids: list[int]) -> str:
    """"Check sent: Table 1 - Won.", naming three at most. The browser's
    checksText says the same."""
    names = [_ID_TO_LOCATION_NAME[i] for i in ids]
    more = f" and {len(names) - 2} more" if len(names) > 3 else ""
    what = "Check" if len(names) == 1 else f"{len(names)} checks"
    return f"{what} sent: {', '.join(names[:2] if more else names)}{more}."


def turn_summary(table: Table, start: int) -> str:
    """What each seat did from event `start` on, one sentence each: "CPU 1
    played 3 cards (1 from the stockpile), then discarded 8." Yours only if it
    came first (Auto turn). The browser's turnSummary says the same."""
    per: dict[int, dict] = {}
    for e in table.events[start:]:
        if e.seat < 0 or (e.seat == HUMAN and per and list(per) != [HUMAN]):
            continue
        s = per.setdefault(e.seat, {"plays": 0, "stock": 0, "end": ""})
        if e.text.startswith("plays the last"):
            s["end"] = "won"
        elif e.text.startswith("plays "):
            s["plays"] += 1
            s["stock"] += "from the stockpile" in e.text
        elif e.text.startswith("discards "):
            s["end"] = f"discarded {e.text.split()[1]}"
        elif "passes" in e.text:
            s["end"] = "passed"
    lines = []
    for seat, s in per.items():
        parts = []
        if s["plays"]:
            parts.append(f"played {_cards(s['plays'])}"
                         + (f" ({s['stock']} from the stockpile)" if s["stock"] else ""))
        if s["end"]:
            parts.append(s["end"])
        what = (" and " if s["end"] == "won" else ", then ").join(parts) or "did nothing"
        lines.append(f"{'You' if seat == HUMAN else table.seats[seat].name} {what}.")
    return " ".join(lines)


def _cards(n: int) -> str:
    return f"{n} card" if n == 1 else f"{n} cards"


def changed_piles(table: Table, start: int) -> set[tuple]:
    """The piles opponents changed from event `start` on: ("build", 0) or
    ("discard", 1, 2), a seat and its pile."""
    out: set[tuple] = set()
    for e in table.events[start:]:
        if e.seat <= HUMAN:
            continue
        if " onto build pile " in e.text:
            out.add(("build", int(e.text[-1]) - 1))
        elif e.text.startswith("discards "):
            out.add(("discard", e.seat, int(e.text[-1]) - 1))
    return out


class BoSession:
    def __init__(self, slot_data: dict | None = None, rng: random.Random | None = None) -> None:
        slot_data = slot_data or {}
        self.goal = int(slot_data.get("goal", GOAL_TABLE_TEN))
        self.games_to_win = int(slot_data.get("games_to_win", 10))
        self.tiers = TIERS[: int(slot_data.get("checks_per_table", 2))]
        self.store_slots = int(slot_data.get("store_slots", 0))
        self.death_link = bool(slot_data.get("death_link", 0))
        self.rng = rng or random.Random()

        self.counts: dict[str, int] = {}
        self.stats = Stats()
        self.table: Table | None = None
        self.table_number: int | None = None
        self.levels: list[str] = []
        self.last_result: Result | None = None
        #: Locations already reported, so a check is never queued twice.
        self.reported: set[int] = set()
        self._undo: list[tuple[Table, int, bool]] = []
        #: What happened since your last turn, and the piles opponents changed.
        self.recap = ""
        self.changed: set[tuple] = set()
        self.mulligan_open = False
        self.auto_stock = False
        self.trap_notes: list[str] = []
        #: The discard pile a Locked Discard took this game, if it did. The
        #: others you lack are not locked, only not opened yet.
        self.locked_pile: int | None = None
        #: Set by forfeit(): who sent the DeathLink that ended the game, if any.
        self._death_from: str | None = None
        #: Bumps per game so the client can tell a new log from an undone one.
        self.game_id = 0

    # -- items -------------------------------------------------------------
    def set_items(self, names: list[str]) -> None:
        counts: dict[str, int] = {}
        for name in names:
            counts[name] = counts.get(name, 0) + 1
        self.counts = counts
        self._sync_reserve()

    def count(self, name: str) -> int:
        return self.counts.get(name, 0)

    @property
    def unlocked_tables(self) -> set[int]:
        return {t for t in range(1, TABLE_COUNT + 1) if self.count(TABLE_UNLOCK.format(t))}

    @property
    def discard_piles(self) -> int:
        return min(4, BASE_DISCARD_PILES + self.count(DISCARD_PILE))

    @property
    def hand_size(self) -> int:
        return BASE_HAND_SIZE + min(2, self.count(HAND_SIZE))

    @property
    def bonus_wilds(self) -> int:
        return min(4, self.count(BO_CARD))

    def stock_size(self, table: int) -> int:
        return max(MIN_STOCK, TABLES[table].stock - SHRINK_STEP * min(3, self.count(STOCK_SHRINK)))

    def pending(self, name: str) -> int:
        """Traps and fillers received but not yet spent."""
        used = self.stats.traps_used.get(name, 0) + self.stats.fillers_used.get(name, 0)
        return max(0, self.count(name) - used)

    @property
    def power(self) -> int:
        """Power as logic counts it: only BO_CARD_POWER_CAP Bo Cards count."""
        return (sum(self.count(n) for n in (DISCARD_PILE, HAND_SIZE, STOCK_SHRINK))
                + min(BO_CARD_POWER_CAP, self.count(BO_CARD)))

    # -- store -------------------------------------------------------------
    @property
    def points(self) -> int:
        return self.count(AP_POINT)

    @property
    def points_left(self) -> int:
        return self.points - sum(STORE_PRICES[s - 1] for s in self.stats.bought)

    def opened_text(self, points_before: int) -> str:
        """Which store slots the newest AP Points opened, to say with them."""
        slots = [str(n) for n in range(1, self.store_slots + 1)
                 if points_before < store_gate(n) <= self.points]
        if not slots:
            return ""
        names = " and ".join([", ".join(slots[:-1]), slots[-1]] if len(slots) > 1 else slots)
        return f" Store slot{'s' if len(slots) > 1 else ''} {names} {'are' if len(slots) > 1 else 'is'} open."

    def can_buy(self, slot: int) -> str | None:
        if not 1 <= slot <= self.store_slots:
            return f"There is no store slot {slot}."
        if slot in self.stats.bought:
            return "Already bought."
        if self.points < store_gate(slot):
            points = "AP Point" if store_gate(slot) == 1 else "AP Points"
            return f"Opens once you have received {store_gate(slot)} {points}."
        if self.points_left < STORE_PRICES[slot - 1]:
            return f"Costs {STORE_PRICES[slot - 1]}; you have {self.points_left} unspent."
        return None

    def buy(self, slot: int) -> int:
        refusal = self.can_buy(slot)
        if refusal:
            raise RuntimeError(refusal)
        self.stats.bought.add(slot)
        return LOCATION_NAME_TO_ID[store_location_name(slot)]

    # -- a game ------------------------------------------------------------
    def can_play(self, table: int) -> str | None:
        if table not in TABLES:
            return f"Pick a table from 1 to {TABLE_COUNT}."
        if table not in self.unlocked_tables:
            return f"Table {table} is not unlocked yet."
        if self.table is not None and self.table.state is State.PLAYING:
            return "Finish (or /forfeit) the current game first."
        return None

    def start(self, table: int) -> Table:
        refusal = self.can_play(table)
        if refusal:
            raise ValueError(refusal)
        spec = TABLES[table]
        notes = []

        stock = self.stock_size(table)
        if self.pending(STACKED_STOCK):
            self._spend_trap(STACKED_STOCK)
            stock += STACK_STEP
            notes.append(f"Stacked Stockpile: +{STACK_STEP} cards on your stockpile")
        slots = self.discard_piles
        self.locked_pile = None
        if self.pending(LOCKED_DISCARD) and slots > 1:
            self._spend_trap(LOCKED_DISCARD)
            slots -= 1
            self.locked_pile = slots
            notes.append("Locked Discard: one of your discard piles is locked this game")
        rival = 0
        if self.pending(RIVAL_WILD):
            self._spend_trap(RIVAL_WILD)
            rival = 1
            notes.append("Rival Wild: every opponent starts with a wild")

        seats = [Seat("You", [], hand_size=self.hand_size, discard_slots=slots)]
        seats += [Seat(f"CPU {i + 1}", []) for i in range(len(spec.opponents))]
        bonus = {HUMAN: self.bonus_wilds}
        bonus.update({i: rival for i in range(1, len(seats))})
        self.table = Table.deal(self.rng, seats, [stock] + [spec.stock] * len(spec.opponents),
                                bonus_wilds=bonus)
        self.table_number = table
        self.game_id += 1
        self.levels = ["hard", *spec.opponents]
        self.last_result = None
        self.recap, self.changed = "", set()
        self._undo = []
        self.mulligan_open = True
        self.trap_notes = notes
        self._death_from = None
        self._sync_reserve()
        return self.table

    def _sync_reserve(self) -> None:
        """Tell the table about an unspent Spare Wild: a seat holding one can
        always play, so the game is not called before you get to use it."""
        if self.table is not None:
            spare = self.pending(SPARE_WILD)
            self.table.reserved_wilds = {HUMAN: spare} if spare else {}

    def _spend_trap(self, name: str) -> None:
        self.stats.traps_used[name] = self.stats.traps_used.get(name, 0) + 1

    def _spend_filler(self, name: str) -> None:
        self.stats.fillers_used[name] = self.stats.fillers_used.get(name, 0) + 1

    @property
    def my_turn(self) -> bool:
        t = self.table
        return t is not None and t.state is State.PLAYING and t.current == HUMAN

    @property
    def turn_number(self) -> int:
        """Which of your turns this is, or was: table.turns counts every
        seat's. You always go first."""
        return self.table.turns // len(self.table.seats) + 1

    def require_turn(self) -> Table:
        if self.table is None or self.table.state is not State.PLAYING:
            raise RuntimeError("No game in progress. Start one with /play <table>.")
        if self.table.current != HUMAN:
            raise RuntimeError("It is not your turn.")
        return self.table

    def _snapshot(self) -> None:
        self._undo.append((copy.deepcopy(self.table), self.table.refills, self.mulligan_open))

    @property
    def can_undo(self) -> bool:
        return bool(self._undo) and self.my_turn and self._undo[-1][1] == self.table.refills

    def undo(self) -> None:
        if not self.can_undo:
            raise RuntimeError(
                "Nothing to undo. Undo can't go back past a stockpile play, "
                "newly drawn cards or a discard.")
        # The first move taken back: the hand is as dealt, so a Mulligan is allowed again.
        self.table, _, self.mulligan_open = self._undo.pop()

    def play(self, source, build: int) -> None:
        table = self.require_turn()
        self._snapshot()
        refills = table.refills
        try:
            table.play(source, build)
        except RuntimeError:
            self._undo.pop()
            raise
        self.mulligan_open = False
        self.changed = set()  # you moved on
        if table.refills != refills or source[0] == "stock":
            self._undo = []  # new cards were seen
        self._after_human_action()

    def discard(self, hand_index: int, pile: int) -> None:
        table = self.require_turn()
        self._sync_reserve()
        table.discard(hand_index, pile)
        self._undo = []
        self.mulligan_open = False
        self.run_opponents(len(table.events))

    def run_opponents(self, since: int) -> None:
        """Play the opponents' turns, and tell of everything after event `since`."""
        table = self.table
        self._sync_reserve()
        ai.autoplay(table, self.levels, until_seat=HUMAN)
        self.recap, self.changed = turn_summary(table, since), changed_piles(table, since)
        auto = self._after_human_action()
        if auto:
            self.recap += f" Auto-stock played {_cards(auto)}."

    def _after_human_action(self) -> int:
        """Auto-stock, if it is on. Returns how many cards it played."""
        played = 0
        table = self.table
        if self.auto_stock and table.state is State.PLAYING and table.current == HUMAN:
            # QoL: the stockpile card is the whole game, so a natural that
            # fits goes up by itself. Wilds on the stockpile still wait for you.
            seat = table.seat
            while table.state is State.PLAYING and seat.stock_top not in (None, WILD):
                fit = [b for b in range(4) if table.fits(seat.stock_top, b)]
                if not fit:
                    break
                self._undo = []
                table.play(("stock", 0), fit[0])
                played += 1
        return played

    def auto_turn(self) -> None:
        table = self.require_turn()
        self._undo = []
        self._sync_reserve()
        since = len(table.events)
        ai.take_turn(table, "hard")
        self.mulligan_open = False
        self.run_opponents(since)

    def auto_game(self) -> None:
        self.require_turn()
        self._undo = []
        self._sync_reserve()
        ai.autoplay(self.table, self.levels)
        self.recap, self.changed = "", set()

    def hint(self) -> str:
        table = self.require_turn()
        plan = ai.best_plan(table, "hard")
        if plan:
            kind, value, build = plan[0]
            what = (f"your {('W' if value == WILD else value)} from hand" if kind == "hand"
                    else "your stockpile card" if kind == "stock"
                    else f"the top of discard pile {value + 1}")
            reaches = " -- it opens up your stockpile" if plan[-1][0] == "stock" and kind != "stock" else ""
            return f"Play {what} onto build pile {build + 1}{reaches}."
        if not table.seat.hand:
            # The deck ran dry: choose_discard has nothing to pick, and
            # indexing the empty hand raised IndexError.
            instead = ("Use a Spare Wild (/wild), or Auto turn (/auto) to pass."
                       if self.pending(SPARE_WILD) else "Use Auto turn (/auto) to pass.")
            legal = table.legal_plays()
            if legal:
                (kind, value), build = legal[0]
                what = ("your stockpile card" if kind == "stock"
                        else f"the top of discard pile {value + 1}")
                return (f"Nothing worth playing (you could still play {what} onto build pile "
                        f"{build + 1}). {instead}")
            return f"You have no cards to discard and nothing to play. {instead}"
        i, p = ai.choose_discard(table, "hard")
        return (f"Nothing worth playing. Discard your {table.seat.hand[i] or 'W'} "
                f"onto discard pile {p + 1}.")

    def mulligan(self) -> None:
        table = self.require_turn()
        if not self.mulligan_open:
            raise RuntimeError("A Mulligan is only allowed before your first move.")
        if not self.pending(MULLIGAN):
            raise RuntimeError("You have no Mulligans.")
        seat = table.seat
        # Redeal to the size the hand was. Bo Cards are dealt on top of
        # hand_size, so refilling only to hand_size took them back out.
        size = len(seat.hand)
        keep_wilds = seat.hand.count(WILD)
        table.draw_pile[:0] = [c for c in seat.hand if c != WILD]
        seat.hand = [WILD] * keep_wilds
        table.rng.shuffle(table.draw_pile)
        seat.hand_size, normal = max(seat.hand_size, size), seat.hand_size
        try:
            table._refill(seat)
        finally:
            seat.hand_size = normal
        self._spend_filler(MULLIGAN)
        self.mulligan_open = False
        self._undo = []

    def spare_wild(self) -> None:
        table = self.require_turn()
        if not self.pending(SPARE_WILD):
            raise RuntimeError("You have no Spare Wilds.")
        table.seat.hand.append(WILD)
        self._spend_filler(SPARE_WILD)
        self._sync_reserve()
        self._undo = []

    def forfeit(self, death_from: str | None = None) -> None:
        """Give up the game: a loss. `death_from` names the player whose
        DeathLink forced it."""
        if self.table is None or self.table.state is not State.PLAYING:
            raise RuntimeError("No game in progress.")
        self.table.state = State.FORFEITED
        self.table.winner = None
        self._death_from = death_from
        if death_from is None:  # a DeathLink's result says whose it was
            self.table.events.append(Event(HUMAN, "forfeits"))

    @property
    def game_over(self) -> bool:
        return self.table is not None and self.table.state is not State.PLAYING

    def settle(self) -> Result | None:
        """Bank a finished game into the stats. Idempotent."""
        table = self.table
        if table is None or table.state is State.PLAYING or self.last_result is not None:
            return self.last_result
        me = table.seats[HUMAN]
        won = table.winner == HUMAN
        spec = TABLES[self.table_number]
        # Dominant: every opponent still holds at least a third of their stockpile.
        dominant = won and all(len(s.stock) * 3 >= spec.stock for s in table.seats[1:])
        forfeited = table.state is State.FORFEITED
        called = not won and table.winner is None and not forfeited
        if not called:
            # A called game is not a loss, so it is not a game played either:
            # "won 3/4" would call it one.
            self.stats.games_played += 1
        self.stats.stock_played += me.stock_played
        self.stats.piles += me.piles_completed
        if me.piles_completed:
            self.stats.tables_piled.add(self.table_number)
        if won:
            self.stats.games_won += 1
            self.stats.tables_won.add(self.table_number)
        if dominant:
            self.stats.tables_dominant.add(self.table_number)
        self.last_result = Result(
            self.table_number, won, dominant, len(me.stock), self.turn_number,
            table.seats[table.winner].name if table.winner is not None else None,
            forfeited, self._death_from if forfeited else None)
        entry = {"table": self.table_number, "won": won, "dominant": dominant,
                 "left": len(me.stock)}
        if called:
            entry["called"] = True
        self.stats.history.append(entry)
        self._undo = []
        return self.last_result

    # -- checks ------------------------------------------------------------
    def tiers_done(self, table: int) -> list[str]:
        """The checks you have done at a table, of those this seed has."""
        st = self.stats
        have = zip(TIERS, (st.tables_piled, st.tables_won, st.tables_dominant))
        return [tier for tier, tables in have if tier in self.tiers and table in tables]

    def _live(self) -> tuple[int, int]:
        """Stockpile cards and piles this game, not yet banked."""
        if self.table is None or self.last_result is not None:
            return 0, 0
        me = self.table.seats[HUMAN]
        return me.stock_played, me.piles_completed

    def earned(self) -> set[int]:
        """Every location the player has earned so far."""
        names: list[str] = []
        live_stock, live_piles = self._live()
        stock = self.stats.stock_played + live_stock
        piles = self.stats.piles + live_piles
        names += [games_won_name(n) for n in GAMES_WON_MILESTONES if self.stats.games_won >= n]
        names += [stock_played_name(n) for n in STOCK_PLAYED_MILESTONES if stock >= n]
        names += [piles_name(n) for n in PILES_MILESTONES if piles >= n]
        piled = set(self.stats.tables_piled)
        if live_piles:
            piled.add(self.table_number)
        names += [table_location_name(t, "Pile Completed") for t in piled]
        names += [table_location_name(t, "Won") for t in self.stats.tables_won]
        names += [table_location_name(t, "Dominant") for t in self.stats.tables_dominant]
        names += [store_location_name(s) for s in self.stats.bought]
        valid = {table_location_name(t, tier) for t in range(1, TABLE_COUNT + 1) for tier in self.tiers}
        return {LOCATION_NAME_TO_ID[n] for n in names
                if not n.startswith("Table ") or n in valid}

    def new_checks(self) -> list[int]:
        fresh = sorted(self.earned() - self.reported)
        self.reported.update(fresh)
        return fresh

    @property
    def goal_met(self) -> bool:
        if self.goal == GOAL_TABLE_TEN:
            return 10 in self.stats.tables_won
        if self.goal == GOAL_ALL_TABLES:
            return len(self.stats.tables_won) == TABLE_COUNT
        return self.stats.games_won >= self.games_to_win

    @property
    def goal_text(self) -> str:
        if self.goal == GOAL_TABLE_TEN:
            return "Goal: win at Table 10"
        if self.goal == GOAL_ALL_TABLES:
            return f"Goal: win at every table ({len(self.stats.tables_won)}/{TABLE_COUNT})"
        return f"Goal: win {self.games_to_win} games ({self.stats.games_won}/{self.games_to_win})"
