<h1 align="center">Keel</h1>

<p align="center">
  A native desktop workspace for running and organizing multiple AI coding agents at once.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue.svg" /></a>
</p>

<p align="center">
  <img src="docs/images/keel-workspace.png" alt="Keel workspace with parallel terminals, the integrated editor, and project navigation" width="1200" />
</p>

Keel combines persistent terminal panes, project and deck navigation, an integrated editor, Git tools, agent status, usage information, and workspace restoration in a Tauri application. It uses the agent CLIs already installed on your machine rather than wrapping a hosted agent service.

Built with Tauri 2, React 19, TypeScript, Rust, Vite, CodeMirror, and xterm.js.

## What it does

- Launch Claude Code, Codex, Antigravity CLI (`agy`), opencode and other supported coding agents and plain shells side by side, optionally with a first prompt typed into each new agent once it is ready. AGY replaces Gemini CLI; use its `/resume` inside the terminal. See [docs/agent-activity.md](docs/agent-activity.md#antigravity-cli-agy).
- Group related projects into workspaces in the sidebar; each project keeps its own folders, decks, and terminals.
- Keep processes running while you switch projects or deck layouts. Keel holds every terminal's screen and scrollback itself, so decks you are not looking at cost no webview memory.
- Park a project you are not using: its decks, layouts, editor tabs and conversations stay, nothing in it runs, and waking it resumes each agent. Projects left unopened for two weeks start parked. See [docs/projects.md](docs/projects.md).
- Put any deck in a window of its own on any monitor, send it to the next monitor with a key, pop a single pane out into a small window kept on top, or open the agent board: every agent across every window, grouped by what needs you, with a history of what they did. Peek at an agent's screen from the board or `Ctrl+P`, and answer one that is waiting from there. Windows come back where they were on each set of monitors. See [docs/screens.md](docs/screens.md).
- Restore saved projects, layouts, terminals, and resumable agent sessions, with rolling backups of the layout file. Reopen a closed pane or deck with `Ctrl+Shift+T`, conversation included, and go back to where you were with `Shift+F8`.
- See each agent's state at a glance (working, waiting on you, finished, stopped on an error) and how long its turn has run; for Claude Code, Codex and Grok Build, also what it is doing and how full its context is. A finish, a question and a failure each have their own sound, and a desktop notification while Keel is in the background, unless that terminal has focus; `F8` goes to questions first. Mute notifications per pane (sounds still play), or silence everything with quiet mode. See [docs/agent-activity.md](docs/agent-activity.md).
- Browse and edit project files with an integrated CodeMirror editor, and search file contents across the project. Files agents rewrite reload without moving your caret, keep their line endings, and never replace unsaved edits without asking.
- Inspect Git status and diffs, then stage whole files, hunks or picked lines, commit, fetch, pull, push, resolve conflicts, and manage branches. The file tree and git status refresh from filesystem events (git status at most every two seconds while agents keep writing), with a mark on files touched in the last few minutes.
- Review and take back agent turns. Keel checkpoints the work tree as each turn starts and ends without touching the index, HEAD or branches; **Agent turns** in the git panel shows what every turn changed, and a turn or a single file can be rewound, with Undo. See [docs/review.md](docs/review.md).
- Steer agents without stopping them: send the lines, diff or files you are looking at to an agent, queue a message for when it finishes, or send one prompt to several agents. See [docs/review.md](docs/review.md#steering).
- Ctrl+click links and file paths agents print to open them, project files in the editor at the line; paste a screenshot or drop files on a terminal to type their paths. See [docs/terminals.md](docs/terminals.md).
- Show supported subscription-usage windows for each login, including AGY's model-group quotas through its official `agy usage --json` command, and warn when one passes 90% or is on course to run out before it resets: once per launch on the desktop, once per window on a paired phone.
- Choose the terminal font, size and cursor, the alert sounds, and how far the window fades while Keel is not focused, in Preferences (`Ctrl+,`). See [docs/preferences.md](docs/preferences.md).
- Keep the computer responsive with many agents running: on Windows they run below your own programs while you work elsewhere, the Load view shows what each terminal's processes use, and the status bar says when the processor or memory has been strained for a while. See [docs/performance.md](docs/performance.md).
- Configure agent commands, profiles, colors, and discovery paths from the app.
- On Windows, optionally route Keel traffic through an isolated OpenVPN tunnel without replacing the machine's preferred default route.
- Talk to a main agent from a chat in Keel or, once paired, from Telegram. Pick Claude Code, Codex, opencode, Pi or Grok Build; it sees what is open in Keel, reads panes and their conversations, works in your projects, starts and hands off agents in panes, asks you questions with one-tap answers, and reports back when they finish. Send it screenshots, or voice notes that Whisper transcribes on your PC. See [docs/telegram.md](docs/telegram.md).
- Hand a conversation from one agent to another. From a Claude Code, Codex, Grok Build or opencode pane, or from the phone, pick any installed agent: it opens beside the first with every message, the reasoning that was saved, each tool call and its result, and the memory and instruction files, and carries on. It can ask the first agent for notes before it hands over. See [docs/handoff.md](docs/handoff.md).

## Requirements

- Node.js 22 or newer
- pnpm 11 or newer
- A Rust toolchain with `rustfmt` and `clippy`
- The native prerequisites required by Tauri for your operating system

On Windows, Tauri requires the Microsoft C++ build tools and WebView2 runtime. The optional private-VPN feature additionally requires the OpenVPN community client and its Interactive Service. See the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for platform setup.

## Development

```sh
corepack enable
pnpm install
pnpm doctor
pnpm dev
```

`pnpm dev` starts the native Tauri app with frontend hot reload. For frontend-only work that does not call Tauri commands, use `pnpm dev:web`.

## Build

```sh
pnpm build:app       # native app plus platform installers/bundles
pnpm build           # native release binary without installer bundles
pnpm build:app:debug # debug-shaped bundle for troubleshooting
```

Build outputs collected for distribution are copied to `release/`. Release binaries are currently unsigned, so operating-system reputation or signing warnings can appear until a release signing process is configured.

## Quality checks

```sh
pnpm check
```

The check runs TypeScript type checking, frontend tests, Rust formatting verification, Clippy with warnings denied, and `cargo test`. CI runs the same command on Windows.

Useful individual commands:

```sh
pnpm typecheck
pnpm test
pnpm rust:fmt
pnpm rust:lint
pnpm test:rust
```

## Using Keel

Add a folder to create a project, then open terminals or agent sessions inside it. Related projects can be grouped into a workspace so they sit together in the sidebar; dissolving a workspace never deletes its projects. Projects can contain multiple decks: independent pane layouts whose processes continue running while another deck is visible. The overview (`Ctrl+O`) shows every deck and lets you move running terminals between them.

Adding terminals arranges the current deck in a balanced grid: three panes form two above one, four form a 2×2 grid, and larger groups spread evenly across rows. The launch preview includes existing panes. Running sessions and editor tabs stay open; explicit horizontal and vertical splits still divide the pane you choose. See [terminal layout](docs/terminal-layout.md) for the placement rules.

Common shortcuts:

| Shortcut | Action |
| --- | --- |
| `Ctrl+P` | Go to a terminal, deck, project, file or action |
| `Ctrl+Shift+F` | Find in files |
| `Ctrl+F` | Find in the focused editor or terminal scrollback |
| `Ctrl+T` | Add terminals |
| `Ctrl+W` / `Ctrl+Shift+T` | Close the focused pane / reopen the last one closed |
| `Ctrl+1…9` / `Alt+1…9` | Jump to a deck / to a project in the sidebar |
| `Ctrl+O` | Overview of every deck |
| `Ctrl+N` | New deck |
| `Ctrl+Shift+N` | Open the deck in a window of its own |
| `Ctrl+Alt+Shift+←/→/↑/↓` | Send the deck to the next screen |
| `Ctrl+Shift+D` / `Ctrl+Shift+S` | Split right / split down |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Focus the next / previous pane |
| `Alt+←/→/↑/↓` | Focus the pane in that direction |
| `F11` | Fullscreen the focused pane |
| `F8` | Next waiting agent |
| `Shift+F8` / `Ctrl+Shift+F8` | Go back to where you were / forward again |
| `Ctrl+Shift+A` | Send the selected lines to an agent (editor and diff) |
| `Ctrl+Shift+L` | Send a message when the agent finishes |
| `Ctrl+Shift+M` | Send one prompt to several panes |
| `Ctrl+Shift+Q` | Send the next key to the terminal |
| `Ctrl+plus` / `Ctrl+minus` / `Ctrl+0` | Terminal text bigger / smaller / back to 15 px, on any keyboard layout |
| `Ctrl+,` | Open preferences |
| `F2` | Rename the focused item |

**Help › Keyboard shortcuts** lists the rest and can rebind any of them; `Ctrl+F` and the text-size keys stay as they are. Keys inside a terminal are in [docs/terminals.md](docs/terminals.md).

## Local data

Keel stores workspace state and agent overrides in the operating system's application-config directory for the `com.alede.keel` identifier. Typical locations are `%APPDATA%\com.alede.keel` on Windows, `~/.config/com.alede.keel` on Linux, and `~/Library/Application Support/com.alede.keel` on macOS.

The main files are:

- `keel.json` for projects, workspaces, decks, layouts, saved terminal state, recently closed panes, the shortcuts you rebound, and the preferences you changed from their defaults (under `settings`).
- `backups/` for rolling copies of `keel.json`: the file each of the last three launches opened (`keel-launch-1.json` to `-3`), one copy a day for the last seven days (`keel-day-YYYY-MM-DD.json`), and the last three layouts that a restore or **Start empty** replaced (`keel-replaced-<ms>.json`). **Help › Restore a backup…** lists them.
- `agents.json` for changes to the built-in agent catalogue.
- `assistant.json` for the Telegram bot token and the main agent's settings. Beside it, `assistant-reminders.json`, `assistant-panes.json`, `assistant-queue.json` and `assistant-log.json` carry the main agent's reminders, the panes it started, unsent messages and its activity log across a restart. The main agent itself runs in `assistant/`, which holds `SOUL.md`, `USER.md` and the attachments it was sent.
- `handoff-folders.json` for the folders Keel has written handoffs in, so old handoffs can be cleared at startup.
- `assistant-usage-notices.json` for the usage warnings already sent to the phone, by login and window, so each goes once across restarts and across two copies of Keel sharing the folder.
- `usage-busy-<pid>.json`, one per running Keel, naming the logins its terminals are running (no secrets), so another Keel on the same folder never renews a sign-in that is in use. It is rewritten every minute and removed on exit.
- `claude-hooks.json` for the port Claude Code posts its events to and whether that is switched on (see [docs/performance.md](docs/performance.md)).

Screenshots pasted into a terminal and images dropped on one are saved in the application-cache directory (`%LOCALAPPDATA%\com.alede.keel\pasted-images` on Windows) and deleted after a week.

Keel can read credentials already managed by supported local agent CLIs when fetching usage information. Those credentials are not repository configuration and should never be committed to this project.

## Repository layout

```text
src/                    React frontend
src-tauri/              Rust backend and desktop packaging
src-tauri/agents.default.json
                        built-in agent catalogue
scripts/                build, artifact, doctor, and cleanup tooling
docs/                   contributor-facing design notes
```

The Windows private-VPN design and its isolation boundaries are documented in [docs/vpn-windows-design.md](docs/vpn-windows-design.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Changes should keep `pnpm check` green and avoid committing generated output, local credentials, private configuration, or machine-specific paths.

Security-sensitive reports should follow [SECURITY.md](SECURITY.md) rather than a public issue.

## License

Keel is available under the [MIT License](LICENSE).
