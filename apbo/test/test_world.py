import json
import pathlib

from ..data import GAME_NAME, ITEM_NAME_TO_ID, LOCATION_NAME_TO_ID, TABLE_COUNT
from ..game.tables import TABLES
from . import BoTestBase


class TestDefault(BoTestBase):
    def test_ids_unique(self) -> None:
        self.assertEqual(len(set(ITEM_NAME_TO_ID.values())), len(ITEM_NAME_TO_ID))
        self.assertEqual(len(set(LOCATION_NAME_TO_ID.values())), len(LOCATION_NAME_TO_ID))
        self.assertEqual(len(TABLES), TABLE_COUNT)

    def test_manifest_matches(self) -> None:
        root = pathlib.Path(__file__).resolve().parent.parent
        manifest = json.loads((root / "archipelago.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["game"], GAME_NAME)
        self.assertTrue((root / "docs" / f"en_{GAME_NAME}.md").is_file())

    def test_table_ten_needs_power(self) -> None:
        self.collect_by_name(["Table 10 Unlocked"])
        self.assertFalse(self.can_reach_location("Table 10 - Won"))
        self.assertTrue(self.can_reach_location("Table 10 - Pile Completed"))

    def test_only_two_bo_cards_count_toward_power(self) -> None:
        # 2 Extra Discard Piles + 4 Bo Cards won Table 10 as often as no items.
        self.collect_by_name(["Table 10 Unlocked", "Extra Discard Pile"])
        self.collect(self.get_items_by_name("Bo Card"))
        self.assertFalse(self.can_reach_location("Table 10 - Won"))
        self.collect(self.get_items_by_name("Hand Size Upgrade"))
        self.assertTrue(self.can_reach_location("Table 10 - Won"))

    def test_long_milestones_wait_for_power_or_a_new_table(self) -> None:
        starting = self.world.starting_tables
        self.assertTrue(self.can_reach_location("Games Won: 8"))
        self.assertFalse(self.can_reach_location("Games Won: 12"))
        self.assertFalse(self.can_reach_location("Build Piles Completed: 15"))
        self.assertFalse(self.can_reach_location("Stockpile Cards Played: 150"))
        later = next(t for t in range(1, 11) if t not in starting)
        self.collect_by_name([f"Table {later} Unlocked"])
        self.assertTrue(self.can_reach_location("Games Won: 12"))


class TestAllTablesDominant(BoTestBase):
    # Every power option at zero: generate_early must raise them back up.
    options = {"goal": 1, "checks_per_table": 3, "discard_pile_items": 0,
               "hand_size_items": 0, "bo_card_items": 0, "stock_shrink_items": 0,
               "store_slots": 8, "starting_tables": 1, "trap_chance": 100}

    def test_raised_with_the_strongest_items_and_shown_in_the_spoiler(self) -> None:
        # It used to fill Discard, Hand, then Bo -- the weakest mix -- and the
        # spoiler still said 0 of each.
        o = self.world.options
        raised = (o.stock_shrink_items.value, o.hand_size_items.value,
                  o.bo_card_items.value, o.discard_pile_items.value)
        self.assertEqual(raised, (3, 2, 2, 1))
        self.assertEqual(len(self.get_items_by_name("Stockpile Shrink")), 3)


class TestQuick(BoTestBase):
    options = {"goal": 2, "checks_per_table": 1, "starting_tables": 3, "store_slots": 8}
