from collections.abc import Mapping
from typing import Any

from worlds.AutoWorld import World

from . import items, locations, regions, rules, web_world
from . import options as bo_options
from .data import (
    BO_CARD, BO_CARD_POWER_CAP, DISCARD_PILE, GAME_NAME, HAND_SIZE, ITEM_NAME_TO_ID,
    LOCATION_NAME_TO_ID, MILESTONE_NAMES, POWER_CAPS, STOCK_SHRINK, TABLE_COUNT, TIERS, store_points,
)

#: Which power item a zeroed option is raised with first: the strongest
#: measured first, so the forced minimum is not the weakest mix logic accepts.
TOP_UP_ORDER = [STOCK_SHRINK, HAND_SIZE, BO_CARD, DISCARD_PILE]
#: The option behind each power item, so a raised count shows in the spoiler.
POWER_OPTIONS = {DISCARD_PILE: "discard_pile_items", HAND_SIZE: "hand_size_items",
                 BO_CARD: "bo_card_items", STOCK_SHRINK: "stock_shrink_items"}


class BoWorld(World):
    """
    AP Bo is a card game of shared build piles: play 1 through 12 onto them,
    from your hand, your discard piles and above all your stockpile, and the
    first player to empty their stockpile wins. Archipelago decides which
    tables you may sit at, and how many discard piles, cards in hand, wilds
    and stockpile cards you play with.
    """

    game = GAME_NAME
    web = web_world.BoWebWorld()

    options_dataclass = bo_options.BoOptions
    options: bo_options.BoOptions

    location_name_to_id = LOCATION_NAME_TO_ID
    item_name_to_id = ITEM_NAME_TO_ID

    store_points: int = 0
    power: dict[str, int]
    #: The tables unlocked from the start, chosen in create_items.
    starting_tables: list[int]

    @property
    def tiers(self) -> list[str]:
        return TIERS[: int(self.options.checks_per_table)]

    def generate_early(self) -> None:
        # A tracker rolls the yaml again: these decide which checks exist.
        known = items.tracker_slot_data(self) or {}
        for name in ("goal", "games_to_win", "checks_per_table", "store_slots"):
            if name in known:
                getattr(self.options, name).value = int(known[name])

        # The pool has to carry the most power any location will ask for, or
        # those locations are unreachable. Raise counts toward their caps
        # rather than fail, so every option combination generates.
        self.power = items.power_counts(self)
        needed = max(rules.WIN_POWER.values())
        if "Dominant" in self.tiers:
            needed += rules.DOMINANT_EXTRA

        def logic_power() -> int:
            return (sum(self.power.values()) - self.power[BO_CARD]
                    + min(BO_CARD_POWER_CAP, self.power[BO_CARD]))

        for name in TOP_UP_ORDER:
            cap = POWER_CAPS[name] if name != BO_CARD else max(BO_CARD_POWER_CAP, self.power[name])
            while logic_power() < needed and self.power[name] < cap:
                self.power[name] += 1
        for name, option in POWER_OPTIONS.items():
            getattr(self.options, option).value = self.power[name]

        # Trim the store until the required items fit the location count. No
        # combination of today's options needs it: a guard for tomorrow's.
        base = TABLE_COUNT * len(self.tiers) + len(MILESTONE_NAMES)
        required = (TABLE_COUNT - int(self.options.starting_tables)) + sum(self.power.values())
        slots = int(self.options.store_slots)
        while slots and required + store_points(slots) > base + slots:
            slots -= 1
        self.options.store_slots.value = slots
        self.store_points = store_points(slots)

    def create_regions(self) -> None:
        regions.create_and_connect_regions(self)
        locations.create_all_locations(self)

    def set_rules(self) -> None:
        rules.set_all_rules(self)

    def create_items(self) -> None:
        items.create_all_items(self)

    def create_item(self, name: str) -> items.BoItem:
        return items.create_item(self, name)

    def get_filler_item_name(self) -> str:
        return items.filler_name(self)

    def fill_slot_data(self) -> Mapping[str, Any]:
        return {
            **self.options.as_dict(
                "goal", "games_to_win", "checks_per_table", "store_slots", "death_link",
            ),
            # For trackers: which tables were open decides when the long
            # milestones are in logic.
            "starting_table_numbers": self.starting_tables,
        }

    @staticmethod
    def interpret_slot_data(slot_data: dict[str, Any]) -> dict[str, Any] | None:
        """Universal Tracker: the slot data to build this world again from."""
        return slot_data if slot_data.get("starting_table_numbers") else None
