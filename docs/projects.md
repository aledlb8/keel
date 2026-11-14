# Projects: parking, reopening and backups

Keel starts every terminal of every project at launch and resumes every agent
whose conversation it captured. Parking keeps a project you aren't using without
running anything in it; reopening brings back what you closed; backups bring
back the layout itself.

| | |
| --- | --- |
| Park a project | **Park this project** in the project's right-click menu (sidebar row or rail tile), in the **Project** menu, or from `Ctrl+P`. It has no shortcut. |
| Wake it | Select it and press Enter, or **Wake** on the card it shows, or **Wake this project** in the same menus. Adding a terminal to it wakes it too. |
| Reopen a closed pane or deck | `Ctrl+Shift+T`, **View › Reopen the closed pane**, or **Recently closed** in `Ctrl+P`. |
| Go back to where you were | `Shift+F8` (**Go › Go back**), and `Ctrl+Shift+F8` to go forward again. |
| Restore an earlier layout | **Help › Restore a backup…**, or **Restore a backup** under **More settings** in Preferences. |

## Parking

A parked project keeps its decks, layouts, pane names, folders, editor tabs and
captured conversations, but none of its terminals has a process. Parking asks
first when it would stop something, saying how many agents and shells stop and
naming any agent whose conversation was never captured, since that one starts a
new conversation on waking. Waking starts the terminals again the way a launch
does, each agent on the conversation it had.

In the sidebar a parked project keeps its place, with a fainter name, a moon and
no status marks; its rail tile's tooltip says "Parked · 4 terminals". Selecting it does
not wake it: the canvas shows "_name_ is parked", what is asleep in how many
decks, since when, and **Wake** (Enter). Its editor panes run nothing, so they
stay on the canvas with a slim parked bar under them, and the files and git
panel keep working. Selecting it, going back or forward to it, `Alt+1…9`, and
reopening a closed pane into it ("It starts when you wake the project.") leave
it asleep. The keys, the menu bar and `Ctrl+P` act on the editor the parked view
draws as focused, never on a hidden terminal, so splitting there opens another
editor and wakes nothing; `Alt+←/→/↑/↓` and `Ctrl+Tab` move only between the
editors, and **Even out every split** evens the editors while leaving the
terminals' sizes as they come back on waking. With no editors on the deck they
do nothing.

A parked project's panes are left out of everything that acts on running
terminals: status marks and alerts, `F8`, the agent board, the switcher's
terminal lists, peek, the away history, the activity trail, **Send to several
panes…**, the **Send to agent** picker, **Send when it finishes…**, the restore
count, hand-off, pop-out and windows of their own (parking brings its screens
home, and a parked deck never goes on one). A hand-off that was waiting for notes
when its project was parked stops before opening anything: "_project_ was
parked, so the handoff stopped before opening anything. Wake it and hand off
again." The usage meter doesn't count a parked project's panes as running CLIs.
The
main agent sees the project as parked and can't type into it or open a pane
there.

At launch, a project not opened for 14 days starts parked, and one toast names
what was left asleep ("Left _name_ asleep … Select it and press Enter to wake
it."). The project in front when Keel quit is never left asleep, nor one with a
deck in a window of its own, nor one with no terminals. A layout saved before
Keel recorded when projects were opened parks nothing: every project's clock
starts at that launch.

## Reopening

The last 15 closed panes and decks (a deck counts once, with its layout) are
kept in `keel.json`. A pane comes back in its project and deck, beside the pane
it sat next to, with its name, folder and profile; an agent whose conversation
was captured resumes it, and one that wasn't starts a new conversation and a
toast says so. Editor panes come back with their tabs. A deck comes back as a
new deck with its old name and layout. The close dialog says which will happen:
"Closing _name_ stops the agent. Reopen it with Ctrl+Shift+T to pick up the
conversation." Entries of a removed project are dropped.

Back and forward walk the last 50 places you went (a project, deck or pane), in
the main window's memory: `F8`, the switcher, the island, the sidebar, the
board, `Ctrl+1…9`, `Alt+1…9` and reopening all count. A place that no longer
exists is followed as far as it still does.

## Backups

`backups/`, beside `keel.json` in Keel's config folder, holds rolling copies of
the layout file:

| File | What |
| --- | --- |
| `keel-launch-1.json` … `-3` | The file each of the last three launches opened, newest first. Skipped when it is the same as the newest. |
| `keel-day-YYYY-MM-DD.json` | The file as it stood before the first save of each UTC day, for the last seven days. Today's is never pruned, and one dated after today (a clock set back) goes first. |
| `keel-replaced-<ms>.json` | The layout a restore or **Start empty** replaced, unless another backup already holds it byte for byte. The last three are kept, and, until Keel quits, so is the one holding the first layout this launch replaced, so trying several backups in a row never loses the layout you had before; the dialog marks these **Replaced by a restore**. |

Each keeps the time its layout was last saved. **Restore a backup** lists them
by that time with their project count, and **Open the backups folder**. Picking
one asks first; the layout open now is kept as a backup, every terminal
restarts, and agents pick up their conversations as they do at launch.

When `keel.json` can't be read at launch, Keel moves it aside as
`keel.json.broken-<seconds>` and pauses saving; the newest three such files are
kept, for up to thirty days, and the one just moved aside never goes. The panel
names a broken file only when this launch moved it aside; when `keel.json` is
simply gone, it says "keel.json is missing from the config folder." The
recovery panel says what happened and offers **Restore the most recent backup** (with when it was saved
and its project count), **Choose another backup (3)**, **Retry** when the file is
still there, and **Start empty**, which keeps the previous layout as a backup.

## How it works

| Part | File |
| --- | --- |
| What parking keeps and stops, auto-parking at launch | `src/lib/parking.ts`, `src/state/parking.ts` |
| The parked card and bar | `src/components/ProjectParked.tsx` |
| Closed panes and where they go back | `src/lib/closedPanes.ts` |
| Back and forward | `src/lib/history.ts`, `src/state/navigation.ts` |
| Taking, listing and restoring backups | `src-tauri/src/backups.rs`, `src-tauri/src/store.rs`, `src/lib/backups.ts`, `src/lib/recovery.ts` |
| The backups dialog and recovery panel | `src/components/BackupsDialog.tsx`, `src/components/RestoreChrome.tsx` |

Only the date is compared on the normal save path; the one copy a day costs a
read and a write. A restore saves the current layout first, swaps the file in
Rust, stops every terminal and reloads. Tests: `parking.test.ts`,
`parkingStore.test.ts`, `closedPanes.test.ts`, `closedPanesStore.test.ts`,
`history.test.ts`, `navigationStore.test.ts`, `backups.test.ts`,
`recovery.test.ts`, and the Rust tests in `backups.rs` and `store.rs`.
