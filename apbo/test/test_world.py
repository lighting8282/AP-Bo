import json
import pathlib
import pkgutil

from BaseClasses import LocationProgressType
from worlds.LauncherComponents import components, icon_paths

from ..data import GAME_NAME, ITEM_NAME_TO_ID, LOCATION_NAME_TO_ID, TABLE_COUNT
from ..game.tables import TABLES
from ..items import FARMING_CHECKS, choose_starting_tables
from . import BoTestBase


class TestDefault(BoTestBase):
    def test_ids_unique(self) -> None:
        self.assertEqual(len(set(ITEM_NAME_TO_ID.values())), len(ITEM_NAME_TO_ID))
        self.assertEqual(len(set(LOCATION_NAME_TO_ID.values())), len(LOCATION_NAME_TO_ID))
        self.assertEqual(len(TABLES), TABLE_COUNT)

    def test_launcher_icon(self) -> None:
        """Found and read the way the Launcher does it (kvui.ImageLoaderPkgutil)."""
        component = next(c for c in components if c.display_name == f"{GAME_NAME} Client")
        prefix, path = icon_paths[component.icon].split(":", 1)
        self.assertEqual("ap", prefix)
        data = pkgutil.get_data(*path.split("/", 1))
        self.assertTrue(data and data.startswith(b"\x89PNG"), path)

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
        # The third and fourth are worth 2 to 5 points of win rate together.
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

    def test_a_table_that_needs_power_needs_one_of_the_strong_items(self) -> None:
        # 2 Extra Discard Piles passed for 2 power and barely helped.
        self.collect_by_name(["Table 3 Unlocked", "Extra Discard Pile"])
        self.collect(self.get_items_by_name("Bo Card")[:2])
        self.assertFalse(self.can_reach_location("Table 3 - Won"))
        self.collect(self.get_items_by_name("Stockpile Shrink")[:1])
        self.assertTrue(self.can_reach_location("Table 3 - Won"))

    def test_the_longest_checks_hold_nothing_required(self) -> None:
        for name in FARMING_CHECKS:
            self.assertIs(self.world.get_location(name).progress_type, LocationProgressType.EXCLUDED)

    def test_a_tracker_rebuilds_the_same_starting_tables(self) -> None:
        data = self.world.fill_slot_data()
        self.assertEqual(data["starting_table_numbers"], self.world.starting_tables)
        for tables in ([1, 2], [2, 4], [1, 4]):
            seen = self.world.interpret_slot_data({**data, "starting_table_numbers": tables})
            self.multiworld.re_gen_passthrough = {GAME_NAME: seen}
            self.assertEqual(choose_starting_tables(self.world), tables)

    def test_a_tracker_rebuilds_the_same_checks(self) -> None:
        """The yaml may roll these at random, and a tracker rolls it again."""
        seen = {**self.world.fill_slot_data(), "goal": 2, "games_to_win": 12, "checks_per_table": 3, "store_slots": 7}
        self.multiworld.re_gen_passthrough = {GAME_NAME: seen}
        self.world.generate_early()
        for name, value in seen.items():
            if name not in ("starting_table_numbers", "death_link"):
                self.assertEqual(getattr(self.world.options, name).value, value, name)
        self.assertEqual(self.world.tiers, ["Pile Completed", "Won", "Dominant"])


class TestAPriorityLocationIsLeftAlone(BoTestBase):
    options = {"priority_locations": ["Games Won: 20"]}

    def test_it_can_still_hold_required_items(self) -> None:
        kept = [self.world.get_location(n).progress_type for n in FARMING_CHECKS]
        self.assertEqual(kept.count(LocationProgressType.EXCLUDED), 2)


class TestAPlandoedLocationIsLeftAlone(BoTestBase):
    options = {"plando_items": [{"item": "Stockpile Shrink", "location": "Games Won: 20", "force": True}]}

    def test_the_item_fits_there(self) -> None:
        kept = {n: self.world.get_location(n).progress_type for n in FARMING_CHECKS}
        self.assertIsNot(kept.pop("Games Won: 20"), LocationProgressType.EXCLUDED)
        self.assertEqual(set(kept.values()), {LocationProgressType.EXCLUDED})
        shrink = self.get_items_by_name("Stockpile Shrink")[0]
        self.assertTrue(self.world.get_location("Games Won: 20").can_fill(self.multiworld.state, shrink, False))


class TestTooLittleFillerToSpare(BoTestBase):
    options = {"checks_per_table": 1, "store_slots": 8, "starting_tables": 1, "bo_card_items": 4}

    def test_the_longest_checks_stay_open(self) -> None:
        for name in FARMING_CHECKS:
            self.assertIsNot(self.world.get_location(name).progress_type, LocationProgressType.EXCLUDED)


class TestALongRunOfWins(BoTestBase):
    options = {"goal": 2, "games_to_win": 12}

    def test_the_goal_asks_for_what_the_check_does(self) -> None:
        self.assertFalse(self.can_reach_location("Goal"))
        self.collect(self.get_items_by_name("Stockpile Shrink")[:2])
        self.assertTrue(self.can_reach_location("Games Won: 12"))
        self.assertTrue(self.can_reach_location("Goal"))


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
