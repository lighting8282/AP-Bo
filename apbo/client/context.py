"""Archipelago client for AP_Bo.

Every action is a command, and the GUI tab only ever calls commands, so typed
play and clicked play are the same code path. Commands are synchronous while
sending is async: checks are queued here and drained by bo_loop.
"""

from __future__ import annotations

import asyncio
import random
from typing import Any

from CommonClient import ClientCommandProcessor, CommonContext, logger, server_loop
from NetUtils import ClientStatus
from websockets.exceptions import ConnectionClosed

from ..data import (
    AP_POINT, GAME_NAME, MULLIGAN, SPARE_WILD, STOCK_SHRINK, STORE_PRICES, TABLE_COUNT, TIERS, store_gate,
)
from ..game.cards import card_name
from ..game.engine import BUILD_PILES, State
from ..game.tables import TABLES
from .session import DROPPED, HUMAN, BoSession, checks_text, you_text


def parse_source(text: str):
    """h3 = hand card 3, s = stockpile, d2 = discard pile 2 (all 1-based)."""
    text = text.lower().strip()
    if text in ("s", "stock"):
        return ("stock", 0)
    if text[:1] in ("h", "d") and text[1:].isdigit():
        return ("hand" if text[0] == "h" else "discard", int(text[1:]) - 1)
    raise ValueError(f"'{text}' is not a source -- use h1, h2 ... for a hand card, s, or d1-d4")


def points_text(n: int) -> str:
    return f"{n} point" if n == 1 else f"{n} points"


def describe_table(session: BoSession) -> list[str]:
    t = session.table
    lines = []
    builds = "  ".join(
        f"[{b + 1}] {card_name(t.builds[b][-1]) if t.builds[b] else '--'}"
        f"(needs {t.needed(b)})" for b in range(BUILD_PILES))
    lines.append(f"build piles: {builds}")
    for i, seat in enumerate(t.seats):
        piles = " ".join(
            ("x" if p >= seat.discard_slots else card_name(seat.discard_top(p)))
            for p in range(4))
        who = ">" if i == t.current and t.state is State.PLAYING else " "
        lines.append(f"{who}{seat.name:<6} stock {card_name(seat.stock_top)} "
                     f"({len(seat.stock)} left)  discards {piles}")
    me = t.seats[HUMAN]
    hand = "  ".join(f"h{i + 1}:{card_name(c)}" for i, c in enumerate(me.hand))
    lines.append(f"your hand: {hand}")
    return lines


class BoCommandProcessor(ClientCommandProcessor):
    ctx: BoContext

    def _try(self, fn, *args) -> bool:
        try:
            fn(*args)
        except (RuntimeError, ValueError) as e:
            self.ctx.notify(str(e))  # in the AP Bo tab too: that is where you clicked
            return False
        finally:
            self.ctx.after_action()
        return True

    def _cmd_tables(self) -> None:
        """List the tables and what you have done at each."""
        s = self.ctx.session
        for n, spec in TABLES.items():
            mark = "open" if n in s.unlocked_tables else " -- "
            done = ", ".join(s.tiers_done(n))
            self.output(f"  {mark}  Table {n:>2}: {spec.description}" + (f"  (done: {done})" if done else ""))

    def _cmd_play(self, table: str) -> None:
        """Sit down at a table. Usage: /play 3"""
        try:
            number = int(table)
        except ValueError:
            self.output(f"Give a table number from 1 to {TABLE_COUNT}.")
            return
        s = self.ctx.session

        def sit(n: int) -> None:
            s.start(n)
            # As the browser does: a natural stockpile top that fits goes
            # up at the deal, not after your first move.
            auto = s._after_human_action()
            s.recap = f"Auto-stock played {auto} {'card' if auto == 1 else 'cards'}." if auto else ""

        if self._try(sit, number):
            self.output(f"Table {number}: {TABLES[number].description}")
            for note in s.trap_notes:
                self.ctx.notify(f"Trap: {note}")
            self._cmd_show()

    def _cmd_show(self) -> None:
        """Show the build piles, every stockpile and discard pile, and your hand."""
        if self.ctx.session.table is None:
            self.output("No game yet. /tables, then /play <n>.")
            return
        for line in describe_table(self.ctx.session):
            self.output(line)

    def _cmd_p(self, source: str, build: str) -> None:
        """Play onto a build pile. Usage: /p h2 3  (s = stockpile, d1 = discard 1)"""
        try:
            src, b = parse_source(source), int(build) - 1
        except ValueError as e:
            self.output(str(e))
            return
        if self._try(self.ctx.session.play, src, b):
            self._cmd_show()

    def _cmd_discard(self, hand: str, pile: str) -> None:
        """Discard a hand card to end your turn. Usage: /discard 4 1"""
        try:
            h, p = int(hand) - 1, int(pile) - 1
        except ValueError:
            self.output("Usage: /discard <hand position> <pile>")
            return
        if self._try(self.ctx.session.discard, h, p):
            self.ctx.report_events()
            if not self.ctx.session.game_over:
                self._cmd_show()

    def _cmd_undo(self) -> None:
        """Take back your last play (never past a stockpile play, newly drawn cards or a discard)."""
        if self._try(self.ctx.session.undo):
            self.ctx.notify("You take back your last play.")
            self._cmd_show()

    def _cmd_hint(self) -> None:
        """Suggest a move."""
        try:
            self.output(self.ctx.session.hint())
        except RuntimeError as e:
            self.output(str(e))

    def _cmd_auto(self) -> None:
        """Let the computer play your current turn."""
        if self._try(self.ctx.session.auto_turn):
            self.ctx.report_events()
            if not self.ctx.session.game_over:
                self._cmd_show()

    def _cmd_autogame(self) -> None:
        """Let the computer play the rest of the game for you."""
        if self._try(self.ctx.session.auto_game):
            self.ctx.report_events(quiet=True)

    def _cmd_autostock(self) -> None:
        """Toggle playing your stockpile card automatically when it fits."""
        s = self.ctx.session
        s.auto_stock = not s.auto_stock
        self.output(f"Auto-stock: {'on' if s.auto_stock else 'off'}")
        if s.auto_stock and s.my_turn:
            # Switched on mid-turn: play what already fits, as the browser does.
            self._try(s._after_human_action)
            self.ctx.report_events()

    def _cmd_mulligan(self) -> None:
        """Spend a Mulligan: redraw your opening hand."""
        if self._try(self.ctx.session.mulligan):
            self.ctx.notify("You redraw your hand.")
            self._cmd_show()

    def _cmd_wild(self) -> None:
        """Spend a Spare Wild: add a wild to your hand right now."""
        if self._try(self.ctx.session.spare_wild):
            self.ctx.notify("You add a wild to your hand.")
            self._cmd_show()

    def _cmd_forfeit(self) -> None:
        """Give up the current game (a loss while you're connected)."""
        self._try(self.ctx.session.forfeit)

    def _cmd_status(self) -> None:
        """Your items, consumables and progress."""
        s = self.ctx.session
        self.output(s.goal_text)
        self.output(f"Discard piles {s.discard_piles} | Hand size {s.hand_size} | "
                    f"Bo Cards {s.bonus_wilds} | Stockpile Shrinks {s.count(STOCK_SHRINK)} | "
                    f"Power {s.power}")
        self.output(f"Mulligans {s.pending(MULLIGAN)} | Spare Wilds {s.pending(SPARE_WILD)}")
        st = s.stats
        self.output(f"Games {st.games_played} played, {st.games_won} won | "
                    f"Stockpile cards {st.stock_played} | Build piles {st.piles}")

    def _cmd_store(self) -> None:
        """List the store slots."""
        s = self.ctx.session
        if not s.store_slots:
            self.output("This seed has no store.")
            return
        self.output(f"AP Points: {s.points_left} unspent of {s.points} received")
        for slot in range(1, s.store_slots + 1):
            refusal = None if slot in s.stats.bought else s.can_buy(slot)
            mark = "Bought" if slot in s.stats.bought else ("Closed" if refusal else "Open  ")
            self.output(f"  {mark}  Slot {slot}: {points_text(STORE_PRICES[slot - 1])}, "
                        f"opens at {store_gate(slot)} received" + (f"  ({refusal})" if refusal else ""))

    def _cmd_buy(self, slot: str) -> None:
        """Buy a store slot. Usage: /buy 2"""
        try:
            n = int(slot)
        except ValueError:
            self.output("Usage: /buy <slot>")
            return
        if self.ctx.disconnected:
            self.ctx.notify("Reconnect to buy: nothing counts while you're disconnected.")
            return
        if self._try(self.ctx.session.buy, n):
            self.ctx.notify(f"Bought store slot {n}.")


class BoContext(CommonContext):
    game = GAME_NAME
    items_handling = 0b111
    command_processor = BoCommandProcessor

    def __init__(self, server_address: str | None = None, password: str | None = None) -> None:
        super().__init__(server_address, password)
        self.session = BoSession(rng=random.Random())
        self.pending_locations: list[int] = []
        self.goal_sent = False
        self.restore_state = "needed"
        self.save_pending = False
        self.death_link_pending = False
        self.tags_pending = False
        self._event_cursor = 0
        self.session_ready = False
        self._event_game = -1
        #: The GUI's own feed of table events; it reads and trims this.
        self.feed: list[str] = []
        #: News for the AP Bo tab's status line (refusals, traps, results,
        #: unlocks, the goal). The tab clears it when you act again.
        self.notices: list[str] = []
        #: The room's seed, from RoomInfo, and which (seed, team, slot) the
        #: queues below were filled for -- so a /connect to another slot
        #: does not send it the last slot's checks or death.
        self._room_seed: str | None = None
        self._queued_for: tuple | None = None
        #: The goal was already met when you connected: old news.
        self._goal_known = False
        # The traps, fillers and points spent as of the last save.
        self._spent_saved: tuple | None = None

    def notify(self, text: str) -> None:
        """Say something in the console, the AP Bo tab's status line and its log."""
        logger.info(text)
        self.notices.append(text)
        del self.notices[:-3]
        self.feed.append(text)
        del self.feed[:-200]

    @property
    def save_key(self) -> str:
        return f"apbo_game_{self.team}_{self.slot}"

    def reset_server_state(self) -> None:
        """Forget the last room, including that its goal was reached.

        CommonClient sends CLIENT_GOAL on every Connected while
        `finished_game` is set and never clears it, so after a goal a
        /connect to another slot reported that slot complete on arrival. A
        reconnect to the same slot loses nothing: the loop re-sends the goal
        once the restored stats say it is met.
        """
        super().reset_server_state()
        self.finished_game = False

    @property
    def disconnected(self) -> bool:
        """You were in a room, and now you are not."""
        return self._queued_for is not None and not self.logged_in

    async def connection_closed(self) -> None:
        was_in_room = self.slot is not None and self.session_ready
        # Not sent in time: a death that arrives late ends other players'
        # games for a loss the reconnect has already forgotten.
        self.death_link_pending = False
        await super().connection_closed()
        if was_in_room:
            self.notify(DROPPED)

    async def disconnect(self, *args, **kwargs) -> None:
        if self.logged_in:  # /disconnect: connection_closed can no longer tell
            self.notify(DROPPED)
        self.session_ready = False
        await super().disconnect(*args, **kwargs)

    async def server_auth(self, password_requested: bool = False) -> None:
        if password_requested and not self.password:
            await super().server_auth(password_requested)
        await self.get_username()
        await self.send_connect(game=self.game)

    def on_package(self, cmd: str, args: dict[str, Any]) -> None:
        if cmd == "RoomInfo":
            self._room_seed = args.get("seed_name")
        elif cmd == "Connected":
            identity = (self._room_seed, self.team, self.slot)
            if self._queued_for is not None and identity != self._queued_for:
                # Earned on another slot: its IDs mean the same names here,
                # so sending them would check this slot's locations.
                self.pending_locations.clear()
                self.death_link_pending = False
                self.save_pending = False
            again = identity == self._queued_for
            in_game = (self.session.table is not None
                       and self.session.table.state is State.PLAYING)
            self._queued_for = identity
            auto_stock = self.session.auto_stock  # your choice, not the room's
            self.session = BoSession(args.get("slot_data", {}), random.Random())
            self.session.auto_stock = auto_stock
            # The new session numbers its games from 1 again, so the old
            # cursor would match game 1 and skip its opening moves.
            self._event_game, self._event_cursor = -1, 0
            self.session.reported = set(self.checked_locations)
            self.goal_sent = False
            self.restore_state = "needed"
            # Always, not only when this slot has DeathLink on: the tag
            # outlives the connection, so a slot without it has to take it
            # off again or it is sent the last slot's deaths.
            self.tags_pending = True
            self.session_ready = True
            self.sync_items()
            # CommonClient reconnects by itself, so without this the game on
            # the table vanished a few seconds after a short drop, under a
            # line that still said you were disconnected.
            self.notices.clear()
            news = ["Reconnected."] if again else []
            if in_game:
                news.append("The game you were playing was dropped.")
            if news:
                self.notify(" ".join(news))
            logger.info("Connected. /tables to see where you can sit, /play <n> to start.")
        elif cmd == "ReceivedItems":
            # Index 0 is the whole list again, sent on every connect: not news.
            self.sync_items(quiet=args.get("index") == 0)
        elif cmd == "Retrieved":
            from .session import Stats
            keys = args.get("keys", {})
            if self.save_key not in keys:
                return  # someone else's Get (CommonClient asks for its own keys)
            payload = keys[self.save_key]
            stats = Stats.from_payload(payload)
            if stats is not None:
                self.session.stats = stats
                games = "game" if stats.games_played == 1 else "games"
                logger.info(f"Restored {stats.games_played} {games}, {stats.games_won} won.")
            self._spent_saved = self._spent()
            self._goal_known = self.session.goal_met
            self.restore_state = "done"
            self.after_action()

    def sync_items(self, quiet: bool = False) -> None:
        names = [self.item_names.lookup_in_game(i.item, self.game) for i in self.items_received]
        before = self.session.unlocked_tables
        counts = dict(self.session.counts)
        self.session.set_items(names)
        for t in sorted(self.session.unlocked_tables - before):
            say = logger.info if quiet else self.notify
            say(f"Table {t} unlocked: {TABLES[t].description}")
        if quiet:
            return
        # Power items, traps and fillers too, as in the browser.
        for name, n in self.session.counts.items():
            fresh = n - counts.get(name, 0)
            if fresh > 0 and not name.startswith("Table "):
                opened = self.session.opened_text(counts.get(name, 0)) if name == AP_POINT else ""
                self.notify(f"Received: {name}{f' x{fresh}' if fresh > 1 else ''}.{opened}")

    def report_events(self, quiet: bool = False) -> None:
        """Read out what happened at the table since anyone last looked."""
        table = self.session.table
        if table is None:
            return
        if self.session.game_id != self._event_game:
            self._event_game, self._event_cursor = self.session.game_id, 0
        # An undo swaps in an older copy of the table whose log is shorter.
        self._event_cursor = min(self._event_cursor, len(table.events))
        fresh = table.events[self._event_cursor:]
        self._event_cursor = len(table.events)
        for e in fresh:
            if e.seat == HUMAN:
                line = you_text(e.text)
            else:
                who = "" if e.seat < 0 else table.seats[e.seat].name + " "
                line = f"{who}{e.text}"
            self.feed.append(line)
            if not quiet and e.seat != HUMAN:
                logger.info(line)
        del self.feed[:-200]

    def after_action(self) -> None:
        """Bank a finished game and queue whatever checks are now earned."""
        s = self.session
        if s.game_over and s.last_result is None:
            self.report_events(quiet=True)
            result = s.settle()
            result.counted = not self.disconnected
            self.notify(str(result))
            self.save_pending = True
            # A called game (nobody out) is not a loss and sends no death. Nor
            # does a loss while disconnected, as in the browser: the reconnect
            # throws that game away, and a death sent late would end the other
            # players' games for a loss that is no longer on record.
            if (result.lost and s.death_link and self.logged_in
                    and not getattr(self, "_killed", False)):
                self.death_link_pending = True
            self._killed = False
        if self.restore_state != "done":
            return  # stats are not trustworthy until the restore lands
        if not self.logged_in:
            # Only play while connected counts, as in the browser: the
            # reconnect reloads the saved stats, so a check earned now would
            # be sent for progress that is no longer on record.
            return
        new = s.new_checks()
        if new:
            self.pending_locations.extend(new)
            self.save_pending = True
            self.notify(checks_text(new))
        # A trap sprung at the deal, a Mulligan or a Spare Wild is spent now,
        # not when the game ends. The browser saves it at once; without this
        # a closed or reconnected client gave the item back.
        spent = self._spent()
        if spent != self._spent_saved:
            self._spent_saved = spent
            self.save_pending = True

    def _spent(self) -> tuple:
        stats = self.session.stats
        # `bought` too: a slot whose check was already collected sends no new
        # one, and so was never saved -- a reconnect gave the points back.
        return dict(stats.traps_used), dict(stats.fillers_used), set(stats.bought)

    def on_deathlink(self, data: dict[str, Any]) -> None:
        super().on_deathlink(data)
        s = self.session
        # The browser has the same guard. The tag can lag a slot switch, and
        # a slot with DeathLink off must never forfeit a game to one.
        if not s.death_link:
            return
        source = data.get("source") or "another player"
        if s.table is None or s.table.state is not State.PLAYING:
            self.notify(f"DeathLink from {source}: no game in progress, nothing to lose.")
            return
        self._killed = True
        s.forfeit(death_from=source)
        self.after_action()

    @property
    def logged_in(self) -> bool:
        # Authenticated, not merely connected: the server ignores a Get
        # sent before Connected, and the restore would then never land.
        return bool(self.server and not self.server.socket.closed
                    and self.slot is not None and self.session_ready)

    async def bo_loop(self) -> None:
        """Send what is queued, ten times a second, for as long as the client
        runs. Nothing may end it early: it is started once, so an error here
        left a client that reconnected, said so, and never sent again."""
        last_error = ""
        while not self.exit_event.is_set():
            try:
                await self._send_pending()
                last_error = ""
            except ConnectionClosed:
                pass  # the line died mid-send; Connected starts over
            except Exception as e:
                if repr(e) != last_error:  # once, not ten times a second
                    last_error = repr(e)
                    logger.exception("AP Bo could not send to the room; trying again.")
            await asyncio.sleep(0.1)

    async def _send_pending(self) -> None:
        """One pass of bo_loop. A save or a check leaves its queue for good
        only once its send returns; a death that fails is not tried again."""
        connected = self.logged_in
        if connected and self.tags_pending:
            self.tags_pending = False
            await self.update_death_link(self.session.death_link)
        if connected and self.death_link_pending:
            self.death_link_pending = False
            await self.send_death(f"{self.player_names.get(self.slot, 'A player')} lost at AP Bo.")
        if connected and self.restore_state == "needed":
            self.restore_state = "requested"
            await self.send_msgs([{"cmd": "Get", "keys": [self.save_key]}])
        if connected and self.save_pending and self.restore_state == "done":
            self.save_pending = False
            try:
                await self.send_msgs([{
                    "cmd": "Set", "key": self.save_key, "default": {}, "want_reply": False,
                    "operations": [{"operation": "replace",
                                    "value": self.session.stats.to_payload()}],
                }])
            except Exception:
                self.save_pending = True
                raise
        # Asked again: the socket can close during the sends above, and
        # send_msgs then drops the checks without a word -- after they
        # had already left the queue.
        if self.logged_in and self.pending_locations:
            queued, self.pending_locations = self.pending_locations, []
            try:
                await self.check_locations(queued)
            except Exception:
                self.pending_locations = queued + self.pending_locations
                raise
        if connected and self.session.goal_met and not self.goal_sent:
            await self.send_msgs([{"cmd": "StatusUpdate", "status": ClientStatus.CLIENT_GOAL}])
            self.finished_game = True
            self.goal_sent = True
            if not self._goal_known:
                self.notify("Goal complete!")

    def make_gui(self):
        from .game_manager import BoManager
        return BoManager


async def main(args) -> None:
    from CommonClient import gui_enabled

    ctx = BoContext(args.connect, args.password)
    ctx.auth = args.name
    ctx.server_task = asyncio.create_task(server_loop(ctx), name="server loop")
    ctx.client_loop = asyncio.create_task(ctx.bo_loop(), name="bo loop")
    if gui_enabled:
        ctx.run_gui()
    ctx.run_cli()
    await ctx.exit_event.wait()
    await ctx.shutdown()
