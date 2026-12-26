"""Access rules, from measured win rates (see game/tables.py).

A table's unlock only seats you; what the measurements gate is *winning*
there, so requirements live on the locations. Power is counted across all
four power items together, "any N of them", which leaves fill free. The
items are not worth the same, so the count has two limits. Only
BO_CARD_POWER_CAP Bo Cards count (2 Extra Discard Piles + 4 Bo Cards won
Table 10 32% of the time, against 24% with nothing). And one of STRONG_ITEMS
has to be among them: 2 Extra Discard Piles alone passed for 2 power, and
moved the win rate at Tables 3 and 6 by only about 5 points.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from rule_builder.rules import And, Has, HasAll, HasAny, HasFromList, Or, Rule

from .data import (
    AP_POINT, BO_CARD, BO_CARD_POWER_CAP, GAMES_WON_MILESTONES, HAND_SIZE, PILES_MILESTONES,
    POWER_ITEMS, STOCK_PLAYED_MILESTONES, STOCK_SHRINK, TABLE_COUNT, TABLE_UNLOCK, games_won_name, piles_name,
    stock_played_name, store_gate, store_location_name, table_location_name,
)
from .options import Goal

if TYPE_CHECKING:
    from .world import BoWorld

#: Power needed to *win* at each table. Base win rates (no items): 1, 2, 4
#: are 84%+, 3 and 6 are ~45-55%, 5, 7, 8 ~25-35%, 9 and 10 ~25% with a much
#: steeper fall-off on the Dominant tier (see game/tables.py).
WIN_POWER = {1: 0, 2: 0, 4: 0, 3: 2, 6: 2, 5: 4, 7: 4, 8: 4, 9: 6, 10: 6}
#: Dominant asks for this much more on top.
DOMINANT_EXTRA = 2

#: The most power any location asks for. The pool must carry at least this.
MAX_POWER_NEEDED = max(WIN_POWER.values()) + DOMINANT_EXTRA

EASY_TABLES = frozenset(t for t, p in WIN_POWER.items() if p == 0)

#: The long milestones: at the starting tables these took 10-23 games each,
#: yet sat in sphere 1 and could hold key items. Logic wants 2 power or a
#: table you did not start with before it asks for them.
LONG_MILESTONE_POWER = 2
LONG_GAMES_WON = 12
LONG_MILESTONES = (
    [games_won_name(n) for n in GAMES_WON_MILESTONES if n >= LONG_GAMES_WON]
    + [stock_played_name(n) for n in STOCK_PLAYED_MILESTONES if n >= 150]
    + [piles_name(n) for n in PILES_MILESTONES if n >= 15]
)

#: The two power items that help most. A table that needs power needs one.
STRONG_ITEMS = (STOCK_SHRINK, HAND_SIZE)

#: The power items other than the capped Bo Card.
_UNCAPPED = [name for name in POWER_ITEMS if name != BO_CARD]


def power(count: int) -> Rule | None:
    """At least `count` power, with at most BO_CARD_POWER_CAP Bo Cards in it:
    the other items cover the rest of the count."""
    if count <= 0:
        return None
    options: list[Rule] = []
    for bo in range(min(BO_CARD_POWER_CAP, count) + 1):
        rest = count - bo
        parts: list[Rule] = []
        if rest:
            parts.append(HasFromList(*_UNCAPPED, count=rest))
        if bo:
            parts.append(Has(BO_CARD, count=bo))
        options.append(parts[0] if len(parts) == 1 else And(*parts))
    return options[0] if len(options) == 1 else Or(*options)


def tier_requirement(table: int, tier: str) -> Rule | None:
    if tier == "Pile Completed":
        return None
    rule = power(WIN_POWER[table] + (DOMINANT_EXTRA if tier == "Dominant" else 0))
    if rule is not None and WIN_POWER[table]:
        rule = And(HasAny(*STRONG_ITEMS), rule)
    return rule


def set_all_rules(world: BoWorld) -> None:
    for t in range(1, TABLE_COUNT + 1):
        world.set_rule(world.get_entrance(f"Menu to Table {t}"), Has(TABLE_UNLOCK.format(t)))
        for tier in world.tiers:
            rule = tier_requirement(t, tier)
            if rule is not None:
                world.set_rule(world.get_location(table_location_name(t, tier)), rule)
        rule = tier_requirement(t, "Won")
        if rule is not None:
            world.set_rule(world.get_location(f"Table {t} Won (event)"), rule)

    later_tables = [TABLE_UNLOCK.format(t) for t in range(1, TABLE_COUNT + 1)
                    if t not in world.starting_tables]
    long_rule: Rule = power(LONG_MILESTONE_POWER)
    if later_tables:
        long_rule = Or(long_rule, HasAny(*later_tables))
    for name in LONG_MILESTONES:
        world.set_rule(world.get_location(name), long_rule)

    for slot in range(1, int(world.options.store_slots) + 1):
        world.set_rule(world.get_location(store_location_name(slot)),
                       Has(AP_POINT, count=store_gate(slot)))

    goal = world.options.goal
    if goal == Goal.option_table_ten:
        goal_rule: Rule = Has("Table 10 Win")
    elif goal == Goal.option_all_tables:
        goal_rule = HasAll(*(f"Table {t} Win" for t in range(1, TABLE_COUNT + 1)))
    else:
        # Wins at any table count, and the starting tables are easy ones. A
        # long run asks for what the check for as many wins does.
        goal_rule = long_rule if int(world.options.games_to_win) >= LONG_GAMES_WON else None
    if goal_rule is not None:
        world.set_rule(world.get_entrance("Menu to Victory"), goal_rule)
    world.set_completion_rule(Has("Victory"))
