# Screens: decks in windows of their own

Keel has one main window and as many more as you have monitors for. Any deck
can go into a window of its own, a *screen*, and sit on any monitor. Every
window shows the same projects; a deck is only ever in one of them, and the
agents in it keep running wherever it goes.

## Opening one

| | |
| --- | --- |
| A deck in its own window | **Open in its own window** in the deck's right-click menu, **View › Open the deck in its own window**, or `Ctrl+Shift+N` for the deck in front. It opens filling the primary monitor. |
| Send a deck to the next monitor | `Ctrl+Alt+Shift+←/→/↑/↓`. If a screen is already on that monitor it shows the deck, the deck's old window closes, and what that screen showed goes back to the main window (a popped-out pane's deck moves the same way, and goes home when the window it moved to closes); if the main window is there the deck goes back to it; otherwise a new window fills that monitor. |
| Go to the window on the next monitor | `Ctrl+Alt+←/→/↑/↓`. Works between two Keel windows side by side on one monitor too. |
| Pop a pane out | **Pop out** in a pane's menu. The pane gets a small window of its own in the far corner of the window it came from, kept above other windows (the pin in its bar turns that off). Closing it puts the pane back on the deck it came from, still running; so does **Close deck** on the deck made for it, which asks nothing and lists nothing under **Recently closed**, unless the deck it came from is gone or in a window of its own, when it closes like any other. |
| The agent board | **Go › Agent board**. A small window listing every agent in every project and window, with a **History** tab of what they did. It can float too, and comes back where you left it. See [below](#the-agent-board). |

The main window never shows a deck a screen has. When its own deck leaves it
moves to the next deck of the project; when every deck of a project is out, it
says where they went and offers to bring them back. Selecting a deck that is in
another window, from the sidebar, the status bar or `Ctrl+1…9`, brings that
window forward instead. In the status bar's deck pills (shown when a project has
more than one deck), a deck in a window of its own has ↗ after its number, and a
deck other than the one in front with an agent that needs you has a status mark
in its corner, for the most urgent one.

A screen's bar has the deck's name, a menu to show another deck of the same
project there, a search button, the agents waiting on you ("_name_ needs input",
or "3 agents waiting"; click to go to the next), a pin to keep it on top, and a
button to send the deck back to the main window. Closing a screen does the same.

Inside a screen, `Ctrl+P` (or the search button) opens the switcher with the
same terminals, decks, projects, waiting agents and recently closed panes as in
the main window. Its actions are the screen's own pane, deck and project menus,
plus **Send the deck to the next screen**; files and the menu bar's commands
are only in the main window's switcher. Going somewhere or reopening a pane is
handed to the main window. `F8`, `Shift+F8`, `Ctrl+Shift+T`, `Alt+←/→/↑/↓` and
`Ctrl+1…9` (which shows that deck in this screen) work there too, held keys act once, and closing a running agent, a busy shell or an editor tab with unsaved changes asks first, as in the main window.

A parked project has nothing running to show: parking it brings its decks home
from their screens and its popped-out panes back to their decks, and while it is
parked none of its decks can open in a window of its own or pop out. Sending a
parked deck toward another monitor does nothing, except toward the main
window's, where it only brings the project to the front, still asleep; the
switcher doesn't offer it. See [projects](projects.md).

## The agent board

The board has two tabs, **Agents** and **History**.

**Agents** groups every agent in every awake project, plain shells left out:

| Group | Holds |
| --- | --- |
| **Waiting on you** | Agents that asked something, stopped on an error, or finished, in that order and oldest first within each. The right side says how long ago ("4m ago"). |
| **Working** | Agents in a turn. The right side reads "Working 4m", or "Quiet 12m" once it has printed nothing for 5 minutes. |
| **Idle** | Agents at their prompt. |
| **Exited** | Panes whose agent process has ended. |

Under each title is a line saying what the agent is doing ("Editing
src/state/store.ts", "Running pnpm check", "Thinking") or, once it stops, the
first line of what it last said, for Claude Code, Codex and Grok Build panes
whose conversation is linked (see [agent activity](agent-activity.md#activity-trail)).
Then comes the project, "project / deck" when it has several decks, and "own
window" for a deck in a screen. Click a row to go to it; Back (`Shift+F8`)
returns. The clocks move every 30 seconds while the board is visible.

**History** lists what agents did, newest first, under "Since you were last
here" and "Earlier": each finish, stop on an error, question and exit, as
"Finished after 12m · project / deck" with the agent's last line under it when
Keel follows its conversation (an update in the next five seconds, before a new
turn starts, brings that line up to date). A question from the pane you were
looking at is not listed. The tab counts the entries you haven't seen; being at
a pane marks its entries seen, and a pane's entries are marked seen when it
closes or its project is parked, its rows then ending "· closed" or "· parked"
and no longer going anywhere. The last 300 entries are kept, in memory only.

**Peek** at an agent's screen without going to it:

| | |
| --- | --- |
| From the board | Rest the pointer on a row for 0.4 seconds, or focus it and press `Ctrl+Space`. |
| From `Ctrl+P` | `Ctrl+Space` on a highlighted terminal row (the footer says **Ctrl Space to peek**). The first Esc closes the peek, the second the switcher. |
| From the island | Rest the pointer on the waiting agents. |

A peek shows the last 14 rows of the pane's screen, its title, project and deck,
its status in words, and **Go to it**. It is read from Rust's copy of the
terminal, so it works for panes on decks no window is drawing, and is read again
once a second while it stays open.

An agent waiting on you gets an **answer bar** in its peek. Type in the field
("Type an answer, or Enter to accept") and Enter pastes it and submits; or press
one of the keys under it, **Enter**, **Esc**, **↑**, **↓** and **1** to **9**,
which are sent as key presses. From the field, `Alt+1…9`, `Alt+Enter` and
`Alt+↑/↓` always press the key, Enter and the arrows do while the field is
empty, and `Shift+Esc` sends Esc (plain Esc closes the peek). Before anything is
sent the screen is read again, and if the agent is no longer asking the same
question nothing is sent: "It moved on before this was sent, so nothing was
sent."

**While you were away.** Coming back after 30 seconds with no Keel window
focused, the island says what happened meanwhile, most urgent first: "While
you were away: 2 need you, 1 failed, 5 finished, 1 exited". It goes on the next
key or click; clicking it opens the board on **History**.

## Monitors coming and going

Where every window is, is kept for each set of monitors: their sizes and
positions, not their names, which Windows renumbers. Launching Keel, or
plugging in or unplugging a monitor, puts the windows back the way they were
the last time those monitors were attached. On a set Keel has not seen before,
screens whose monitor is gone fold back into the main window and the rest stay;
a popped-out pane whose window goes this way returns to the deck it came from.
A parked project's decks stay home.

## How it works

Rust keeps every pane's terminal: its screen, its scrollback and the modes the
program set, in an `alacritty_terminal` grid, with older history archived as
encoded rows (`src-tauri/src/vt.rs`). The main window starts every pane's
process whether or not anything draws it (`src/lib/supervisor.ts`). A window
that wants to draw a pane attaches to it and is sent a replay of the whole
terminal before any new output; the window that drew it before is sent nothing
more. With no window attached, Rust answers the program's terminal queries
itself.

So a window only holds terminals for what it shows. Each keeps xterms for the
deck on screen and the two shown just before it; every other deck has no xterm,
no scrollback in the webview and no WebGL context, and replays in a few
milliseconds when it comes back.

What the main window needs to know about a pane, that it printed, what its
screen says for agent status, the title and folder its shell reported, and
agent hooks, comes from Rust to the main window whichever window draws it.

The main window holds Keel's state and saves it. A screen's store mirrors it:
the main window sends the parts that changed, and every action taken in a
screen is sent to the main window to run (`src/lib/mirror.ts`). Closing the
main window quits Keel and every screen with it.

| Part | File |
| --- | --- |
| The board window, its groups and rows | `src/BoardApp.tsx`, `src/lib/board.ts` |
| History and the away note | `src/lib/agentLog.ts`, `src/state/agentLog.ts`, `src/components/AgentHistory.tsx`, `src/components/AwayNote.tsx` |
| Peek and the answer bar | `src/lib/peek.ts`, `src/components/peek/` |
| A screen's bar and switcher | `src/ScreenApp.tsx`, `src/components/switcher/commands.ts` |

The main agent on Telegram can arrange them too: `list_windows` says which
monitor each window is on, and `show_deck` puts a deck on a monitor or back in
the main window.
