# Terminals

Every pane that isn't an editor is a terminal. Keel takes a few keys for itself,
turns printed links and file paths into things you can open, and lets you hand
an agent a file or a screenshot without typing its path.

## Keys

| Key | In a terminal |
| --- | --- |
| `Ctrl+C` | Copies the selection and clears it when there is one; otherwise interrupts the program, as always. |
| `Ctrl+Shift+C`, `Ctrl+Insert` | Always copy, and never interrupt. |
| `Ctrl+V`, `Ctrl+Shift+V`, `Shift+Insert` | Paste. With only an image on the clipboard, paste a path to it (see [Files and screenshots](#files-and-screenshots)). |
| `Shift+Enter` | In a pane running an agent, a new line in the prompt: it sends a line feed, the byte `Ctrl+J` sends. In a plain shell it is Enter. |
| `Ctrl+F` | **Find in scrollback**. While the find bar is open, Enter and Shift+Enter, `F3` and `Shift+F3`, and `Ctrl+G` move between matches, and Esc closes it. With it closed, `Ctrl+G` and `F3` go to the program. |
| `Ctrl+R` | On Windows, reaches the terminal when the terminal has focus, for history search. Elsewhere it is blocked, as are `F5` and `Ctrl+Shift+R` everywhere, so nothing reloads the window. |
| `Ctrl+Shift+Q` | **Send the next key to the terminal**: the next key you press in that pane skips every Keel shortcut and reaches the program as typed, so `Ctrl+O` or `Ctrl+T` gets to Claude Code. The header says **Next key goes to the terminal** until then; Esc, leaving the pane, or 4 seconds cancels it. Also **Send key to terminal** in the terminal's right-click menu. |
| `Shift+F10`, the Menu key | Open the pane's menu. |

Keel's own shortcuts are taken before the terminal sees them, including `Ctrl+T`,
`Ctrl+W`, `Ctrl+N`, `Ctrl+O`, `Ctrl+P`, `Ctrl+B`, `Alt+←/→/↑/↓`, `Alt+1…9`,
`Shift+F8` and `F8`. `Ctrl+Shift+A` and `Ctrl+PageUp/PageDown` only act in an
editor, and `Ctrl+Shift+L` only in a pane running an agent, so a terminal
otherwise gets them. Every one of these can be rebound under **Help › Keyboard
shortcuts**. A key a shortcut took stays the shortcut's until you let it go:
holding it acts once, and its repeats do nothing, even when the shortcut moved
you to another pane or window. While the deck overview is open, the pane
shortcuts (close, fullscreen, splits, **Even out every split**, moving and
focusing panes, the editor's next and previous file, **Send the next key to the
terminal**, **Send a message when the agent finishes**, rename, the pane's menu)
do nothing and don't reach the hidden terminal either; a deck number,
`Alt+1…9`, Back and Forward, `F8` and `Ctrl+Shift+T` leave the overview and act.
In a diff, `Alt+↑/↓`, `F7` and `Shift+F7` step through the changes rather than
moving the focus.

The terminal's right-click menu has **Copy**, **Open in editor** (when the
selection holds a path), **Paste**, **Select all**, **Find in scrollback**,
**Clear scrollback** and **Send key to terminal**, then the pane's own menu.

Closing a plain shell that has something running under it asks first ("Closing
_name_ stops what is running in it."); an idle shell closes at once. Screen
windows and the agent board ask the same way, and where no question can be
asked Keel says "Couldn't ask first, so nothing changed". A paste
longer than 256K characters is cut, never inside a character, with a toast:
**Paste cut short**. A prompt pasted into an agent and submitted names the pane,
as a typed one does, unless you named the pane yourself.

## Links and paths

Ctrl+click opens what is under the pointer; a plain click selects text and opens
nothing. **Open links and paths with** in [Preferences](preferences.md) can make a
plain click open them too, but a click that ends a selection never does.
Hovering a link says what a click will do ("Ctrl+click to open in the editor", "Ctrl+click to show in its folder").

| What | Opens |
| --- | --- |
| A web address, or an `http`/`https` OSC 8 link | In the default browser. Other OSC 8 schemes are ignored, except `file:`, which is a path. |
| A path to a file in any open project | In Keel's editor, at the line and column, switching to the project if needed. From a screen window it opens in the main window. |
| A path to a file outside every open project | In the default program only for text, Markdown, logs, CSV/TSV, JSON/JSONL, YAML, TOML, PDF, PNG, JPEG, GIF, WebP and BMP pictures, sound and video; anything else (HTML, SVG and XML included) is shown in its folder in Explorer. The hover hint says which. |

A path becomes a link only when the file exists, is not a folder, and Keel can
open it: inside an open project, or, judged by its real path, within the system
opener's reach (your home folder, AppData, Documents, Desktop and Downloads), so
a file on another drive or under Program Files is not underlined. A `file:` link
or a selected path pointing elsewhere says "Keel only opens files in your
projects and your user folder". Relative paths
are looked for in the shell's folder, then the project's. The forms recognised
include `src/lib/tree.ts:42:7`, `Foo.cs(12,3)`, `a.ts#L12` and `#L12-L20`,
`Update(src/a.ts)` and `@src/a.ts`, Markdown links, Python, .NET, Node and Rust
error locations, `~/` paths, Git Bash `/c/Users/…` and WSL `/mnt/d/…` paths, and
quoted paths with spaces. Times, versions, `localhost:3000`, dates and network
shares are never taken for paths, nor is anything on a mapped network drive or
reached through a link or junction that leads to one. Only the row under the pointer is read (a
soft-wrapped line whole); a line an agent's own screen broke in two can't be
joined. **Open in editor** in the right-click menu opens a selected path the
same way.

## Files and screenshots

| | |
| --- | --- |
| Hand an agent a project file | Drag a row from the file tree, or rows from the git changes list, onto the terminal. The drop target reads **Insert path** or **Insert 3 paths**. |
| Hand it a screenshot | Copy it (`Win+Shift+S`) and press `Ctrl+V` in the terminal, or right-click **Paste**. |
| Hand it an image from Explorer or a browser | Drag it onto the terminal. Other files from outside Keel can't be: a toast says to drag them from the file tree. |

Paths are typed as a paste, with nothing pressing Enter: relative to the shell's
folder when the file is inside it, absolute otherwise, in double quotes only
when they contain a space, several separated by spaces. A pasted or dropped
image is saved as PNG, JPEG, WebP or GIF (judged by its bytes, up to 32 MB) in
the application-cache directory (`%LOCALAPPDATA%\com.alede.keel\pasted-images`
on Windows), named from the time, and its path typed; every agent CLI reads an
image from a path. Saved images older than a week are deleted at startup.

## Text size and look

Ctrl+plus and Ctrl+minus change the terminal text by a pixel, from 10 to 24, in
every terminal; `Ctrl+0` puts it back to 15. They go by the character the key
types, so they work on any layout: `+` or `=` grows the text, `-` or `_` shrinks
it, `0` resets it, and the numpad's plus, minus and 0 do the same. The digit
row's 1 to 9 stay the deck keys even where they type `-` or `_`, and nothing
happens with Alt held, since AltGr types characters with these keys on some
layouts. A pill under the top bar shows the new size. The editor follows two pixels
smaller unless it has a size of its own. These keys can't be rebound: they stand
where the browser's page zoom would be. The font, line height, cursor and how
links open are in [Preferences](preferences.md); changes reach every terminal in
every window at once, each refitting once.

## How it works

| Part | File |
| --- | --- |
| Copy, paste and Shift+Enter | `src/lib/terminalKeys.ts`, `src/lib/clipboardPaste.ts`, `src/components/TerminalSurface.tsx` |
| Find keys | `src/lib/terminalFind.ts` |
| Send the next key | `src/lib/passKey.ts` |
| Reload and zoom keys, keys under the overview | `src/lib/appShortcuts.ts`, `src/components/ZoomHint.tsx` |
| Held shortcuts | `src/lib/heldKeys.ts` |
| Paste limit | `src/lib/pasteLimits.ts` |
| Finding links and paths in a row | `src/lib/terminalLinks.ts`, `src/lib/terminalLinkProvider.ts` |
| Opening them, saving images, typing paths | `src/lib/terminalFiles.ts`, `src/lib/pathDrag.ts`, `src/components/TerminalDrop.tsx` |
| Whether a path exists; the image folder | `src-tauri/src/terminal_files.rs` |
| Font, size and cursor in every terminal | `src/lib/terminalLook.ts`, `src/state/settings.ts` |

Whether a printed path exists is asked of Rust in batches and cached (a miss for
3 seconds, a hit for 30), and the probe refuses network shares, device names and
alternate streams, since asking Windows about `\\host\share` would send your
credentials to that host. Before following anything it asks the drive's type
(remote and unknown drives are refused), then follows links and junctions by
hand, at most 8, and gives up on anything that leads to the network or that it
can't see through. Whether a file is within the opener's reach is read from the
same capability file the opener uses. Tests: `terminalKeys.test.ts`,
`clipboardPaste.test.ts`, `terminalFind.test.ts`, `passKey.test.ts`,
`heldKeys.test.ts`, `pasteLimits.test.ts`, `terminalLinks.test.ts`,
`pathDrag.test.ts`, `terminalLook.test.ts`, `appShortcuts.test.ts`,
`ask.test.ts`, and the Rust tests in `terminal_files.rs`.
