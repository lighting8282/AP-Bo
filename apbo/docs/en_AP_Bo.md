# AP Bo

AP Bo is a stockpile card game against computer opponents, for Archipelago. Items unlock tables and make you
stronger; winning, finishing build piles and playing stockpile cards send checks.

- **Download:** [latest release](https://github.com/lighting8282/AP-Bo/releases/latest)
  (`apbo.apworld` and a template `AP_Bo.yaml`). Needs Archipelago 0.6.7 or newer.
- **Play in the browser:** https://lighting8282.github.io/AP-Bo/ (works on phones)

## The game

The deck has 162 cards: 12 each of 1-12, plus 18 wild Bo cards.

- **Build piles:** four shared piles, each built from 1 up to 12. A wild counts as
  whatever number the pile needs next. A pile that reaches 12 is set aside, and set-aside
  piles are shuffled back in when the deck runs out.
- **Your cards:** a stockpile with its top card face up; a hand, refilled at the start of
  each turn and again whenever you play it empty; and discard piles you can play from the top of.
- **Turns:** a turn ends when you discard a hand card onto one of your discard piles.
- **Winning:** the first player to play their last stockpile card wins.
- **Called games:** if the deck, the set-aside piles and every hand run out, and nobody can play or
  everyone passes in a row, the game is called with nobody out. A called game is not a loss.

## How to play it

- **Desktop client:** put `apbo.apworld` in `custom_worlds`, open **AP_Bo Client**
  from the Launcher, connect, and use the **AP Bo** tab.
- **Web client:** use the link above. *Just play* plays without a server.
  - It can only connect to secure (`wss://`) rooms, such as archipelago.gg. A room hosted
    on your own PC needs the desktop client or a locally served copy of the page.
  - It shares its save with the desktop client, so you can switch between them on one slot.
  - It fills in the last server and slot you joined, and has a button for each of the last three rooms
    you joined: one click reconnects, and the ✕ beside it takes the room off the list. Passwords are never
    saved, so a room that has one asks for it again.

## Tables

Each table is unlocked by its own item.

| Table | Opponents | Stockpile size | Power needed to win (in logic) |
|---|---|---|---|
| 1 | 1 easy | 10 | 0 |
| 2 | 2 easy | 10 | 0 |
| 3 | 1 normal | 10 | 2 |
| 4 | 3 easy | 15 | 0 |
| 5 | 2 normal | 15 | 4 |
| 6 | 1 hard | 15 | 2 |
| 7 | 3 normal | 20 | 4 |
| 8 | 2 hard | 20 | 4 |
| 9 | 3 hard | 25 | 6 |
| 10 | 3 hard | 30 | 6 |

- **Opponent levels:**
  - **Easy** players play the numbers that fit (never a wild from their hand) and discard at random.
  - **Normal** players look a few moves ahead for a way to play their stockpile card, save wilds
    and stack their discards in order.
  - **Hard** players do the same, but look further ahead and avoid setting up the next player.
- **Starting tables:** you start with 1-3 of the easy tables (1, 2 and 4) unlocked,
  depending on `starting_tables`. Which ones is random.
- **Power** is how many power items you hold in total, of any kind, except that only 2 Bo Cards
  count. At the tables that need power, at least one of the items must be a Stockpile Shrink or a
  Hand Size Upgrade; the rest can be any mix. The Dominant check at a table needs 2 more power than
  winning there.
- **Where the numbers come from:** win rates measured by simulation, with the computer
  playing your seat. With no items, Table 9 is about 24% and Table 10 about 23%; with every
  power item at its cap, Table 9 is about 80% and Table 10 about 78%.

## Items

### Progression

Extra Discard Pile, Hand Size Upgrade, Bo Card and Stockpile Shrink are the power items.

| Item | Copies in pool (option) | Effect |
|---|---|---|
| Table 1-10 Unlocked | one each, minus your starting tables | Lets you sit at that table |
| Extra Discard Pile | 0-2 (default 2) | +1 discard pile. You start with 2; max 4. |
| Hand Size Upgrade | 0-2 (default 2) | +1 hand size. You start with 5; max 7. |
| Bo Card | 0-4 (default 3) | One wild dealt into your hand at the start of every game, on top of your hand size. Later refills only fill up to your hand size, so a wild you keep takes a hand slot. |
| Stockpile Shrink | 0-3 (default 3) | Your stockpile has 2 fewer cards, down to a minimum of 5. Opponents are unaffected. |
| AP Point | as many as the store needs | Spent in the store |

If the power-item options are set too low for logic to be beatable, generation raises them
automatically: to at least 8 power in total with `checks_per_table: 3`, otherwise at least 6. Only
2 Bo Cards count toward those totals.

### Filler (single-use, kept until you use them)

- **Mulligan:** redraw your opening hand, before your first move. Any wilds you hold are kept.
- **Spare Wild:** add a wild to your hand at any point on your turn.

### Traps

`trap_chance` (default 10%) is the chance of a trap replacing a filler item. Each trap hits
only your next game, then it is used up.

- **Stacked Stockpile:** +3 cards on your stockpile.
- **Locked Discard:** one of your discard piles is locked.
- **Rival Wild:** every opponent starts with an extra wild. Easy opponents never play a wild from
  their hand, so it only matters at tables with normal or hard opponents.

## Locations

### Per table

There are 10 tables. `checks_per_table` sets how many of these each table has, in this order:

1. **Table N - Pile Completed:** finish a build pile at that table, by playing its 12 or a wild in
   its place. This counts mid-game, even if you lose.
2. **Table N - Won:** win at that table.
3. **Table N - Dominant:** win while every opponent still holds at least a third of their stockpile.

### Milestones

There are 20 milestone checks, counted across all tables. In logic, the higher ones (Games Won 12+, Stockpile
Cards Played 150+ and Build Piles Completed 15+) need 2 power or a table you didn't start with;
the rest need nothing. Games Won 16 and 20 and Stockpile Cards Played 200 take the longest, so they
hold only filler and traps whenever the item pool has enough of those to spare. A check you name in
`priority_locations` or an item plando is left open for anything.

- **Games Won:** 1, 2, 3, 5, 8, 12, 16, 20
- **Stockpile Cards Played:** 10, 25, 50, 100, 150, 200
- **Build Piles Completed:** 1, 3, 6, 10, 15, 25

### Store

Store Slot 1-8 (`store_slots`, 0-8, default 4), bought with AP Points.

- **Prices:** 1, 1, 1, 1, 2, 2, 3, 3.
- **When a slot opens:** once you have *received* as many points as the cheapest slots up to
  that one would cost (for example, Slot 5 opens at 6 points received). This means you can
  buy slots in any order.
- **Points in the pool:** the slots' total price plus 2 spare.

### Counts

The default settings give 44 locations (20 table checks, 20 milestones, 4 store slots). The
range is 30 (`checks_per_table: 1`, no store) to 58 (3 checks per table, 8 store slots).

Checks are sent the moment you earn them, including mid-game for piles and stockpile
milestones, not only when a game ends.

## Goals (`goal`)

- **table_ten** (default): win at Table 10.
- **all_tables:** win at all 10 tables.
- **games_won:** win `games_to_win` games (3-20, default 10) at any tables.

## Options

| Option | Range | Default |
|---|---|---|
| goal | table_ten / all_tables / games_won | table_ten |
| games_to_win | 3-20 | 10 |
| starting_tables | 1-3 | 2 |
| checks_per_table | 1-3 | 2 |
| store_slots | 0-8 | 4 |
| discard_pile_items | 0-2 | 2 |
| hand_size_items | 0-2 | 2 |
| bo_card_items | 0-4 | 3 |
| stock_shrink_items | 0-3 | 3 |
| trap_chance | 0-100 | 10 |
| death_link | on/off | off |

Presets:

- **quick:** games_won goal with 5 wins, 1 check per table, 3 starting tables, 2 store slots, no traps.
- **marathon:** all tables, 3 checks per table, 1 starting table, 8 store slots, 30% traps.

## DeathLink

A death is a lost game: an opponent wins, or you forfeit (in the web client, picking another
table mid-game forfeits). A game called with nobody out is not a loss and sends no death. Neither does a
game lost while disconnected from the room: only play while connected counts.

When someone else dies, your current game is forfeited; if you are between games, nothing
happens. When you lose a game, everyone linked dies. A game you lost because of an incoming
death does not send one back.

## Client features

Both the desktop client and the web client have these, except where noted.

### Playing

- **Tap to play:** tap a card and the piles it fits light up; tap a pile to play there.
  Nothing is played until you choose the pile. Tapping the selected card again deselects it.
- **Discard to end your turn:** select a hand card, then tap one of your discard piles.
- **Hint:** says the suggested move. The web client also highlights it.
- **Undo:** works within your turn, but not past a stockpile play, newly drawn cards or a discard.
- **Auto turn / Auto game:** the computer plays your turn, or the rest of the game.
- **Auto-stock:** plays a stockpile number card automatically whenever it fits. Wilds on your
  stockpile still wait for you.

### Screen and saves

- Each table button shows its opponents and stockpile size, and P / W / D marks for the checks
  you have done there (a dot for one not done yet).
- The log shows every opponent move. The web client's log also shows items sent and received in the room.
- The web client has four color schemes: Garden felt, Warm linen, Clear sky and Lavender dusk.
  Switch with **Colors** at the top of the page (🎨 on a phone) at any time, even mid-game. Your browser remembers it.
- Your stats are saved on the Archipelago server, so they carry over between sessions and
  between the desktop and web clients.

### Keyboard

1-9, 0 and - select hand cards 1-11, S the stockpile, Shift+1-4 (or D then 1-4) your discard piles,
B then 1-4 a build pile, H hint, U or Ctrl+Z undo, A auto turn, Esc deselect.

## FAQ

**Is this a known card game?**
Yes. It uses the rules of a well-known stockpile card game, named in the note at the end, with an
Archipelago layer on top: tables, items and checks. It's an unofficial fan project.

**Do I need an Archipelago room to play?**
No. In the web client, *Just play* opens every table with four discard piles and no server.
Free play keeps its own stats in your browser and sends no checks.

**Can I play on my phone?**
Yes. Use the web client. It works on screens down to 320 pixels wide.

**Why can't the web client connect to my room?**
Browsers only allow secure (`wss://`) connections from a secure page. Rooms on archipelago.gg
work; a room hosted on your own PC needs the desktop client.

**Can I switch between the desktop and web clients?**
Yes. Your stats are saved on the Archipelago server, so both clients pick up where the other
left off on the same slot.

**My game ended with nobody winning. Did I lose?**
No. When there is nothing left to draw and nobody can play, or everyone passes in a row, the game is
called.
A called game is not a loss, sends no DeathLink and doesn't count as a game played.

**Does leaving a game count as a loss?**
Forfeiting does, and it sends a DeathLink if it's on. So does picking another table mid-game in
the web client; the desktop client makes you finish or forfeit first. Reloading the page, closing
the client, or switching to another room or *Just play* drops the game without counting it.

**Do I have to win to get the Pile Completed check?**
No. It's sent the moment you finish a build pile, even if you lose that game.

**A table is in logic but I keep losing. Is something wrong?**
No. In logic means the table can be won with the power you have, not that every game is won.
Tables 7, 9 and 10 are the hardest: even with every power item, expect to lose about one game in five.
Each try is a fresh deal, so keep playing.

**Which items make me stronger?**
The four power items: Extra Discard Pile, Hand Size Upgrade, Bo Card and Stockpile Shrink.
Stockpile Shrink helps most. Only 2 Bo Cards count toward power in logic; the third and fourth still
help in play, but add much less.

**When can I use a Mulligan or a Spare Wild?**
A Mulligan works only before your first move of a game, or once you've undone that move. A Spare
Wild works any time on your turn. Both are kept until you use them.

**How long does a trap last?**
One game. A trap applies to your next game, then it's used up.

**Why can't I buy a store slot?**
Each slot opens once you have *received* enough AP Points in total; spending points doesn't
close it again. Slot 5, for example, opens at 6 points received. Each slot's button shows its price
and, until then, when it opens.

**Can I play while disconnected?**
You can, but only play while connected counts. If the room drops, both clients tell you, and you
can play on, but nothing sends checks or a DeathLink, and the store is closed. Reconnecting drops the game on the table and
reloads your saved stats from the room; items you used while disconnected come back. The desktop
client reconnects by itself, so there a short drop ends your game (it says so).

---

AP Bo uses the rules of the card game Skip-Bo, a trademark of Mattel. This is an unofficial fan project, not affiliated with or endorsed by Mattel.
