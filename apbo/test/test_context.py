"""The real client context, driven without a server: what it carries from
one connection to the next."""

import asyncio
import random
import unittest
from types import SimpleNamespace

from websockets.exceptions import ConnectionClosedError

# CommonClient runs ModuleUpdate at import time; see Archipelago's test/__init__.
import ModuleUpdate

ModuleUpdate.update_ran = True

from ..client.context import DROPPED, BoCommandProcessor, BoContext
from ..client.session import BoSession
from ..data import LOCATION_NAME_TO_ID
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


class TestADropMidSend(unittest.IsolatedAsyncioTestCase):
    """websockets raises when the line dies under a send. That ended the send
    loop for good: the client reconnected, said so, and never sent again."""

    async def test_the_loop_carries_on_after_the_reconnect(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.server = OpenServer()
        sent = ctx.send_msgs

        async def line_dies(_msgs):
            ctx.server.socket.closed = True
            raise ConnectionClosedError(None, None)

        ctx.send_msgs = line_dies
        loop = asyncio.create_task(ctx.bo_loop())
        await asyncio.sleep(0.15)
        self.assertFalse(loop.done())
        ctx.send_msgs = sent
        connect(ctx, "A", 1)
        ctx.server = OpenServer()
        await asyncio.sleep(0.25)
        ctx.exit_event.set()
        await loop
        self.assertIn("Get", [m["cmd"] for m in ctx.sent])

    async def test_a_save_and_a_check_that_failed_are_sent_later(self) -> None:
        for broken in ("send_msgs", "check_locations"):
            with self.subTest(broken):
                ctx = context()
                connect(ctx, "A", 1)
                ctx.server = OpenServer()
                ctx.on_package("Retrieved", {"keys": {ctx.save_key: None}})
                ctx.tags_pending = False
                ctx.save_pending = True
                ctx.pending_locations = [12345]
                works = getattr(ctx, broken)

                async def line_dies(_arg):
                    raise ConnectionClosedError(None, None)

                setattr(ctx, broken, line_dies)
                await one_pass(ctx)
                self.assertEqual(ctx.pending_locations, [12345])
                self.assertEqual(ctx.save_pending, broken == "send_msgs")
                setattr(ctx, broken, works)
                await one_pass(ctx)
                self.assertEqual([m["cmd"] for m in ctx.sent], ["Set", "LocationChecks"])

    async def test_a_death_that_failed_is_not_sent_late(self) -> None:
        ctx = context()
        connect(ctx, "A", 1, death_link=1)
        ctx.server = OpenServer()
        ctx.tags_pending = False
        ctx.death_link_pending = True

        async def line_dies(_text):
            raise ConnectionClosedError(None, None)

        ctx.send_death = line_dies
        await one_pass(ctx)
        self.assertFalse(ctx.death_link_pending)


class TestAReconnectSaysWhatItDid(unittest.IsolatedAsyncioTestCase):
    def play(self) -> BoContext:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.server = OpenServer()
        ctx.session.set_items(["Table 1 Unlocked"])
        return ctx

    async def test_a_dropped_game_is_named_and_the_old_warning_goes(self) -> None:
        ctx = self.play()
        ctx.session.start(1)
        await ctx.connection_closed()
        self.assertEqual(ctx.notices, [DROPPED])
        connect(ctx, "A", 1)
        self.assertEqual(ctx.notices, ["Reconnected. The game you were playing was dropped."])

    async def test_no_game_was_dropped_between_games(self) -> None:
        ctx = self.play()
        await ctx.connection_closed()
        connect(ctx, "A", 1)
        self.assertEqual(ctx.notices, ["Reconnected."])

    async def test_a_first_connect_says_nothing(self) -> None:
        self.assertEqual(self.play().notices, [])

    async def test_the_items_sent_again_do_not_push_it_out(self) -> None:
        ctx = self.play()
        names = [f"Table {n} Unlocked" for n in range(1, 6)]
        ctx.item_names = SimpleNamespace(lookup_in_game=lambda item, _game: names[item])
        ctx.items_received = [SimpleNamespace(item=i) for i in range(4)]
        ctx.on_package("ReceivedItems", {"index": 0})
        self.assertEqual(ctx.notices, [])
        ctx.items_received.append(SimpleNamespace(item=4))
        ctx.on_package("ReceivedItems", {"index": 4})
        self.assertEqual(len(ctx.notices), 1)
        self.assertIn("Table 5 unlocked", ctx.notices[0])

    async def test_other_items_are_news_too(self) -> None:
        ctx = self.play()
        names = ["Table 1 Unlocked", "Bo Card", "AP Point", "Rival Wild"]
        ctx.item_names = SimpleNamespace(lookup_in_game=lambda item, _game: names[item])
        ctx.items_received = [SimpleNamespace(item=i) for i in (0, 1)]
        ctx.on_package("ReceivedItems", {"index": 0})
        self.assertEqual(ctx.notices, [])
        ctx.items_received += [SimpleNamespace(item=i) for i in (1, 1, 2, 3)]
        ctx.on_package("ReceivedItems", {"index": 2})
        self.assertEqual(ctx.notices, ["Received: Bo Card x2.", "Received: AP Point.", "Received: Rival Wild."])

    async def test_spending_a_filler_says_so(self) -> None:
        ctx = self.play()
        ctx.session.set_items(["Table 1 Unlocked", "Spare Wild", "Mulligan"])
        ctx.session.start(1)
        cmd = ctx.command_processor(ctx)
        cmd("/mulligan")
        cmd("/wild")
        self.assertEqual(ctx.notices[-2:], ["You redraw your hand.", "You add a wild to your hand."])

    async def test_auto_stock_stays_on(self) -> None:
        ctx = self.play()
        ctx.session.auto_stock = True
        connect(ctx, "A", 1)
        self.assertTrue(ctx.session.auto_stock)

    async def test_a_goal_met_before_is_sent_again_but_is_not_news(self) -> None:
        for before in (True, False):
            with self.subTest(met_before=before):
                ctx = self.play()
                ctx.session.stats.tables_won = {10} if before else set()
                saved = ctx.session.stats.to_payload()
                ctx.on_package("Retrieved", {"keys": {ctx.save_key: saved}})
                ctx.session.stats.tables_won = {10}
                await one_pass(ctx)
                self.assertIn("StatusUpdate", [m["cmd"] for m in ctx.sent])
                self.assertEqual("Goal complete!" in ctx.notices, not before)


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


class TestWhileDisconnected(unittest.IsolatedAsyncioTestCase):
    def in_room(self) -> BoContext:
        ctx = context()
        self.assertFalse(ctx.disconnected)  # never connected is not a drop
        connect(ctx, "A", 1, store_slots=2)
        ctx.server = OpenServer()
        ctx.on_package("Retrieved", {"keys": {ctx.save_key: None}})
        ctx.session.set_items(["Table 1 Unlocked", "AP Point"])
        self.assertFalse(ctx.disconnected)
        return ctx

    async def test_a_manual_disconnect_says_so(self) -> None:
        ctx = self.in_room()
        await ctx.disconnect()
        self.assertEqual(ctx.notices, [DROPPED])
        self.assertTrue(ctx.disconnected)

    async def test_the_store_is_closed(self) -> None:
        ctx = self.in_room()
        ctx.server.socket.closed = True
        BoCommandProcessor(ctx)._cmd_buy("1")
        self.assertEqual(ctx.session.stats.bought, set())
        self.assertIn("Reconnect to buy", ctx.notices[-1])

    async def test_buying_a_slot_already_checked_is_saved(self) -> None:
        # It sends no new check, so the purchase was forgotten on a reconnect.
        ctx = self.in_room()
        ctx.session.reported = set(LOCATION_NAME_TO_ID.values())
        BoCommandProcessor(ctx)._cmd_buy("1")
        self.assertTrue(ctx.save_pending)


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

    async def test_a_loss_just_before_a_drop_sends_none_later(self) -> None:
        ctx = self.playing()
        ctx.session.forfeit()
        ctx.after_action()
        self.assertTrue(ctx.death_link_pending)
        await ctx.connection_closed()  # before the loop came round to it
        self.assertFalse(ctx.death_link_pending)

    async def test_a_loss_while_disconnected_does_not_claim_to_count(self) -> None:
        ctx = self.playing()
        ctx.server.socket.closed = True
        ctx.session.forfeit()
        ctx.after_action()
        self.assertEqual(ctx.notices[-1], "You forfeited Table 1. Not counted: you're disconnected.")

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

    async def test_undo_and_a_pass_read_properly_in_the_log(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.session.set_items(["Table 1 Unlocked"])
        t = ctx.session.start(1)
        processor = BoCommandProcessor(ctx)
        processor.output = lambda text: None
        t.seat.hand[:2], t.seat.stock[-1] = [1, 9], 12
        processor._cmd_p("h1", "1")
        processor._cmd_undo()
        self.assertIn("You take back your last play.", ctx.feed)
        t = ctx.session.table
        t.seat.hand = []
        t.pass_turn()
        ctx.report_events(quiet=True)
        self.assertIn("You have nothing to discard and pass", ctx.feed)

