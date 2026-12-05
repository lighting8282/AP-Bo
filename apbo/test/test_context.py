"""The real client context, driven without a server: what it carries from
one connection to the next."""

import asyncio
import random
import unittest

# CommonClient runs ModuleUpdate at import time; see Archipelago's test/__init__.
import ModuleUpdate

ModuleUpdate.update_ran = True

from ..client.context import BoContext
from ..client.session import BoSession
from ..game.engine import State


class OpenSocket:
    closed = False


class OpenServer:
    socket = OpenSocket()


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

    async def test_a_reconnect_to_the_same_slot_keeps_its_queue(self) -> None:
        ctx = context()
        connect(ctx, "A", 1)
        ctx.pending_locations = [12345]
        connect(ctx, "A", 1)
        self.assertEqual(ctx.pending_locations, [12345])
