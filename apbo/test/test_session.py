import random
import unittest

from ..client.session import HUMAN, BoSession, Stats, changed_piles, checks_text, turn_summary
from ..data import LOCATION_NAME_TO_ID
from ..game import ai
from ..game.engine import Event, Seat, State, Table


def session(**slot) -> BoSession:
    s = BoSession({"checks_per_table": 3, **slot}, random.Random(5))
    s.set_items(["Table 1 Unlocked", "Table 3 Unlocked"])
    return s


class TestSession(unittest.TestCase):
    def test_mulligan_keeps_bo_card_slots(self) -> None:
        done = 0
        for seed in range(40):
            s = BoSession({}, random.Random(seed))
            s.set_items(["Table 1 Unlocked", "Mulligan"] + ["Bo Card"] * 3)
            t = s.start(1)
            if t.current != HUMAN:
                continue
            size = len(t.seat.hand)
            self.assertEqual(size, t.seat.hand_size + 3)
            s.mulligan()
            self.assertEqual(len(t.seat.hand), size)
            self.assertEqual(t.seat.hand_size, size - 3)
            done += 1
        self.assertGreater(done, 0)

    def test_locked_table_refused(self) -> None:
        self.assertIsNotNone(session().can_play(2))

    def test_autogame_settles_and_earns(self) -> None:
        s = session()
        for _ in range(5):
            s.start(1)
            s.auto_game()
            self.assertIsNotNone(s.settle())
        self.assertGreater(s.stats.games_won, 0)
        earned = s.earned()
        self.assertIn(LOCATION_NAME_TO_ID["Table 1 - Won"], earned)
        self.assertIn(LOCATION_NAME_TO_ID["Games Won: 1"], earned)
        self.assertEqual(s.new_checks(), sorted(earned))
        self.assertEqual(s.new_checks(), [])

    def test_undo_restores(self) -> None:
        s = session()
        plays = []
        for seed in range(60):
            s.rng = random.Random(seed)
            s.table = None
            s.start(1)
            plays = [p for p in s.table.legal_plays() if p[0][0] == "hand"]
            if plays and len(s.table.seat.hand) > 1:
                break
        self.assertTrue(plays)
        before = list(s.table.seat.hand)
        s.play(*plays[0])
        self.assertTrue(s.can_undo)
        s.undo()
        self.assertEqual(s.table.seat.hand, before)
        self.assertFalse(s.can_undo)

    def test_checks_text(self) -> None:
        ids = [LOCATION_NAME_TO_ID[n] for n in ("Table 1 - Won", "Games Won: 1", "Store Slot 2", "Table 2 - Won")]
        self.assertEqual(checks_text(ids[:1]), "Check sent: Table 1 - Won.")
        self.assertEqual(checks_text(ids[:3]), "3 checks sent: Table 1 - Won, Games Won: 1, Store Slot 2.")
        self.assertEqual(checks_text(ids), "4 checks sent: Table 1 - Won, Games Won: 1 and 2 more.")

    def test_recap_tells_what_opponents_did(self) -> None:
        s = session()
        t = s.start(1)
        t.events[:] = [Event(0, "discards 4 to discard pile 1"),
                       Event(1, "plays 1 from hand onto build pile 2"),
                       Event(1, "plays W as 2 from the stockpile onto build pile 2"),
                       Event(-1, "Finished piles are shuffled back into the deck."),
                       Event(1, "discards 8 to discard pile 3"),
                       Event(0, "plays 3 from the stockpile onto build pile 2")]
        self.assertEqual(turn_summary(t, 1), "CPU 1 played 2 cards (1 from the stockpile), then discarded 8.")
        self.assertEqual(turn_summary(t, 0), "You discarded 4. CPU 1 played 2 cards (1 from the stockpile), "
                                             "then discarded 8.")
        self.assertEqual(changed_piles(t, 0), {("build", 1), ("discard", 1, 2)})

    def test_recap_is_kept_until_you_move_on(self) -> None:
        s = session()
        s.set_items([f"Table {n} Unlocked" for n in range(1, 11)])
        s.rng = random.Random(5)
        s.start(10)
        s.discard(0, 0)
        self.assertEqual(s.recap.count("CPU "), 3)
        self.assertTrue(any(key[0] == "discard" for key in s.changed))
        s.table.seat.hand[0] = 0  # a wild
        s.play(("hand", 0), 0)
        self.assertFalse(s.changed)
        self.assertIn("CPU 1", s.recap)
        s.auto_game()
        self.assertFalse(s.recap or s.changed)

    def test_recap_names_auto_stock(self) -> None:
        s = session()
        s.auto_stock = True
        s.start(1)
        s.table.seat.stock[-1] = 5  # nothing for it yet
        s.table.builds = [[1, 2, 3], [1, 2, 3], [1, 2, 3], [1, 2, 3]]
        opponent = s.table.seats[1]
        opponent.stock = [12, 4]  # it plays the 4 that yours was waiting for
        s.table.seat.stock[-2] = 12
        s.discard(0, 0)
        self.assertIn("Auto-stock played 1 card.", s.recap)

    def test_undoing_the_first_move_allows_a_mulligan_again(self) -> None:
        s = session()
        s.set_items(["Table 1 Unlocked", "Mulligan"])
        s.start(1)
        s.table.seat.hand[:3] = [1, 2, 9]
        s.play(("hand", 0), 0)
        s.play(("hand", 0), 0)
        s.undo()
        self.assertFalse(s.mulligan_open)  # one move is still played
        self.assertRaises(RuntimeError, s.mulligan)
        s.undo()
        self.assertTrue(s.mulligan_open)
        s.mulligan()
        self.assertFalse(s.mulligan_open or s.can_undo)

    def test_refusal_uses_the_right_article(self) -> None:
        s = session()
        s.start(1)
        for card, text in ((8, "an 8"), (11, "an 11"), (7, "a 7")):
            s.table.seat.hand[0] = card
            with self.assertRaisesRegex(RuntimeError, f"^Build pile 1 needs a 1, not {text}\\.$"):
                s.play(("hand", 0), 0)
        s.table.builds[0] = list(range(1, 8))
        with self.assertRaisesRegex(RuntimeError, "^Build pile 1 needs an 8, not a 7\\.$"):
            s.play(("hand", 0), 0)

    def test_discard_runs_opponents_back_to_you(self) -> None:
        s = session()
        s.start(3)
        s.discard(0, 0)
        self.assertTrue(s.game_over or s.table.current == HUMAN)

    def test_traps_apply_once(self) -> None:
        s = session()
        s.set_items(["Table 1 Unlocked", "Stacked Stockpile", "Locked Discard"])
        t = s.start(1)
        self.assertEqual(len(t.seats[HUMAN].stock), 10 + 3)
        self.assertEqual(t.seats[HUMAN].discard_slots, 1)
        s.forfeit()
        s.settle()
        t = s.start(1)
        self.assertEqual(len(t.seats[HUMAN].stock), 10)
        self.assertEqual(t.seats[HUMAN].discard_slots, 2)

    def test_power_items_change_the_deal(self) -> None:
        s = session()
        s.set_items(["Table 1 Unlocked", "Bo Card", "Bo Card", "Hand Size Upgrade",
                     "Stockpile Shrink", "Extra Discard Pile"])
        t = s.start(1)
        me = t.seats[HUMAN]
        self.assertEqual(len(me.hand), 6 + 2)
        self.assertGreaterEqual(me.hand.count(0), 2)
        self.assertEqual(len(me.stock), 8)
        self.assertEqual(me.discard_slots, 3)

    def test_payload_round_trip_and_rejects_junk(self) -> None:
        s = session()
        s.start(1)
        s.auto_game()
        s.settle()
        again = Stats.from_payload(s.stats.to_payload())
        self.assertEqual(again.to_payload(), s.stats.to_payload())
        for junk in (None, [], {"version": 99}, {"version": 1, "games_won": "x"}):
            self.assertIsNone(Stats.from_payload(junk))

    def test_payload_drops_slots_outside_the_store(self) -> None:
        s = BoSession({"store_slots": 8}, random.Random(1))
        payload = Stats(bought={2}).to_payload()
        s.stats = Stats.from_payload({**payload, "bought": [0, 2, 9]})
        self.assertEqual(s.stats.bought, {2})
        self.assertEqual(s.points_left, s.points - 1)
        s.earned()  # raised KeyError('Store Slot 0')
        self.assertIsNone(Stats.from_payload({**payload, "version": True}))

    def test_hint_with_an_empty_hand(self) -> None:
        s = session()
        t = s.start(1)
        t.seat.hand, t.seat.stock = [], [5]
        t.seat.discards = [[] for _ in t.seat.discards]
        t.draw_pile, t.set_aside = [], []
        self.assertEqual(s.hint(), "You have no cards to discard and nothing to play. Use Auto turn (/auto) to pass.")

    def test_tiers_respect_checks_per_table(self) -> None:
        s = BoSession({"checks_per_table": 1}, random.Random(1))
        s.stats.tables_won.add(1)
        self.assertNotIn(LOCATION_NAME_TO_ID["Table 1 - Won"], s.earned())

    def test_hint_always_answers(self) -> None:
        s = session()
        s.start(3)
        self.assertTrue(s.hint())


    def test_dominant_is_a_third_of_the_stockpile(self) -> None:
        # Table 10: 30-card stockpiles, so 10 left is Dominant and 9 is not.
        for left, dominant in ((10, True), (9, False)):
            s = BoSession({"checks_per_table": 3}, random.Random(2))
            s.set_items(["Table 10 Unlocked"])
            t = s.start(10)
            for seat in t.seats[1:]:
                seat.stock = seat.stock[:30]
            t.seats[2].stock = t.seats[2].stock[:left]
            t.state, t.winner = State.WON, HUMAN
            self.assertEqual(s.settle().dominant, dominant, left)

    def test_a_called_game_is_not_a_loss(self) -> None:
        s = session()
        t = s.start(1)
        t.state = State.STALLED
        r = s.settle()
        self.assertTrue(r.called)
        self.assertFalse(r.lost)
        self.assertEqual(s.stats.games_played, 0)
        self.assertEqual(str(r), "Table 1: nobody could finish, so the game was called. "
                                 "It doesn't count as a loss.")

    def test_a_forfeit_is_reported_as_one(self) -> None:
        s = session()
        s.start(1)
        s.forfeit()
        r = s.settle()
        self.assertTrue(r.lost)
        self.assertEqual(s.stats.games_played, 1)
        self.assertEqual(str(r), "You forfeited Table 1. It counts as a loss.")

    def test_a_spare_wild_keeps_a_dry_game_going(self) -> None:
        # Deck dry, every hand empty, nothing fits: the game used to be called
        # before you could spend the Spare Wild that would have kept it going.
        def dry(items: list[str]) -> Table:
            s = BoSession({}, random.Random(4))
            s.set_items(items)
            t = s.start(1)
            for seat in t.seats:
                seat.hand, seat.discards = [], [[] for _ in seat.discards]
            t.seats[0].stock, t.seats[1].stock = [5], [7, 9]
            t.builds = [[1, 2, 3] for _ in t.builds]
            t.draw_pile, t.set_aside = [], []
            t.current, t.passes = 1, 0
            s._sync_reserve()
            t._start_turn()
            return t

        self.assertIs(dry(["Table 1 Unlocked", "Spare Wild"]).state, State.PLAYING)
        self.assertIs(dry(["Table 1 Unlocked"]).state, State.STALLED)

    def test_hint_names_a_legal_play_it_would_not_make(self) -> None:
        s = session()
        t = s.start(1)
        t.current = HUMAN
        t.seat.hand, t.seat.stock = [], [9]
        t.seat.discards = [[] for _ in t.seat.discards]
        t.seat.discards[0] = [0]
        t.builds = [[1, 2, 3] for _ in t.builds]
        t.draw_pile, t.set_aside = [], []
        self.assertEqual(s.hint(), "Nothing worth playing (you could still play the top of discard "
                                   "pile 1 onto build pile 1). Use Auto turn (/auto) to pass.")

    def test_ap_points_say_which_slots_they_opened(self) -> None:
        s = BoSession({"store_slots": 8})
        said = []
        for had, have in ((0, 1), (0, 3), (4, 5), (4, 6)):
            s.set_items(["AP Point"] * have)
            said.append(s.opened_text(had))
        self.assertEqual(said, [" Store slot 1 is open.", " Store slots 1, 2 and 3 are open.",
                                "", " Store slot 5 is open."])

    def test_a_dry_hint_names_the_spare_wild(self) -> None:
        s = session()
        s.set_items(["Table 1 Unlocked", "Spare Wild"])
        t = s.start(1)
        t.seat.hand, t.seat.stock = [], [9]
        self.assertIn("Use a Spare Wild (/wild)", s.hint())

    def test_turns_are_yours_not_every_seats(self) -> None:
        s = session()
        s.set_items(["Table 4 Unlocked"])
        t = s.start(4)  # four seats
        for turns, yours in ((0, 1), (3, 1), (4, 2), (9, 3)):
            t.turns = turns
            self.assertEqual(s.turn_number, yours)

    def test_only_a_trap_locks_a_pile(self) -> None:
        s = session()
        s.set_items(["Table 1 Unlocked"])
        self.assertEqual((s.start(1).seat.discard_slots, s.locked_pile), (2, None))
        s.forfeit()
        s.settle()
        s.set_items(["Table 1 Unlocked", "Locked Discard"])
        self.assertEqual((s.start(1).seat.discard_slots, s.locked_pile), (1, 1))

    def test_power_counts_two_bo_cards_at_most(self) -> None:
        s = session()
        s.set_items(["Bo Card"] * 4 + ["Extra Discard Pile"] * 2)
        self.assertEqual(s.power, 4)
        self.assertEqual(s.bonus_wilds, 4)  # the game still deals all four


class TestEngine(unittest.TestCase):
    def test_many_games_terminate_and_conserve_cards(self) -> None:
        rng = random.Random(3)
        for _ in range(30):
            seats = [Seat("a", []), Seat("b", []), Seat("c", [])]
            t = Table.deal(rng, seats, [15, 15, 15])
            ai.autoplay(t, ["hard", "normal", "easy"])
            self.assertIsNot(t.state, State.PLAYING)
            total = (len(t.draw_pile) + len(t.set_aside) + sum(map(len, t.builds))
                     + sum(len(s.stock) + len(s.hand) + sum(map(len, s.discards))
                           for s in seats))
            self.assertEqual(total, 162)

    def test_rejects_illegal_play(self) -> None:
        t = Table.deal(random.Random(1), [Seat("a", []), Seat("b", [])], [5, 5])
        t.seat.hand = [7]
        with self.assertRaises(RuntimeError):
            t.play(("hand", 0), 0)


class TestStall(unittest.TestCase):
    """A game is only called when nobody can play anything at all."""

    def bare(self, discard_top: int) -> Table:
        # Deck, set-aside cards and every hand empty; build pile 1 needs a 12.
        me, them = Seat("You", [5, 5]), Seat("Ada", [7, 7])
        table = Table([me, them], random.Random(1))
        table.builds[0] = list(range(1, 12))
        them.discards[0] = [discard_top]
        table.current = 1
        table._start_turn()
        return table

    def test_a_playable_discard_top_keeps_the_game_going(self) -> None:
        # It used to be called "nobody won" here, though Ada's 12 finishes the
        # pile and refills the deck -- a loss, and a DeathLink, for nothing.
        self.assertIs(self.bare(12).state, State.PLAYING)

    def test_nothing_playable_anywhere_is_a_stall(self) -> None:
        self.assertIs(self.bare(3).state, State.STALLED)

    def test_a_round_of_passes_is_a_stall(self) -> None:
        # A wild on a discard pile fits, but no computer seat spends one
        # there: it used to pass to the 600-turn limit.
        table = self.bare(0)
        self.assertIs(table.state, State.PLAYING)
        ai.autoplay(table, ["hard", "hard"])
        self.assertIs(table.state, State.STALLED)
        self.assertLessEqual(table.turns, len(table.seats))
