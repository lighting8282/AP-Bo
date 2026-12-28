"""An AP Bo tab for the Archipelago client window.

Play is click-to-select, click-to-place: pick a source (a hand card, your
stockpile, or a discard pile's top), and the build piles it fits light up;
click one to play, or click one of your discard piles to discard a hand card
and end the turn. Clicking a selected card again only deselects it: a card is
never played without choosing its pile. Everything still runs through the typed
commands, so the buttons and the console cannot disagree.

Keyboard (when the command line is not focused): 1-9, 0 and - select hand
cards 1-11, S the stockpile, Shift+1-4 or D then 1-4 a discard pile, B then
1-4 a build pile, H hint, U undo, A auto-turn, Esc clear the selection.
"""

from __future__ import annotations

from importlib import resources
from io import BytesIO
from typing import TYPE_CHECKING

# kvui MUST be imported before anything from kivy. Keep this order.
from kvui import GameManager

from kivy.clock import Clock
from kivy.core.image import Image as CoreImage
from kivy.core.window import Window
from kivy.effects.scroll import ScrollEffect
from kivy.utils import escape_markup
from kivy.graphics import Color, Line, Rectangle, Triangle
from kivy.uix.behaviors import ButtonBehavior
from kivy.uix.boxlayout import BoxLayout
from kivy.uix.button import Button
from kivy.uix.gridlayout import GridLayout
from kivy.uix.image import Image
from kivy.uix.label import Label
from kivy.uix.layout import Layout
from kivy.uix.modalview import ModalView
from kivy.uix.popup import Popup
from kivy.uix.scrollview import ScrollView
from kivy.uix.widget import Widget
from kivymd.uix.dialog import MDDialog

from ..data import (
    GAME_NAME, LOCKED_DISCARD, MULLIGAN, RIVAL_WILD, SPARE_WILD, STACKED_STOCK, STOCK_SHRINK,
    STORE_PRICES, TABLE_COUNT, TIERS, store_gate,
)
from ..game.cards import WILD, card_filename, card_name
from ..game.engine import BUILD_PILES, MAX_DISCARD_PILES, State
from ..game.tables import TABLES
from .session import DROPPED, HUMAN

if TYPE_CHECKING:
    from .context import BoContext

CARD_H = 104
SMALL_H = 60
#: Cards shrink to fit a short window, but no further than this: the rest of
#: the tab scrolls.
MIN_CARD_H = 60
MIN_SMALL_H = 38
#: Everything on the board that isn't a card: lines, buttons, tables, store.
CHROME_H = 350
#: Wide enough for "Pile 1: needs 12  (11)" above a small card.
PILE_W = 112
LOG_W = 300
#: Below this the log goes under the board: beside it, three opponents and a
#: full hand ran over it.
NARROW = 1040

SELECTED = (1.0, 0.85, 0.25, 1)
TARGET = (0.30, 0.85, 0.45, 1)
PLAYABLE = (0.26, 0.54, 0.34, 1)  # this card fits a build pile
STOCK = (0.45, 0.3, 0.1, 1)
NEUTRAL = (0.16, 0.16, 0.19, 1)
LOCKED = (0.35, 0.12, 0.12, 1)
CHANGED = (0.61, 0.83, 1.0, 1)  # an opponent just played or discarded here

_textures: dict[str, object] = {}


def texture_for(filename: str):
    """Card art, loaded once. Read via importlib.resources so it works from
    inside a zipped .apworld as well as a source folder."""
    if filename not in _textures:
        try:
            data = (resources.files(__package__).joinpath("assets").joinpath("cards")
                    .joinpath(filename).read_bytes())
            _textures[filename] = CoreImage(BytesIO(data), ext="png").texture
        except (FileNotFoundError, ModuleNotFoundError, OSError):
            _textures[filename] = None
    return _textures[filename]


class Framed(BoxLayout):
    """A box with a colored backdrop, used as the highlight around a card.

    `mark` says the same without color, in the card's corner: "fits" is a
    check mark, "target" an arrow. Drawn, since the font has neither."""

    def __init__(self, color=NEUTRAL, mark: str = "", **kwargs) -> None:
        super().__init__(padding=3, **kwargs)
        self.mark = mark
        with self.canvas.before:
            self._color = Color(*color)
            self._rect = Rectangle(pos=self.pos, size=self.size)
        if mark:
            with self.canvas.after:
                Color(0, 0, 0, 0.8)
                self._badge = Rectangle(size=(16, 16))
                Color(0.49, 1.0, 0.65, 1)
                self._sign = Line(width=1.4) if mark == "fits" else Triangle()
        self.bind(pos=self._place, size=self._place)
        self._place()

    def _place(self, *_args) -> None:
        self._rect.pos, self._rect.size = self.pos, self.size
        if not self.mark:
            return
        x, y = self.x, self.top - 16
        self._badge.pos = (x, y)
        self._sign.points = ([x + 3, y + 8, x + 6.5, y + 4, x + 13, y + 12] if self.mark == "fits"
                             else [x + 3, y + 12, x + 13, y + 12, x + 8, y + 4])

    def set_color(self, color) -> None:
        self._color.rgba = color


class CardImage(ButtonBehavior, Image):
    pass


def card_widget(card, on_press=None, face_down: bool = False, text: str = "", **kwargs):
    """A card face (or back, or an empty-pile placeholder with `text`)."""
    tex = texture_for("back.png" if face_down else card_filename(card)) if (
        card is not None or face_down) else None
    if tex is not None:
        w = CardImage(fit_mode="contain", **kwargs)
        w.texture = tex
    else:
        label = text or (card_name(card) if card is not None else "")
        w = Button(text=label, background_normal="", background_color=(0.24, 0.24, 0.28, 1),
                   font_size="13sp", halign="center", **kwargs)
        w.bind(size=lambda b, _: setattr(b, "text_size", b.size))
        w.valign = "middle"
    if on_press is not None:
        w.bind(on_release=lambda _w: on_press())
    return w


def caption(text: str, height: int = 18, size: str = "12sp") -> Label:
    lab = Label(text=text, markup=True, size_hint_y=None, height=height, font_size=size)
    return lab


def wrapped(size: str, height: int) -> Label:
    """A left-aligned label that grows with its text. At a fixed height Kivy
    drops the first lines of a text that wraps, which here is the news."""
    lab = Label(markup=True, size_hint_y=None, height=height, halign="left",
                valign="middle", font_size=size)
    lab.bind(width=lambda w, width: setattr(w, "text_size", (width, None)),
             texture_size=lambda w, tex: setattr(w, "height", max(height, tex[1])))
    return lab


class BoView(BoxLayout):
    def __init__(self, manager: "BoManager", **kwargs) -> None:
        super().__init__(orientation="horizontal", padding=6, spacing=8, **kwargs)
        self.manager = manager
        self.selected: tuple[str, int] | None = None
        self.hint_text = ""
        self._signature = None
        #: "build" after B, "discard" after D: the next 1-4 picks that pile.
        self._pile_key = ""

        self.header = wrapped("15sp", 22)
        self.subheader = wrapped("13sp", 20)
        self.opponents = BoxLayout(size_hint_y=None, spacing=10)
        self.builds = BoxLayout(size_hint_y=None, spacing=8)
        self.mine = BoxLayout(size_hint_y=None, spacing=8)
        self.hand = BoxLayout(size_hint_y=None, spacing=4)
        #: News (a refusal, a trap, a result) has a line of its own above the
        #: prompt, kept when empty so the buttons don't move under the mouse.
        self.news = wrapped("14sp", 20)
        self.status = wrapped("14sp", 20)
        self.actions = BoxLayout(size_hint_y=None, height=34, spacing=4)
        #: What the opponents just did. Under the buttons, and two lines tall
        #: while a game is on, so neither they nor the tables move.
        self.recap = Label(size_hint_y=None, height=0, halign="left", valign="top", font_size="12sp",
                           color=(0.8, 0.8, 0.8, 1))
        self.recap.bind(width=lambda w, width: setattr(w, "text_size", (width, None)),
                        texture_size=lambda *_: self._size_recap())
        self.tables = GridLayout(cols=TABLE_COUNT, spacing=3, size_hint_y=None, height=46)
        self.store = BoxLayout(size_hint_y=None, height=0, spacing=3)
        self.tables_caption = caption("[b]Tables[/b] -- click to sit down")
        self.captions = [caption("[b]Build piles[/b]"),
                         caption("[b]Your stockpile and discard piles[/b]"),
                         caption("[b]Your hand[/b] -- click a card, then the pile to play it on")]
        # Held at the newest line. A label of a fixed height drew the oldest
        # and dropped whatever didn't fit, so opponents' moves never showed.
        self.feed = Label(markup=False, halign="left", valign="top", font_size="12sp", size_hint_y=None)
        self.feed.bind(width=lambda w, width: setattr(w, "text_size", (width, None)),
                       texture_size=lambda w, tex: setattr(w, "height", tex[1]))
        self.feed_scroll = ScrollView(do_scroll_x=False, scroll_type=["bars"], bar_width=8,
                                      effect_cls=ScrollEffect, scroll_y=0, always_overscroll=False)
        self.feed_scroll.add_widget(self.feed)
        self.log = BoxLayout(orientation="vertical", spacing=2)
        self.log.add_widget(caption("[b]Table log[/b]", 20, "13sp"))
        self.log.add_widget(self.feed_scroll)

        self.board = BoxLayout(orientation="vertical", spacing=4, size_hint_y=None)
        self.board.bind(minimum_height=self.board.setter("height"))
        # Opponents and hand cards are sized to the board's width.
        redraw = Clock.create_trigger(lambda _dt: self._signature is not None and self.refresh(force=True))
        self.board.bind(width=lambda *_: redraw())
        # Bars only: a press on a card is a click at once, never a drag.
        self.scroll = ScrollView(do_scroll_x=False, scroll_type=["bars"], bar_width=8,
                                 effect_cls=ScrollEffect)
        self.scroll.add_widget(self.board)
        self.add_widget(self.scroll)
        self.card_h, self.small_h = CARD_H, SMALL_H
        self._layout: tuple | None = None
        self._was_playing = False
        self._arrange()
        self.bind(size=lambda *_: self._arrange())
        self._build_actions()
        Window.bind(on_key_down=self._on_key)

    # -- layout ------------------------------------------------------------
    @property
    def card_w(self) -> int:
        return self.card_h * 2 // 3

    @property
    def small_w(self) -> int:
        return self.small_h * 2 // 3

    def _arrange(self) -> None:
        """Fit the tab to the window. The client opens at 800x600, where the
        full-size board is taller than the tab and its top was cut off."""
        cards = CARD_H * 3 + SMALL_H
        short = self.height < cards + CHROME_H + 3 * 22  # no room for three captions
        scale = min(1.0, max(0.0, (self.height - CHROME_H) / cards))
        card_h = max(MIN_CARD_H, int(CARD_H * scale))
        small_h = max(MIN_SMALL_H, int(SMALL_H * scale))
        layout = (self.width < NARROW, short, card_h, small_h)
        if layout == self._layout:
            return
        self._layout = layout
        narrow, short, self.card_h, self.small_h = layout
        self.builds.height = self.mine.height = card_h + 24
        self.board.clear_widgets()
        self.board.spacing = 2 if short else 4
        # The captions only name what the piles' own labels already say.
        head = [None, None, None] if short else self.captions
        for w in (self.header, self.subheader, self.opponents, head[0], self.builds,
                  head[1], self.mine, head[2], self.hand, self.news, self.status,
                  self.actions, self.recap, self.tables_caption, self.tables, self.store):
            if w is not None:
                self.board.add_widget(w)
        if self.log.parent is not None:
            self.log.parent.remove_widget(self.log)
        if narrow:
            self.log.size_hint, self.log.height = (1, None), 220
            self.board.add_widget(self.log)
        else:
            self.log.size_hint, self.log.width = (None, 1), LOG_W
            self.add_widget(self.log)
        if self._signature is not None:
            self.refresh(force=True)

    def _size_recap(self) -> None:
        self.recap.height = 0 if self.session.table is None else max(32, self.recap.texture_size[1])

    def _show(self, widget) -> None:
        if self.board.height > self.scroll.height:
            self.scroll.scroll_to(widget, animate=False)

    # -- input -------------------------------------------------------------
    @property
    def session(self):
        return self.manager.ctx.session

    def run(self, command: str) -> None:
        self.hint_text = ""
        self.manager.ctx.notices.clear()
        self.manager.commandprocessor(command)
        self.refresh(force=True)

    def confirm(self, text: str, command: str) -> None:
        """Ask before a command that ends the game: one misclick on Forfeit
        or Auto game used to end it, and with DeathLink kill the room."""
        box = BoxLayout(orientation="vertical", padding=8, spacing=8)
        message = Label(text=text, halign="left", valign="middle")
        message.bind(size=lambda w, _: setattr(w, "text_size", w.size))
        row = BoxLayout(size_hint_y=None, height=36, spacing=8)
        popup = Popup(title="AP Bo", content=box, size_hint=(None, None), size=(460, 200),
                      auto_dismiss=True)
        cancel, go = Button(text="Cancel"), Button(text="Yes")
        cancel.bind(on_release=lambda _w: popup.dismiss())

        def yes(_w) -> None:
            popup.dismiss()
            self.run(command)

        go.bind(on_release=yes)
        row.add_widget(cancel)
        row.add_widget(go)
        box.add_widget(message)
        box.add_widget(row)
        popup.open()

    def _build_actions(self) -> None:
        self.toggle_button = None
        for label, command in (("Hint [H]", "/hint"), ("Undo [U]", "/undo"),
                               ("Auto turn [A]", "/auto"), ("Auto game", "/autogame"),
                               ("Mulligan", "/mulligan"), ("Spare Wild", "/wild"),
                               ("Auto-stock", "/autostock"), ("Forfeit", "/forfeit")):
            b = Button(text=label, font_size="13sp")
            b.bind(on_release=lambda _w, c=command: self._action(c))
            self.actions.add_widget(b)
            if command == "/autostock":
                self.toggle_button = b
            setattr(self, f"btn_{command[1:]}", b)

    def _action(self, command: str) -> None:
        self.selected = None
        self.hint_text = ""
        self._pile_key = ""
        off = self.manager.ctx.disconnected
        death = (" It also sends a DeathLink to everyone linked."
                 if self.session.death_link and not off else "")
        if command == "/forfeit":
            self.confirm("Forfeit this game? " + ("It won't count: you're disconnected." if off
                                                  else "It counts as a loss.") + death, command)
            return
        if command == "/autogame":
            self.confirm("Let the computer play the rest of this game? You can't undo it."
                         + (" If it loses, that sends a DeathLink to everyone linked." if death else ""),
                         command)
            return
        if command == "/hint":
            self.manager.ctx.notices.clear()
            # Shown in the tab, not just the console: that is where you are looking.
            try:
                self.hint_text = self.session.hint()
            except RuntimeError as e:
                self.hint_text = str(e)
            self.refresh(force=True)
            return
        self.run(command)

    def _on_key(self, _window, key, scancode, codepoint, modifiers) -> bool:
        # Typing a command or a server address is not play, and an open popup
        # has its own use for Esc.
        for box in ("textinput", "server_connect_bar"):
            if getattr(getattr(self.manager, box, None), "focus", False):
                return False
        if any(isinstance(w, (ModalView, MDDialog)) for w in Window.children):
            return False
        tab = getattr(getattr(self.manager, "screens", None), "current_tab", None)
        if tab is None or tab.content is not self:
            return False  # another tab is showing
        if key == 27:
            self.selected = None
            self._pile_key = ""
            self.manager.ctx.notices.clear()
            self.refresh(force=True)
            return True
        c = (codepoint or "").lower()
        # The number row by its place (SDL scancodes 30-39 are 1-9 and 0): on
        # a French keyboard those keys type "&", "\u00e9" ... without Shift.
        if 30 <= (scancode or 0) <= 39 and not {"ctrl", "alt", "meta"} & set(modifiers):
            c = "1234567890"[scancode - 30]
        pile_key, self._pile_key = self._pile_key, ""
        if "shift" in modifiers and c and c in "1234":
            self.click_discard(int(c) - 1)
        elif pile_key and c and c in "1234":
            (self.click_build if pile_key == "build" else self.click_discard)(int(c) - 1)
        elif c and c in "123456789":
            self.select(("hand", int(c) - 1))
        elif c in ("0", "-"):
            # Bo Cards and Spare Wilds take a hand to 11 cards.
            self.select(("hand", 9 if c == "0" else 10))
        elif c in ("b", "d") and self.session.my_turn:
            self._pile_key = "build" if c == "b" else "discard"
            self.refresh(force=True)
        elif c == "s":
            self.select(("stock", 0))
        elif c == "h":
            self._action("/hint")
        elif c == "u" or (c == "z" and "ctrl" in modifiers):
            self._action("/undo")
        elif c == "a":
            self._action("/auto")
        else:
            if pile_key:
                self.refresh(force=True)  # take the "Press 1-4" line down
            return False
        return True

    def select(self, source: tuple[str, int]) -> None:
        self._pile_key = ""  # a click after B or D: no longer waiting for 1-4
        s = self.session
        if not s.my_turn:
            return
        if s.table.source_card(source) is None:
            self.refresh(force=True)
            return
        self.manager.ctx.notices.clear()  # you acted again: old news
        self.selected = None if self.selected == source else source
        self.refresh(force=True)

    def _explain(self, text: str) -> None:
        """Say why a click did nothing, where you are looking."""
        self.manager.ctx.notices[:] = [text]
        self.refresh(force=True)

    @staticmethod
    def _src_text(source) -> str:
        kind, i = source
        return "s" if kind == "stock" else f"{kind[0]}{i + 1}"

    def click_build(self, build: int) -> None:
        self._pile_key = ""
        if self.selected is None:
            if self.session.my_turn:
                self._explain("Select a card first, then the build pile to play it on.")
            return
        source, self.selected = self.selected, None
        t = self.session.table
        if t is None:  # a reconnect took the table, and the tab hasn't redrawn yet
            self.refresh(force=True)
            return
        fits = t.fits(t.source_card(source), build)
        self.run(f"/p {self._src_text(source)} {build + 1}")
        if not fits:  # the wrong pile: keep the card, to try another
            self.selected = source
            self.refresh(force=True)

    def click_discard(self, pile: int) -> None:
        self._pile_key = ""
        s = self.session
        if s.table is None:
            self.selected = None
            self.refresh(force=True)
            return
        if self.selected and self.selected[0] == "hand":
            source, self.selected = self.selected, None
            can = s.table.can_discard_to(pile)
            self.run(f"/discard {source[1] + 1} {pile + 1}")
            if not can:
                self.selected = source
                self.refresh(force=True)
        elif s.my_turn and s.table.source_card(("discard", pile)) is None:
            self._explain("Only hand cards can be discarded." if self.selected
                          else "Select a hand card first, then the discard pile to put it on.")
        else:
            self.select(("discard", pile))

    # -- rendering ---------------------------------------------------------
    def signature(self):
        s = self.session
        t = s.table
        board = None
        if t is not None:
            board = (t.state, t.current, tuple(map(tuple, t.builds)),
                     tuple((tuple(x.stock[-1:]), len(x.stock), tuple(x.hand),
                            tuple(map(tuple, x.discards))) for x in t.seats), len(t.events))
        ctx = self.manager.ctx
        return (board, self.selected, self.hint_text, s.auto_stock, tuple(sorted(s.counts.items())),
                s.stats.games_played, tuple(sorted(s.stats.bought)), s.can_undo,
                len(ctx.feed), s.game_id, tuple(ctx.notices), ctx.session_ready,
                ctx.disconnected)

    def refresh(self, force: bool = False) -> None:
        self.manager.ctx.report_events(quiet=True)
        sig = self.signature()
        if not force and sig == self._signature:
            return
        self._signature = sig
        s = self.session
        t = s.table
        if self.selected is not None and (
                not s.my_turn or t.source_card(self.selected) is None):
            self.selected = None

        self.header.text = (
            f"[b]{s.goal_text}[/b]    Won {s.stats.games_won}/{s.stats.games_played} games    "
            f"Stockpile cards {s.stats.stock_played}    Build piles {s.stats.piles}")
        items = (f"Discard piles [b]{s.discard_piles}[/b]   Hand size [b]{s.hand_size}[/b]   "
                 f"Bo Cards [b]{s.bonus_wilds}[/b]   Stockpile Shrinks [b]{s.count(STOCK_SHRINK)}[/b]"
                 f"   Power {s.power}")
        consumables = f"   Mulligans {s.pending(MULLIGAN)}   Spare Wilds {s.pending(SPARE_WILD)}"
        traps = [n for n in (STACKED_STOCK, LOCKED_DISCARD, RIVAL_WILD) if s.pending(n)]
        if traps:
            consumables += f"   [color=ff8888]Next game: {', '.join(traps)}[/color]"
        self.subheader.text = items + consumables
        self.toggle_button.text = f"Auto-stock: {'on' if s.auto_stock else 'off'}"
        self.btn_undo.disabled = not s.can_undo
        self.btn_mulligan.disabled = not (s.my_turn and s.mulligan_open and s.pending(MULLIGAN))
        self.btn_wild.disabled = not (s.my_turn and s.pending(SPARE_WILD))
        for name in ("hint", "auto", "autogame", "forfeit"):
            getattr(self, f"btn_{name}").disabled = not (
                s.my_turn if name != "forfeit" else (t is not None and t.state is State.PLAYING))

        # No game, no room for one: that leaves the tables in view.
        self.opponents.height = 0
        self.hand.height = 0 if t is None else self.card_h + 8
        self.recap.text = "" if t is None else s.recap
        self._size_recap()
        self._render_opponents(t)
        self._render_builds(t)
        self._render_mine(t)
        self._render_hand(t)
        self._render_status(s, t)
        self._render_tables(s)
        self._render_store(s)
        # In a short window the tables are below the board: bring up
        # whichever of the two you need next.
        playing = t is not None and t.state is State.PLAYING
        if playing != self._was_playing:
            self._was_playing = playing
            Clock.schedule_once(lambda _dt: self._show(self.header if playing else self.store))
        text = "\n".join(self.manager.ctx.feed[-100:])
        if text != self.feed.text:
            self.feed.text = text
            self.feed_scroll.scroll_y = 0  # the newest line

    def _render_opponents(self, t) -> None:
        self.opponents.clear_widgets()
        if t is None:
            return
        levels = TABLES[self.session.table_number].opponents
        full = max(224, self.small_w * 5 + 24)
        gaps = self.opponents.spacing * len(t.seats)
        width = max(1, min(full, (self.board.width - gaps) / (len(t.seats) - 1)))
        card_w = max(1, min(self.small_w, (width - 27) / 5))  # 27: the frame and the gaps
        line = 18 if width == full else 34  # a narrow window: the name takes two lines
        self.opponents.height = self.small_h + line + 4
        self.opponents.add_widget(Widget())  # one each side: the row sits in the middle
        for i, seat in enumerate(t.seats[1:], 1):
            box = BoxLayout(orientation="vertical", size_hint_x=None, width=width)
            turn = " [color=ffd479]<- playing[/color]" if t.current == i and t.state is State.PLAYING else ""
            # Hands are dealt at the start of a seat's turn: "hand 0" before
            # its first one read like an empty hand.
            hand = f"hand {len(seat.hand)}" if seat.hand or t.turns >= i else "not dealt yet"
            name = caption(f"[b]{seat.name}[/b] ({levels[i - 1]}) stock {len(seat.stock)} "
                           f"{hand}{turn}", line, "12sp")
            if width < full:
                name.text_size, name.halign = (width, None), "center"
            box.add_widget(name)
            row = BoxLayout(spacing=3)
            f = Framed(SELECTED if t.current == i else NEUTRAL, size_hint_x=None, width=card_w + 6)
            f.add_widget(card_widget(seat.stock_top, text="out"))
            row.add_widget(f)
            row.add_widget(Widget(size_hint_x=None, width=6))
            for p in range(MAX_DISCARD_PILES):
                top = seat.discard_top(p)
                if ("discard", i, p) in self.session.changed:
                    f = Framed(CHANGED, size_hint_x=None, width=card_w)
                    f.add_widget(card_widget(top, text=""))
                    row.add_widget(f)
                else:
                    row.add_widget(card_widget(top, text="", size_hint_x=None, width=card_w))
            box.add_widget(row)
            self.opponents.add_widget(box)
        self.opponents.add_widget(Widget())

    def _targets(self, t) -> set[int]:
        if t is None or self.selected is None:
            return set()
        card = t.source_card(self.selected)
        if card is None:
            return set()
        return {b for b in range(BUILD_PILES) if t.fits(card, b)}

    def _render_builds(self, t) -> None:
        self.builds.clear_widgets()
        targets = self._targets(t)
        self.builds.add_widget(Widget())  # as wide as the deck info on the right
        for b in range(BUILD_PILES):
            col = BoxLayout(orientation="vertical", size_hint_x=None, width=PILE_W)
            if t is None:
                col.add_widget(caption(f"Pile {b + 1}"))
                col.add_widget(card_widget(None, text="--"))
                self.builds.add_widget(col)
                continue
            pile = t.builds[b]
            top = pile[-1] if pile else None
            col.add_widget(caption(f"Pile {b + 1}: needs [b]{t.needed(b)}[/b]  ({len(pile)})"))
            frame = (Framed(TARGET, "target") if b in targets
                     else Framed(CHANGED if ("build", b) in self.session.changed else NEUTRAL))
            label = f"empty\nneeds 1"
            w = card_widget(top, on_press=lambda b=b: self.click_build(b), text=label)
            frame.add_widget(w)
            col.add_widget(frame)
            self.builds.add_widget(col)
        info = Label(markup=True, halign="left", valign="middle", font_size="12sp")
        info.bind(size=lambda w, _: setattr(w, "text_size", w.size))
        if t is not None:
            info.text = (f"deck {len(t.draw_pile)}\nset aside {len(t.set_aside)}\n"
                         f"turn {self.session.turn_number}")
        self.builds.add_widget(info)

    def _render_mine(self, t) -> None:
        self.mine.clear_widgets()
        if t is None:
            self.mine.add_widget(Label(text="No game in progress -- pick a table below."))
            return
        me = t.seats[HUMAN]
        # Five piles, the 14 px gap and seven spaces: less than PILE_W in a narrow window.
        pile_w = max(1, min(PILE_W, (self.board.width - 14 - 7 * self.mine.spacing) / 5))
        self.mine.add_widget(Widget())
        col = BoxLayout(orientation="vertical", size_hint_x=None, width=pile_w)
        col.add_widget(caption(f"[b]Stockpile[/b] ({len(me.stock)})"))
        stock_fits = s_turn(t) and me.stock_top is not None and any(
            t.fits(me.stock_top, b) for b in range(BUILD_PILES))
        frame = (Framed(SELECTED) if self.selected == ("stock", 0)
                 else Framed(TARGET, "fits") if stock_fits else Framed(STOCK))
        frame.add_widget(card_widget(me.stock_top, on_press=lambda: self.select(("stock", 0)),
                                     text="empty"))
        col.add_widget(frame)
        self.mine.add_widget(col)
        self.mine.add_widget(Widget(size_hint_x=None, width=14))

        hand_selected = self.selected is not None and self.selected[0] == "hand"
        for p in range(MAX_DISCARD_PILES):
            stack = me.discards[p]
            col = BoxLayout(orientation="vertical", size_hint_x=None, width=pile_w)
            locked = p >= me.discard_slots
            # A trap's doing, or a pile you haven't been sent yet.
            shut = "locked" if p == self.session.locked_pile else "not open"
            under = " ".join(card_name(c) for c in stack[-5:-1])
            col.add_widget(caption(
                f"[color={'aa6666' if shut == 'locked' else '999999'}]{shut}[/color]" if locked
                else f"Discard {p + 1}" + (f" [size=10sp]{under}[/size]" if under else "")))
            if locked:
                color = LOCKED if shut == "locked" else NEUTRAL  # red is for the trap
            elif self.selected == ("discard", p):
                color = SELECTED
            elif hand_selected and t.current == HUMAN:
                color = (0.25, 0.45, 0.75, 1)   # a valid place to end the turn
            elif stack and s_turn(t) and any(t.fits(stack[-1], b) for b in range(BUILD_PILES)):
                color = PLAYABLE
            else:
                color = NEUTRAL
            frame = Framed(color, "fits" if color == PLAYABLE else "")
            frame.add_widget(card_widget(
                stack[-1] if stack else None,
                on_press=None if locked else (lambda p=p: self.click_discard(p)),
                text=shut if locked else "empty"))
            col.add_widget(frame)
            self.mine.add_widget(col)
        self.mine.add_widget(Widget())

    def _render_hand(self, t) -> None:
        self.hand.clear_widgets()
        if t is None:
            return
        me = t.seats[HUMAN]
        playable = {i for i, c in enumerate(me.hand)
                    if any(t.fits(c, b) for b in range(BUILD_PILES))}
        # Bo Cards and Spare Wilds take a hand to 11 cards: narrow them to fit.
        width = min(self.card_w + 6, (self.board.width - 4 * (len(me.hand) + 1)) / max(1, len(me.hand)))
        self.hand.add_widget(Widget())
        for i, card in enumerate(me.hand):
            if self.selected == ("hand", i):
                color = SELECTED
            elif i in playable and s_turn(t):
                color = PLAYABLE
            else:
                color = NEUTRAL
            frame = Framed(color, "fits" if color == PLAYABLE else "", size_hint_x=None, width=width)
            frame.add_widget(card_widget(card, on_press=lambda i=i: self.select(("hand", i))))
            self.hand.add_widget(frame)
        self.hand.add_widget(Widget())

    def _render_status(self, s, t) -> None:
        # Refusals, traps, results and unlocks used to reach only the console tab.
        notices = " ".join(self.manager.ctx.notices)
        news = f"[color=ffd479]{escape_markup(notices)}[/color]" if notices else ""
        # Your next click clears the notice, so this one is not a notice.
        off = ("[color=ff8888]Disconnected: play doesn't count.[/color] "
               if self.manager.ctx.disconnected and DROPPED not in notices else "")
        if self._pile_key and s.my_turn:
            prompt = f"Press 1-4 for a {self._pile_key} pile."
        elif self.hint_text and s.my_turn and self.selected is None:
            prompt = f"[color=ffd479]Hint:[/color] {self.hint_text}"
        elif t is None:
            prompt = ("Pick a table to sit down." if self.manager.ctx.session_ready
                      else "Connect to a room to unlock tables.")
        elif t.state is not State.PLAYING:
            r = s.last_result
            color = "88ee88" if r and r.won else "ff8888" if r and r.lost else "bbbbbb"
            text = escape_markup(str(r)) if r else "Game over."
            prompt = f"[color={color}][b]{text}[/b][/color]  Pick a table to play again."
            if r and str(r) in notices:  # already said, in color
                rest = notices.replace(str(r), "").strip()
                news = f"[color=ffd479]{escape_markup(rest)}[/color]" if rest else ""
        elif not s.my_turn:
            prompt = "Opponents are playing..."
        elif self.selected is None and not t.seat.hand:
            prompt = ("[b]Your turn.[/b] Your hand is empty and the deck is dry: play what you "
                      f"can, then {'use a Spare Wild, or ' if s.pending(SPARE_WILD) else ''}"
                      "press Auto turn to pass.")
        elif self.selected is None:
            prompt = ("[b]Your turn.[/b] Select a card to play; end the turn by "
                      "selecting a hand card and clicking a discard pile.")
        else:
            card = t.source_card(self.selected)
            fits = [str(b + 1) for b in range(BUILD_PILES) if t.fits(card, b)]
            from_hand = self.selected[0] == "hand"
            if fits:
                piles = " or ".join([", ".join(fits[:-1]), fits[-1]] if len(fits) > 1 else fits)
                where = ", or a discard pile to end your turn" if from_hand else ""
                prompt = (f"[b]{card_name(card)}[/b] fits build pile {piles}. Click "
                          f"{'one' if len(fits) > 1 else 'it'} to play{where}; Esc to cancel.")
            else:
                prompt = (f"[b]{card_name(card)}[/b] doesn't fit any build pile. "
                          + ("Click one of your discard piles to discard it and end your turn."
                             if from_hand else "Pick another card."))
        self.news.text = off + news
        self.status.text = prompt

    def _render_tables(self, s) -> None:
        self.tables.clear_widgets()
        st = s.stats
        legend = {"Pile Completed": "P pile", "Won": "W won", "Dominant": "D dominant"}
        self.tables_caption.text = ("[b]Tables[/b] -- click to sit down   ("
                                    + "  ".join(legend[tier] for tier in s.tiers)
                                    + ", \u00b7 = not yet)")
        for n, spec in TABLES.items():
            done = s.tiers_done(n)
            marks = [tier[0] if tier in done else "\u00b7" for tier in TIERS if tier in s.tiers]
            who = f"{len(spec.opponents)} {spec.opponents[0]} \u00b7 {spec.stock}"
            b = Button(text=f"{n}  {''.join(marks)}\n[size=10sp]{who}[/size]", markup=True,
                       font_size="12sp", halign="center", background_normal="")
            if n in st.tables_won:
                b.background_color = (0.18, 0.55, 0.30, 1)
            elif n in s.unlocked_tables:
                b.background_color = (0.25, 0.45, 0.75, 1)
            else:
                b.background_color = (0.30, 0.30, 0.34, 1)
                b.disabled = True
            b.bind(on_release=lambda _w, n=n: self._action(f"/play {n}"))
            self.tables.add_widget(b)

    def _render_store(self, s) -> None:
        self.store.clear_widgets()
        if not s.store_slots:
            self.store.height = 0
            return
        # Eight slots in a small window are narrow: their text wraps.
        slot_w = (self.board.width - 110) / s.store_slots
        narrow = slot_w < 130
        size = "12sp" if slot_w > 75 else "10sp"
        dot, space = ("\n", "\n") if narrow else (" \u00b7 ", " ")
        self.store.height = 66 if narrow else 40
        self.store.add_widget(Label(text=f"AP Points: {s.points_left}", size_hint_x=None,
                                    width=110, font_size="12sp"))
        for slot in range(1, s.store_slots + 1):
            bought = slot in s.stats.bought
            refusal = None if bought else s.can_buy(slot)
            price = STORE_PRICES[slot - 1]
            shut = s.points < store_gate(slot)
            b = Button(text=f"Slot {slot}: bought" if bought else
                       f"Slot {slot}{dot}{price} point{'s' if price != 1 else ''}"
                       + (f"\nopens at {store_gate(slot)}{space}received" if shut else ""),
                       font_size=size, halign="center",
                       disabled=bought or refusal is not None or self.manager.ctx.disconnected)
            b.bind(on_release=lambda _w, n=slot: self._action(f"/buy {n}"))
            self.store.add_widget(b)


def s_turn(t) -> bool:
    return t.state is State.PLAYING and t.current == HUMAN


class BoManager(GameManager):
    base_title = f"Archipelago {GAME_NAME} Client"
    ctx: "BoContext"

    def build(self) -> Layout:
        container = super().build()
        self.game_view = BoView(self)
        self.game_tab = self.add_client_tab("AP Bo", self.game_view)
        Clock.schedule_interval(lambda _dt: self.game_view.refresh(), 1 / 4)
        return container
