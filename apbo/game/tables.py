"""The ten tables: who you sit down against, and how deep the stockpiles are.

Tables replace Phase 10's phases as the thing Archipelago unlocks. They are
not ordered by number in difficulty -- see rules.py for the measured tiers.

Measured win rates for the human seat (played by the hard AI), 300 games
each (1,500 for "full" at Tables 9 and 10), by tools/measure_tables.py; "base" is no items with two discard piles,
"full" is every power item at its cap (4 discard piles, hand 7, 4 Bo Cards,
3 Stockpile Shrinks). Dominant is a win with every opponent still holding at
least a third of their stockpile:

                                     won            dominant
    table  seats            stock   base   full    base   full
      1    1 easy             10     99%   100%     97%   100%
      2    2 easy             10     97%   100%     84%    99%
      3    1 normal           10     53%    97%     35%    91%
      4    3 easy             15     84%   100%     77%    99%
      5    2 normal           15     34%    91%     20%    79%
      6    1 hard             15     44%    96%     24%    83%
      7    3 normal           20     26%    79%      8%    51%
      8    2 hard             20     34%    87%     11%    66%
      9    3 hard             25     24%    80%      4%    47%
     10    3 hard             30     23%    78%      3%    39%
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class TableSpec:
    number: int
    opponents: tuple[str, ...]  # one AI level per seat
    stock: int

    @property
    def description(self) -> str:
        counts: dict[str, int] = {}
        for level in self.opponents:
            counts[level] = counts.get(level, 0) + 1
        who = ", ".join(f"{n} {level}" for level, n in counts.items())
        plural = "s" if len(self.opponents) > 1 else ""
        return f"vs {who} opponent{plural}, {self.stock}-card stockpiles"


TABLES: dict[int, TableSpec] = {
    spec.number: spec for spec in (
        TableSpec(1, ("easy",), 10),
        TableSpec(2, ("easy", "easy"), 10),
        TableSpec(3, ("normal",), 10),
        TableSpec(4, ("easy", "easy", "easy"), 15),
        TableSpec(5, ("normal", "normal"), 15),
        TableSpec(6, ("hard",), 15),
        TableSpec(7, ("normal", "normal", "normal"), 20),
        TableSpec(8, ("hard", "hard"), 20),
        TableSpec(9, ("hard", "hard", "hard"), 25),
        TableSpec(10, ("hard", "hard", "hard"), 30),
    )
}
