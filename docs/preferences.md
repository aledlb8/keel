# Preferences

Open them from **View › Preferences…**, with `Ctrl+,` (from a terminal or the
editor too; from a screen window they open in the main window), or by typing
"settings", "font" or "sounds" in the Ctrl+P switcher of the main window.
Changes apply as you make them, in every window. Each section has **Reset to
defaults** once something in it differs.

| Section | Setting | Default |
| --- | --- | --- |
| Terminal | **Font**: the installed ones among Cascadia Code, Cascadia Mono, JetBrains Mono, Fira Code, Hack, Source Code Pro, Iosevka and Consolas. A live preview sits above. | Default (Hack when installed, else JetBrains Mono) |
| | **Text size**, 10 to 24 px. Ctrl+plus and Ctrl+minus change it from anywhere, `Ctrl+0` resets it. | 15 px |
| | **Line height**, 1.00 to 1.40. Above 1, the boxes and bars agents draw show gaps. | 1.00 |
| | **Cursor**: Bar, Block or Underline, and **Blinking cursor** (it holds still while Windows shows fewer animations). | Bar, blinking |
| | **Open links and paths with**: **Ctrl+click** or **Click**. | Ctrl+click |
| Editor | **Follow the terminal's text size** (two pixels smaller), or a **Text size** of its own, 10 to 24 px. | Follows: 13 px |
| Alerts | **Quiet mode**, on until turned off, **for an hour** or **until morning** (08:00). | Off |
| | **Sound when an agent finishes** (also when its process exits), **Sound when an agent needs input**, **Sound when an agent stops on an error**, each with **Play**. | All on |
| | **Volume**: Soft, Normal, Loud or Louder. | Normal |
| Window | **Fade while in the background**, **Fade after** 5 s to 5 min, **Fade to** 50% to 95%. | On, after 30 s, to 80% |
| Performance | **Run agents at lower priority**: **In the background**, **Always** or **Never** (Windows only), with **See what each terminal is using**, which opens the Load view. | In the background |
| | **Take a checkpoint of each agent turn**. | On |
| | **Hear from Claude Code without starting a process** (needs Claude Code 2.1.63 or later; saved in `claude-hooks.json` rather than `keel.json`, so **Reset to defaults** leaves it alone). | Off |

**More settings** links to **Keyboard shortcuts**, **Agents & profiles**,
**Private VPN**, **Telegram**, **Open the config folder** and **Restore a
backup**. What the Performance settings do is in [performance](performance.md).

## Quiet mode

Quiet mode holds back every sound and desktop notification for agents
finishing, needing input, stopping on an error or exiting, and the usage-limit
warnings. Status marks, the island and F8 go on working, and the main agent on
Telegram still texts you, usage warnings included. Turn it on here, with
**View › Quiet mode**, or with **Turn quiet mode on or off**, a shortcut with no
key until you give it one under **Help › Keyboard shortcuts**. While it is on
the status bar shows **Quiet** (and until when); clicking it turns quiet mode
off. It is saved, so it outlasts a restart, and ends by itself at the time
chosen.

A single terminal's desktop notifications can be muted from its menu (**Mute
desktop notifications**); its sounds still play.

## How it works

Preferences are saved in `keel.json` under `settings`, and only values that
differ from their defaults are written, so a default changed in a later release
reaches every setting you never touched. Reading them back fills in defaults,
clamps each number to the range its control offers and drops anything unknown,
so an older, newer or hand-edited file always loads (`resolveSettings` in
`src/lib/settings.ts`). The main window owns them; screens and the agent board
get them through the mirror. Terminals take a new look together once the
settings hold still, so a held zoom key resizes each PTY once
(`src/lib/terminalLook.ts`, `src/state/settings.ts`). The dialog is
`src/components/PreferencesDialog.tsx`; the status-bar mark is
`src/components/QuietChip.tsx`. Tests: `settings.test.ts`,
`settingsStore.test.ts`, `terminalLook.test.ts`, `fontProbe.test.ts`,
`chime.test.ts`, `agentNotify.test.ts`.
