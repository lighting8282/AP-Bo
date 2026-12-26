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

failures: list[str] = []


def check(condition, message):
    if not condition:
        failures.append(message)
        print(f"FAIL {message}")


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
for name, size in (("800x600", (788, 475)), ("1024x768", (1010, 640)), ("1280x720", (1268, 595)),
                   ("1400x900", (1388, 775)), ("1920x1080", (1900, 950))):
    s = BoSession({"checks_per_table": 3, "store_slots": 8}, random.Random(3))
    s.set_items([f"Table {i} Unlocked" for i in range(1, 11)] + ["Hand Size Upgrade"] * 2
                + ["Bo Card"] * 4 + ["Mulligan", "Spare Wild"])
    ctx = types.SimpleNamespace(session=s, notices=[], feed=[], session_ready=True,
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
        cards = [c for c in getattr(view, part).children if type(c) is not gm.Widget]
        check(max(c.right for c in cards) <= view.board.right + 1, f"{name}: {part} runs over the side")
    click(view, view.hand.children[-1].children[0])  # children run last to first
    check(view.selected == ("hand", 0), f"{name}: a click on the first hand card selected {view.selected}")
    s.forfeit()
    s.settle()
    draw()
    shown("game over", "tables", "store", "status")
    s.start(9)
    draw()
    shown("next game", "header", "hand")
    spare = view.actions.to_window(*view.actions.pos)[1] - view.scroll.to_window(*view.scroll.pos)[1]
    print(f"{name}: {spare:.0f} px below the buttons, cards {view.card_h} px, log {'below' if view.width < gm.NARROW else 'beside'} the board")

print(f"layout: {len(failures)} failures")
sys.exit(1 if failures else 0)
