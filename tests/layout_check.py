"""Does the AP Bo tab fit the window? Needs no display and opens no window.

ui_check.py runs at 1400x900, where a tab too tall for the client's own
800x600 still looked fine. This lays the real tab out at several sizes,
clicks a card through it, and checks that nothing you need is cut off.

    <AP checkout>/.venv/Scripts/python.exe tests/layout_check.py
"""

import logging
import os
import random
import sys
import types

AP = os.environ.get("AP_ROOT", "C:/Users/turtl/Archipelago")
os.environ.update(KIVY_NO_ARGS="1", KIVY_NO_FILELOG="1", KIVY_NO_CONSOLELOG="1",
                  KIVY_GL_BACKEND="mock", KIVY_WINDOW="none", SKIP_REQUIREMENTS_UPDATE="1")
sys.path.insert(0, AP)
os.chdir(AP)
logging.disable(logging.CRITICAL)

import ModuleUpdate  # noqa: E402

ModuleUpdate.update_ran = True

import kivy.core.window as window  # noqa: E402

assert window.Window is None, "a real window provider loaded"


class NoWindow(window.WindowBase):
    _win = types.SimpleNamespace(_get_gl_size=lambda: (800, 600))

    def create_window(self, *args):
        window.Window = self
        super().create_window(*args)

    def initialize_gl(self):
        from kivy.graphics.cgl import cgl_init
        cgl_init("mock")


window.Window = NoWindow(width=800, height=600)
# Only the tab is under test, and kvui opens the whole client.
kvui = types.ModuleType("kvui")
kvui.GameManager = object
sys.modules["kvui"] = kvui

from kivy.clock import Clock  # noqa: E402
from kivy.input.motionevent import MotionEvent  # noqa: E402
from worlds.apbo.client import game_manager as gm  # noqa: E402
from worlds.apbo.client.session import BoSession  # noqa: E402

sys.stderr = sys.__stderr__  # Kivy's own swallows tracebacks
failures: list[str] = []


def check(condition, message):
    if not condition:
        failures.append(message)
        print(f"FAIL {message}")


def cards(row):
    """What is in a row, left to right, without the spacers that center it."""
    return [w for w in reversed(row.children) if type(w) is not gm.Widget]


def settle():
    for _ in range(6):
        Clock.tick()


class Click(MotionEvent):
    def __init__(self, pos):
        super().__init__("test", 1, {}, is_touch=True, type_id="touch")
        self.x, self.y = self.ox, self.oy = self.px, self.py = self.pos = pos
        self.button = "left"
        self.profile = ["pos", "button"]


def click(view, widget):
    touch = Click(widget.to_window(*widget.center))
    view.dispatch("on_touch_down", touch)
    touch.grab_current = None
    for ref in list(touch.grab_list):
        # As Kivy's event loop does: a grabbed touch arrives in the widget's
        # own coordinates, wherever the scroll has put it.
        touch.push()
        touch.apply_transform_2d(ref().parent.to_widget)
        touch.grab_current = ref()
        ref().dispatch("on_touch_up", touch)
        touch.pop()
    settle()


# The tab's own size inside windows of these sizes.
for name, size in (("640 wide", (628, 475)), ("640 wide and tall", (628, 900)),
                   ("800x600", (788, 475)), ("1024x768", (1010, 640)), ("1280x720", (1268, 595)),
                   ("1400x900", (1388, 775)), ("1920x1080", (1900, 950))):
    s = BoSession({"checks_per_table": 3, "store_slots": 8}, random.Random(3))
    s.set_items([f"Table {i} Unlocked" for i in range(1, 11)] + ["Hand Size Upgrade"] * 2
                + ["Bo Card"] * 4 + ["Mulligan", "Spare Wild"])
    ctx = types.SimpleNamespace(session=s, notices=[], feed=[], session_ready=True, disconnected=False,
                                report_events=lambda quiet=False: None)
    view = gm.BoView(types.SimpleNamespace(ctx=ctx, commandprocessor=lambda command: None))
    view.size = size
    settle()

    def draw():
        view.refresh(force=True)
        settle()

    def shown(what, *parts):
        for part in parts:
            w = getattr(view, part)
            y = w.to_window(*w.pos)[1] - view.scroll.to_window(*view.scroll.pos)[1]
            check(y >= -1 and y + w.height <= view.scroll.height + 1, f"{name}, {what}: {part} is cut off")

    draw()
    shown("no game", "tables", "store", "status")
    s.start(10)  # three opponents, and four Bo Cards on top of a hand of 7
    check(len(s.table.seat.hand) == 11, "the test needs a full hand")
    ctx.notices[:] = ["Disconnected. Nothing you play counts until you reconnect.",
                      "Build pile 1 needs a 3, not an 8.", "Trap: Stacked Stockpile: +3 cards on your stockpile"]
    draw()
    shown("playing", "header", "opponents", "builds", "mine", "hand", "news", "status", "actions")
    for part in ("header", "subheader", "news", "status"):
        w = getattr(view, part)
        check(w.texture_size[1] <= w.height + 1, f"{name}: the text of {part} is cut off")
    for part in ("opponents", "builds", "mine", "hand", "actions"):
        row = cards(getattr(view, part))
        check(max(c.right for c in row) <= view.board.right + 1, f"{name}: {part} runs over the side")
        if part != "actions":
            row = [c for c in row if not isinstance(c, gm.Label) or isinstance(c, gm.Button)]  # not the deck info
            middle = (row[0].x + row[-1].right) / 2
            check(abs(middle - view.board.center_x) <= 2, f"{name}: {part} is {middle - view.board.center_x:+.0f} off center")
    for box in view.opponents.children:
        if type(box) is not gm.Widget:
            name_line = box.children[-1]
            check(name_line.texture_size[0] <= box.width, f"{name}: {name_line.text!r} is wider than its cards")
            check(name_line.texture_size[1] <= name_line.height + 1, f"{name}: {name_line.text!r} is cut off")
            row = cards(box.children[0])
            check(row[-1].right <= box.right + 1, f"{name}: an opponent's cards run over the side")
    for many in (3, 60):
        ctx.feed[:] = [f"LINE{i:02d} CPU 1 plays 3 from the stockpile onto build pile 1" for i in range(many)]
        draw()
        feed, box = view.feed, view.feed_scroll
        top, bottom = (feed.to_window(0, y)[1] for y in (feed.top, feed.y))
        low, high = box.to_window(0, box.y)[1], box.to_window(0, box.top)[1]
        check(low - 1 <= bottom and f"LINE{many - 1}" in feed.text.replace("LINE0", "LINE"),
              f"{name}: the newest of {many} log lines is cut off")
        check(feed.height > box.height or abs(top - high) <= 1, f"{name}: a short log does not start at the top")
        check(feed.height <= box.height or abs(bottom - low) <= 1, f"{name}: a long log is not at its newest line")
    ctx.disconnected = True  # the longest news line there is
    ctx.notices[:] = ["You take back your last play."]
    draw()
    check("Disconnected" in view.news.text, f"{name}: a click hid that you are disconnected")
    shown("disconnected", "header", "hand", "news", "status", "actions")
    for button in view.store.children:
        check(button.texture_size[0] <= button.width + 1 and button.texture_size[1] <= button.height + 1,
              f"{name}: the text of {button.text!r} is cut off")
    ctx.disconnected = False
    click(view, cards(view.hand)[0].children[0])
    check(view.selected == ("hand", 0), f"{name}: a click on the first hand card selected {view.selected}")
    ctx.notices.clear()
    view.selected = None
    draw()
    at = view.actions.y - view.board.top
    s.discard(0, 0)
    draw()
    if s.my_turn:
        shown("opponents moved", "actions", *(["recap"] if size[0] > 700 else []))  # below that it scrolls
        check(view.recap.text == s.recap and s.recap.count("CPU ") == 3, f"{name}: the recap says {view.recap.text!r}")
        check(view.actions.y - view.board.top == at, f"{name}: the recap moved the buttons")
        ringed = [w for w in view.opponents.walk() if isinstance(w, gm.Framed) and tuple(w._color.rgba) == gm.CHANGED]
        check(len(ringed) >= 1, f"{name}: no opponent's discard is ringed")
    s.forfeit()
    s.settle()
    draw()
    shown("game over", "tables", "store", "status")
    s.start(9)
    draw()
    shown("next game", "header", "hand")
    spare = view.actions.to_window(*view.actions.pos)[1] - view.scroll.to_window(*view.scroll.pos)[1]
    print(f"{name}: {spare:.0f} px below the buttons, cards {view.card_h} px, log {'below' if view.width < gm.NARROW else 'beside'} the board")

# Narrowed and widened again: the opponents and the hand follow.
view.size = (1388, 775)
settle()
wide = cards(view.opponents)[0].width
view.size = (600, 775)
settle()
for part in ("opponents", "hand"):
    check(cards(getattr(view, part))[-1].right <= view.board.right + 1, f"narrowed: {part} runs over the side")
view.size = (1388, 775)
settle()
check(cards(view.opponents)[0].width == wide, "widened again: the opponents stayed narrow")

# A reconnect takes the table a moment before the tab redraws.
for press_pile in (view.click_build, view.click_discard):
    table, view.selected = s.table, ("hand", 0)
    s.table = None
    press_pile(0)
    settle()
    check(view.selected is None, "a card is still selected after a reconnect")
    s.table = table
    draw()

# Shortcuts keep out of text boxes and popups.
view.manager.commandprocessor = lambda command: ran.append(command)
view.manager.screens = types.SimpleNamespace(current_tab=types.SimpleNamespace(content=view))


def press(char, modifiers=(), scancode=0):
    handled = view._on_key(None, ord(char) if len(char) == 1 else 27, scancode, char, list(modifiers))
    settle()
    return handled


ran = []
view.selected = None
s.auto_stock = False
press("1")
check(view.selected == ("hand", 0), "1 selects the first hand card")
press("d")
check("Press 1-4 for a discard pile" in view.status.text, "D says it waits for a number")
press("1")
check(ran == ["/discard 1 1"], f"D then 1 discards the selected card: {ran}")
ran.clear()
s.table.seats[0].hand[0] = 0  # a wild: it fits all four piles
view.selected = None
draw()
for what, press_it in (("click", lambda: click(view, cards(view.hand)[0].children[0])), ("key", lambda: press("1"))):
    press_it()
    check(view.selected == ("hand", 0), f"a {what} selects the card")
    press_it()
    check(view.selected is None and not ran, f"a second {what} only deselects it: {view.selected}, {ran}")
# A French keyboard types "&" on the 1 key and "\u00b2" beside it.
press("&", scancode=30)
check(view.selected == ("hand", 0), "the 1 key on a French keyboard selects nothing")
press("\u00b2", scancode=53)
press("&", ["shift"], scancode=30)
check(ran == ["/discard 1 1"], f"Shift and the 1 key on a French keyboard: {ran}")
ran.clear()
view.selected = None
draw()
# B or D, then the mouse instead: the next number is a hand card again.
press("d")
click(view, cards(view.hand)[0].children[0])
check("Press 1-4" not in view.status.text, "a click left D waiting")
press("2")
check(view.selected == ("hand", 1) and not ran, f"D, a click, then 2: {view.selected}, {ran}")
press("2")
# A click that can do nothing says why, and the wrong pile keeps the card.
build = lambda i: cards(view.builds)[i].children[0].children[0]
click(view, build(0))
check("Select a card first" in view.news.text, f"a build pile with nothing selected: {view.news.text!r}")
click(view, cards(view.mine)[1].children[0].children[0])
check("Select a hand card first" in view.news.text, f"an empty discard pile: {view.news.text!r}")
s.table.seats[0].hand[1] = 9
draw()
press("2")
check(not view.news.text, f"old news after picking a card: {view.news.text!r}")
click(view, build(0))
check(view.selected == ("hand", 1) and ran == ["/p h2 1"], f"the wrong build pile dropped the card: {view.selected}, {ran}")
ran.clear()
marks = lambda row: [f.mark for c in reversed(row.children) for f in (c, *getattr(c, "children", ())) if isinstance(f, gm.Framed)]
check("fits" in marks(view.hand) and "target" not in marks(view.builds), f"marks: {marks(view.hand)}, {marks(view.builds)}")
press("1")
check(marks(view.builds) == ["target"] * 4, f"a wild has no arrow on every pile: {marks(view.builds)}")
press("1")
press("1")
click(view, cards(view.builds)[2].children[0].children[0])
check(ran == ["/p h1 3"], f"the pile that was clicked gets the card: {ran}")
view.manager.server_connect_bar = types.SimpleNamespace(focus=True)
view.selected = None
check(not press("1") and view.selected is None, "typing in the address bar played a card")
view.manager.server_connect_bar.focus = False
view._action("/forfeit")
settle()
check(not press("1") and view.selected is None, "a key played a card behind an open popup")
check(not press("\x1b"), "Esc is kept from an open popup")
popup = window.Window.children[0]
check(isinstance(popup, gm.Popup), f"no popup is open: {popup}")

print(f"layout: {len(failures)} failures")
sys.exit(1 if failures else 0)
