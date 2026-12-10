"""The real client context, driven without a server: what it carries from
one connection to the next."""

import asyncio
import random
import unittest

# CommonClient runs ModuleUpdate at import time; see Archipelago's test/__init__.
import ModuleUpdate

ModuleUpdate.update_ran = True

from ..client.context import DROPPED, BoCommandProcessor, BoContext
from ..client.session import BoSession
from ..game.engine import State


class OpenSocket:
    closed = False

    async def close(self) -> None:
        self.closed = True


class OpenServer:
    def __init__(self) -> None:
        self.socket = OpenSocket()


def context() -> BoContext:
    ctx = BoContext(None, None)
    ctx.sent = []

    async def send_msgs(msgs):
        ctx.sent.extend(msgs)

    async def check_locations(locations):
        ctx.sent.append({"cmd": "LocationChecks", "locations": list(locations)})

    ctx.send_msgs = send_msgs
    ctx.check_locations = check_locations
    return ctx


def connect(ctx: BoContext, seed: str, slot: int, **slot_data) -> None:
    ctx.on_package("RoomInfo", {"seed_name": seed})
    ctx.team, ctx.slot = 0, slot
    ctx.on_package("Connected", {"slot_data": {"checks_per_table": 2, **slot_data}})


async def one_pass(ctx: BoContext) -> None:
    async def stop():
        await asyncio.sleep(0.05)
        ctx.exit_event.set()
    await asyncio.gather(ctx.bo_loop(), stop())
    ctx.exit_event.clear()


def seed_with_a_one_on_top() -> int:
    for seed in range(200):
        s = BoSession({}, random.Random(seed))
        s.set_items(["Table 1 Unlocked"])
        t = s.start(1)
        if t.current == 0 and t.seat.stock_top == 1:
            return seed
    raise AssertionError("no seed opens on a 1")


class TestAutoStockMatchesTheBrowser(unittest.IsolatedAsyncioTestCase):
    def sat_down(self, auto: bool):
        ctx = context()
        connect(ctx, "A", 1)
        ctx.session.set_items(["Table 1 Unlocked"])
        ctx.session.rng = random.Random(seed_with_a_one_on_top())
        ctx.session.auto_stock = auto
        processor = BoCommandProcessor(ctx)
        processor.output = lambda text: None
        processor._cmd_play("1")
        return ctx, processor

    async def test_a_fitting_top_goes_up_at_the_deal(self) -> None:
        ctx, _ = self.sat_down(auto=True)
        self.assertNotEqual(ctx.session.table.seat.stock_top, 1)

    async def test_switching_it_on_plays_what_fits(self) -> None:
        ctx, processor = self.sat_down(auto=False)
        self.assertEqual(ctx.session.table.seat.stock_top, 1)
        processor._cmd_autostock()
        self.assertNotEqual(ctx.session.table.seat.stock_top, 1)


class TestNothingCarriesToTheNextSlot(unittest.IsolatedAsyncioTestCase):
    async def test_a_goal_is_forgotten_with_the_room(self) -> None:
        # CommonClient sends CLIENT_GOAL on Connected while finished_game is
        # set, so the next slot connected to was marked complete on arrival.
        ctx = context()
        ctx.finished_game = True
        ctx.reset_server_state()
        self.assertFalse(ctx.finished_game)

    async def test_a_slot_without_deathlink_drops_the_tag(self) -> None:
        ctx = context()
        ctx.tags.add("DeathLink")
        connect(ctx, "A", 1, death_link=0)
        ctx.server = OpenServer()
        await one_pass(ctx)
        self.assertNotIn("DeathLink", ctx.tags)

    async def test_a_death_cannot_forfeit_a_game_without_deathlink(self) -> None:
        ctx = context()
        ctx.session = BoSession({"checks_per_table": 2, "death_link": 0}, random.Random(1))
        ctx.session.set_items(["Table 1 Unlocked"])
        table = ctx.session.start(1)
        ctx.on_deathlink({"source": "Someone", "time": 1.0})
        self.assertIs(table.state, State.PLAYING)

    async def test_another_slots_queue_is_not_sent_here(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.pending_locations = [12345]
        ctx.death_link_pending = True
        connect(ctx, "B", 1)
        self.assertEqual(ctx.pending_locations, [])
        self.assertFalse(ctx.death_link_pending)

    async def test_spending_a_filler_is_saved_at_once(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.server = OpenServer()
        ctx.on_package("Retrieved", {"keys": {ctx.save_key: None}})
        ctx.save_pending = False
        ctx.session.set_items(["Table 1 Unlocked", "Spare Wild"])
        ctx.session.start(1)
        ctx.session.spare_wild()
        ctx.after_action()
        self.assertTrue(ctx.save_pending)
        ctx.save_pending = False
        ctx.after_action()
        self.assertFalse(ctx.save_pending)

    async def test_checks_stay_queued_when_the_socket_closes_mid_pass(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.on_package("Retrieved", {"keys": {ctx.save_key: None}})
        ctx.server = OpenServer()
        sent = ctx.send_msgs

        async def send_and_drop(msgs):
            await sent(msgs)
            ctx.server.socket.closed = True  # the save went; then the line dropped

        ctx.send_msgs = send_and_drop
        ctx.tags_pending = False
        ctx.save_pending = True
        ctx.pending_locations = [12345]
        await one_pass(ctx)
        self.assertEqual(ctx.pending_locations, [12345])
        self.assertNotIn("LocationChecks", [m["cmd"] for m in ctx.sent])

    async def test_a_reconnect_reads_out_the_first_game_again(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.session.set_items(["Table 1 Unlocked"])
        ctx.session.start(1)
        ctx.session.auto_turn()
        ctx.report_events(quiet=True)
        connect(ctx, "A", 1)  # CommonClient reconnected
        ctx.session.set_items(["Table 1 Unlocked"])
        ctx.session.start(1)
        ctx.session.auto_turn()
        ctx.feed.clear()
        ctx.report_events(quiet=True)
        self.assertGreater(len(ctx.session.table.events), 0)
        self.assertEqual(len(ctx.feed), len(ctx.session.table.events))

    async def test_a_reconnect_to_the_same_slot_keeps_its_queue(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.pending_locations = [12345]
        connect(ctx, "A", 1)
        self.assertEqual(ctx.pending_locations, [12345])


class TestOnlyPlayWhileConnectedCounts(unittest.IsolatedAsyncioTestCase):
    """The browser never sent what was earned offline; the desktop queued it
    and sent it on reconnect, for progress the reconnect had thrown away."""

    def in_room(self) -> BoContext:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.server = OpenServer()
        ctx.on_package("Retrieved", {"keys": {ctx.save_key: None}})
        ctx.session.set_items(["Table 1 Unlocked"])
        return ctx

    async def test_a_check_earned_while_disconnected_is_not_queued(self) -> None:
        ctx = self.in_room()
        ctx.server.socket.closed = True
        ctx.session.stats.games_won = 1
        ctx.session.stats.tables_won.add(1)
        ctx.after_action()
        self.assertEqual(ctx.pending_locations, [])
        connect(ctx, "A", 1)  # the reconnect starts over from the saved stats
        ctx.server = OpenServer()
        ctx.on_package("Retrieved", {"keys": {ctx.save_key: None}})
        ctx.after_action()
        await one_pass(ctx)
        self.assertNotIn("LocationChecks", [m["cmd"] for m in ctx.sent])

    async def test_the_same_check_is_queued_while_connected(self) -> None:
        ctx = self.in_room()
        ctx.session.stats.games_won = 1
        ctx.after_action()
        self.assertEqual(len(ctx.pending_locations), 1)

    async def test_a_dropped_room_says_play_does_not_count(self) -> None:
        ctx = self.in_room()
        await ctx.connection_closed()
        self.assertIn(DROPPED, ctx.notices)

    async def test_closing_before_any_room_says_nothing(self) -> None:
        ctx = context()
        ctx.server = OpenServer()
        await ctx.connection_closed()
        self.assertEqual(ctx.notices, [])


class TestDeathLinkOnlyForALoss(unittest.IsolatedAsyncioTestCase):
    def playing(self) -> BoContext:
        ctx = context()
        connect(ctx, "A", 1, death_link=1)
        ctx.server = OpenServer()
        ctx.session.set_items(["Table 1 Unlocked"])
        ctx.session.start(1)
        return ctx

    async def test_a_loss_while_disconnected_sends_none_later(self) -> None:
        # The desktop queued it and sent it on reconnect, though the reconnect
        # discards that game; the browser never sent one.
        ctx = self.playing()
        ctx.server.socket.closed = True
        ctx.session.forfeit()
        ctx.after_action()
        self.assertFalse(ctx.death_link_pending)
        ctx.server.socket.closed = False
        await one_pass(ctx)
        self.assertNotIn("Bounce", [m["cmd"] for m in ctx.sent])

    async def test_a_called_game_sends_no_death(self) -> None:
        # Nobody out is not a loss: it used to kill everyone linked.
        ctx = self.playing()
        ctx.session.table.state = State.STALLED
        ctx.after_action()
        self.assertFalse(ctx.death_link_pending)
        self.assertIn("doesn't count as a loss", ctx.notices[-1])

    async def test_a_forfeit_sends_one(self) -> None:
        ctx = self.playing()
        ctx.session.forfeit()
        ctx.after_action()
        self.assertTrue(ctx.death_link_pending)
        self.assertEqual(ctx.notices[-1], "You forfeited Table 1. It counts as a loss.")

    async def test_a_death_received_is_reported_as_such_and_not_sent_back(self) -> None:
        ctx = self.playing()
        ctx.on_deathlink({"source": "Ada", "time": 1.0})
        self.assertFalse(ctx.death_link_pending)
        self.assertEqual(ctx.notices[-1], "You lost Table 1 to a DeathLink from Ada.")


class TestRefusalsReachTheTab(unittest.IsolatedAsyncioTestCase):
    async def test_a_refused_table_is_said_in_the_tab(self) -> None:
        # Clicking another table mid-game used to print only to the console.
        ctx = context()
        connect(ctx, "A", 1)
        ctx.session.set_items(["Table 1 Unlocked", "Table 2 Unlocked"])
        processor = BoCommandProcessor(ctx)
        processor.output = lambda text: None
        processor._cmd_play("1")
        ctx.notices.clear()
        processor._cmd_play("2")
        self.assertEqual(ctx.notices, ["Finish (or /forfeit) the current game first."])

