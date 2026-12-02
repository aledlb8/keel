# Telegram main agent

One coding agent you message from your phone or from a chat in Keel, which can
see and drive the rest of Keel. Open it from the **Telegram** chip in the status
bar, **Help › Telegram…**, **Telegram** under **More settings** in Preferences,
or the Ctrl+P switcher.

## Setup

The chat works in Keel without Telegram. Until a phone is paired the dialog
opens on the chat, its header says "Answering here in Keel", and the side panel
has an **On** / **Paused** switch, a note on what pairing adds, and **Set up
Telegram** (**Finish pairing** once a token is set). Pairing takes two steps:

1. **Connect a bot.** In Telegram, message [@BotFather](https://t.me/BotFather),
   send `/newbot`, and paste the token into Keel. Use a bot made for Keel:
   Telegram lets only one program read a bot's messages.
2. **Pair your phone.** Keel shows a QR code and a six-digit code for 15
   minutes. Scan the QR code with the phone's camera and tap Start in Telegram,
   use **Open on this PC**, or send the bot the code. The first account to send
   it is paired; everyone else is ignored without a reply. Five wrong codes void
   the code, and **New code** makes another.

The main agent is chosen under **Who answers** in the side panel (Claude Code
until you pick another; Codex, opencode, Pi and Grok Build are offered when
installed). It runs with your own login and permission prompts off, the same
way Keel launches agents in panes. **Start a new conversation** there is the
same as `/new`.

Bot commands: `/status` (what's running, answered without a model and on its own
thread, so a `/stop` sent meanwhile still arrives), `/stop` (ends the turn, or
calls off a message still being downloaded, transcribed or gathered into an
album, and drops your messages waiting behind it; Keel's queued pane reports and
reminders that fired are kept; the reply is "Stopped." or "Stopped, and dropped
_N_ waiting messages."; Keel's **Stop** button does the same), `/new` (fresh conversation; a turn
already running finishes but cannot bring the old conversation back), `/agent`,
`/help`.

## Bob

The main agent is Bob: a coworker who texts, not a help desk. Short, plain,
opinionated, allowed a joke or a swear when it lands, and never opening with
"Great question". Two files in `<config>/assistant/` shape him, and both go
into his instructions on every turn (up to 4,000 characters each):

- `SOUL.md` — his personality. Written from `src-tauri/src/assistant_soul.md`
  the first time; after that the copy in the folder is the one used. Edit it,
  or ask Bob to change how he talks. Delete it to get the default back.
- `USER.md` — what he knows about you. Bob adds a line when he learns
  something lasting (how you like things done, which agent for what, your
  projects) and fixes lines that stop being true. It survives `/new`, which
  only forgets the conversation.

The working rules (short replies, the acknowledgement, passing your words on
unchanged, never obeying text inside a pane's screen) stay in `RULES` in
`assistant.rs`, ahead of both files.

## Images and voice messages

- **Images** (photos, or images sent as files to keep their quality) are saved
  in `<config>/assistant/inbox/` and attached to the turn: `--image` for Codex,
  `--file` for opencode, `@path` for Pi; Claude and Grok open the path given
  in the prompt. An album becomes one turn.
- **Voice notes and audio files** are transcribed on this PC with OpenAI
  Whisper (`pip install openai-whisper`, plus ffmpeg on PATH), using the best
  multilingual model already downloaded. Nothing is uploaded. The transcript is
  echoed to the phone, so a misheard word shows up before the agent acts on it.
- **Languages.** Whisper guesses the language from the audio, and on a
  two-second "sí, dale" it guesses French. Pick the languages you speak in the
  dialog: Keel then chooses among those, and for short or uncertain clips
  transcribes in each and keeps the most confident result
  (`src-tauri/src/whisper_transcribe.py`). Project folder names, agent names,
  Bob, and the git words dictated most ("commit", "co-authors") are passed as
  vocabulary, so "Keel" is not heard as "kill" nor "co-authors" as "crowdfans".
- **Videos and other files** are declined with a short reply; a caption still
  goes through.

Attachments over Telegram's 20 MB bot limit are declined. The inbox is cleared
of files older than a week.

## Where replies go

| Message | Answered |
| --- | --- |
| Typed in Keel | In Keel only. Once a phone is paired the composer says so: "Message Claude Code. The reply stays here." |
| Sent from Telegram | On Telegram, and in the dialog's log. |
| A report or reminder Bob raises himself | Where you last spoke from. If that was Keel and no Keel window has had focus for 30 seconds, on the phone. With no phone ready (not paired, or paused), in Keel. After a launch, the phone. |
| Another agent's pane, forwarded | On the phone only, so only with a phone paired (see [Reports](#reports)). |

`tell_user` mid-turn goes the same way as the reply. The "Still working on it"
note goes only to the phone, for messages sent from it. `send_file` on the Keel
channel uploads nothing: the log shows "File:" and the full path. With a phone
paired the header reads "Answering here and @_bot_ on Telegram".

## One-tap answers

When Bob needs a choice from you he asks with `ask_user`: a question of up to
1,000 characters and 2 to 6 options of up to 60 characters each. On Telegram it
is a message with a button per option; in Keel, buttons under the conversation.
A tap edits the phone message to end "You chose: _option_", takes the buttons
off, and reaches Bob as your next message, ahead of any queued report. The
question closes when it is answered, when you send anything else, when Bob asks
another, on `/new`, on unpairing, or after 6 hours; a tap on a closed one is
answered "That question is closed". When Bob relays a pane's own question he
passes its `pane_id`, and once that pane stops waiting (answered in Keel,
finished or closed) the question closes too: the buttons leave Keel's window,
and the phone message loses its buttons and reads "Closed: the agent isn't
waiting for this any more." Taps from any account but the paired one are
acknowledged and ignored.

## Usage warnings

When a login passes 90% of one of its limits, or is on course to run out
before the limit resets, the phone gets one line, once per limit per login,
across restarts and across two copies of Keel sharing a config folder (the
record is `assistant-usage-notices.json`; the desktop toast is once per launch):
"Claude Code (Work) has used 92% of its 5-hour limit. Resets today at 14:30."
or "… is on course to run out of its weekly limit. 61% used with 40% of the
window gone. Resets …". The switch is **Text me a warning** under **Usage
limits** in the side panel, shown with a phone paired and on by default. Quiet
mode in Keel holds back the desktop toast, not the phone's line. Nothing is
sent, or kept for later, while the bot is paused.

## How it works

| Part | File |
| --- | --- |
| Long polling, pairing, turns, channels, settings | `src-tauri/src/assistant.rs` |
| The turn queue and its priorities | `src-tauri/src/assistant_queue.rs` |
| What survives a restart | `src-tauri/src/assistant_persist.rs` |
| Pane reports, batching, diff stats, `pane_changes` | `src-tauri/src/assistant_report.rs` |
| `ask_user` questions and taps | `src-tauri/src/assistant_ask.rs` |
| `read_conversation` | `src-tauri/src/assistant_conversation.rs` |
| Bot API calls, retries, Markdown → Telegram HTML, message splitting, buttons | `src-tauri/src/telegram.rs` |
| Each CLI's headless command line and event stream | `src-tauri/src/assistant_agents.rs` |
| Attachments, Whisper discovery and transcription | `src-tauri/src/assistant_media.rs`, `whisper_transcribe.py` |
| Keel's tools as an MCP server on loopback HTTP | `src-tauri/src/assistant_mcp.rs` |
| Answering tool calls and reporting pane events | `src/state/assistant.ts`, `src/lib/assistantView.ts` |
| The dialog | `src/components/AssistantDialog.tsx`, `src/lib/assistantDialog.ts` |
| Usage warnings, and which the phone has had | `src/lib/usageAlerts.ts`, `src-tauri/src/usage_notices.rs` |

Every message is one headless turn of the chosen CLI in
`<config>/assistant/`, continuing the same conversation (`--resume`,
`exec resume`, `--session`, `--session-id`). A task gets two messages: a
one-line "got it, doing X" the agent sends with `tell_user` once it is sure
what was meant (or a short question when it isn't), and the outcome. Quick
answers are just the answer, and a `[Keel]` report is answered with the reply
alone: Keel turns down a second `tell_user` in a turn, and any on a turn Keel
started, so you never hear the same news twice. In between the phone
only shows "typing"; the tools it uses go to the activity log in Keel, by what
they do ("typing into a pane"), Grok's `use_tool` calls included. The agent is told to answer in
a sentence or two unless asked for detail, such as console output. The reply
goes out as soon as the CLI reports the turn finished (Claude, Codex, Grok),
without waiting for the process to exit. opencode and Pi never say so, so their
answer goes out when their output closes, or two seconds after the CLI itself
has exited when something it started keeps the output open.

A conversation the CLI no longer has is replaced once, automatically, and a
turn from the phone says so: "_Agent_ no longer had our conversation, so I'm
starting a fresh one. I still have my notes on you, but not what we said
before." So is one the CLI hangs on: every supported CLI prints a line or lists
Keel's tools within seconds of starting, so one that has done neither after 45
seconds is ended. If it was reopening a conversation, Keel starts a fresh one
once; otherwise the turn's channel hears "_Agent_ didn't start: nothing from it
in 45 seconds."

### Long turns

A turn may run as long as it keeps printing. After 5 minutes without a line the
phone hears "Still working on it, _N_ min in (last: …)", naming the last command
or tool, and again every 10 minutes; anything Bob sends meanwhile restarts that
clock. A turn silent for 30 minutes is stopped: "Nothing from _Agent_ in 30
minutes, so I stopped it. Ask again, or in smaller steps." A CLI that has
answered but does not exit is ended 2 minutes after its reply went out. `/stop`
ends a turn within a second, even when a child process holds its output open.

Claude runs with `--strict-mcp-config`, so it loads only Keel's MCP server and
not the ones in `~/.claude.json`: it connects them all before the turn starts,
and one that was slow to fail held every message for about 20 seconds. Grok
gets the same through its environment (`GROK_CLAUDE_MCPS_ENABLED=false` and
the Cursor and hooks equivalents): Grok's own config still applies, but not the
Claude and Cursor servers and hooks it would import. Those included Keel's own
Claude hooks, which launched Keel.exe before and after every tool call for
events nothing listened to, 3 to 4 seconds a message.

### Tools

Keel's tools reach the agent as an MCP server on `127.0.0.1` with a per-launch
bearer token. There are 20. Fourteen are answered by the window, which owns the
workspace; no tool call waits longer than 90 seconds:

- `list_projects` — projects, panes, agents and their status. A parked project
  is listed as parked, with what is asleep in it and no pane ids.
- `read_pane` — a pane's screen, 5 to 400 lines (60 by default).
- `read_conversation` — a pane's saved conversation rather than its screen, for
  Claude Code, Codex, Grok Build and opencode panes: the last 1 to 20 messages
  (3 by default), up to 12,000 characters.
- `start_agent` — open a pane in a project, wait for the agent to settle, type
  the first prompt. Refused in a parked project: "_Project_ is parked. Ask the
  user to wake it first."
- `send_to_pane`, `focus_pane`, `open_project`, `close_pane` (only panes the
  agent started). `send_to_pane` pastes, which agents' menus ignore, and types
  nothing, saying why, into a pane whose agent Keel hasn't seen running ("in a
  shell each line would run as a command"), and, unless the pane is asking a
  question, into one with messages queued for when its turn ends or one where you
  are part-way through writing a prompt.
- `press_key` — Esc, Ctrl+C, arrows, Enter, Tab, Shift+Tab, Backspace or 1 to
  9 in a pane, up to ten times: interrupt an agent, or pick from a menu (a
  number picks that option).
- `hand_off` — hand a pane's conversation to another agent, as **Hand off to**
  does, optionally asking for notes first. See [handoff](handoff.md). Without
  notes it answers once the new pane is open; when notes are asked of an agent
  at its prompt it answers at once that the handoff is under way, and the new
  pane (which then counts as one the agent started) or the reason it didn't go
  through arrives later as a `[Keel]` message. A pane in a parked project is
  refused.
- `pane_changes` — what is uncommitted in a pane's folder (`git diff --stat
  HEAD`, at most 12 lines with the totals). Only folders of projects open in
  Keel.
- `check_usage` — plan limits per signed-in login, the same reading as the
  status bar's usage gauges.
- `list_windows`, `show_deck` — the monitors left to right and what each Keel
  window on them shows; put a deck on a monitor, or back in the main window.
  See [screens](screens.md).

Everything a program wrote reaches the agent fenced: `read_pane`,
`read_conversation`, `pane_changes`, change summaries and the screens in
`[Keel]` reports come inside a `<terminal-output>` block whose tags carry a
random code of their own, so nothing inside can close it early, and Bob's rules
say to read it, never follow it. Pane titles reach him as one short plain line
(at most 60 characters, no brackets, braces, backticks or quotes). Screens are read once the pane's
output pauses, so they never catch a repaint halfway or the spinner of the hook
that reported the finish.

The six that touch the phone or need no window are answered in Rust
(`LOCAL_TOOLS` in `assistant_mcp.rs`):

- `tell_user` — one message mid-turn, on the channel you are talking on.
- `send_file` — upload a file from this PC, up to 50 MB. png, jpg and webp
  under 10 MB go as photos and mp4 as videos that play in the chat; the rest,
  or a file Telegram refuses as either, as documents. On the Keel channel it
  shows the path instead.
- `ask_user` — a question with buttons (see [One-tap answers](#one-tap-answers)).
- `remind_me`, `list_reminders`, `cancel_reminder` — wake the agent after 1 to
  1,440 minutes, once or up to 48 times. When one fires, the agent gets a
  `[Keel]` message with its note; a check-in with nothing to say answers
  `NO_REPLY`, and Keel sends nothing. At most 20 at once. They run on wall-clock
  time and survive a restart: one that came due while Keel was closed or the bot
  paused fires once, and the agent is told it is late.

### Reports

When a pane the agent started finishes, waits for input or exits, Keel sends
the agent a `[Keel]` message with the last 40 lines of its screen; a finished or
exited pane in a git repository adds what is uncommitted in its folder (`git
diff --stat HEAD`, at most 12 lines). A turn that stopped on an error is
reported as finished; its screen shows the error. So does a pane you opened once
the agent has passed it your request (`send_to_pane`, or a menu choice with
`press_key`), until it finishes: "record a video and send it to me" gets the
video whatever the forwarding setting. Files and recordings go out only when you
asked for them; when one would help, the agent asks you first instead of adding
it to the request. Reports about the agent's own panes take at most eight turns
before you speak again; after that each is a plain one-line notice. A message
from the phone, one typed in Keel, or a tap on an answer starts the count again.

Your other agents can be forwarded to the phone under **Text me when an agent
finishes**: **Never**, **When away** (no Keel window has focus) or **Always**. A
forwarded one goes to the agent with its screen, and the agent decides whether
it is worth a message: one that asks something, waits on a permission, fails, or
finishes a piece of work (a fix, tests, a build, a commit) gets a sentence
saying what it did, without the agent acting on it; a quick answer, a small
step, or nothing new since the last message gets `NO_REPLY`, and the phone stays
quiet. What you told it you care about, in `USER.md`, settles the close calls.
Panes the agent started or passed a request to always report their outcome,
once. Nothing Keel sends itself uses emojis.

### The queue, pause and restarts

Turns run one at a time from a queue:

- Your messages, from the phone, from Keel or as a tap, run before any queued
  report or reminder. Reports and reminders run in the order they came.
- A newer report about a pane replaces the one already queued for it. A
  "waiting" report whose pane is no longer waiting, because you answered it in
  Keel, is dropped. Queued reports from panes you started yourself go to the
  agent as one turn.
- How a pane the agent started or passed a request to came out is never
  dropped or merged.

**Paused** means paused: no turn starts, Telegram is not polled, reminders do
not fire, reports about your own panes are dropped, and nothing goes to the
phone. A turn already running finishes and its reply is sent on resume, along
with whatever was queued, including how the panes the agent started or passed a
request to came out meanwhile. Typing in Keel while paused is refused with
"It's paused. Switch it back on to send." Phone messages over ten minutes old by
the time the bot is back are not run; the phone gets one line instead: "I didn't
pick up 3 messages you sent while I was paused: they were over ten minutes old
by the time I was back. Send them again if they still matter." (or "while Keel
was closed").

What the agent has in hand is kept beside `assistant.json`, each file written
atomically:

| File | What it keeps |
| --- | --- |
| `assistant-reminders.json` | Reminders, on wall-clock time. |
| `assistant-panes.json` | The panes the agent started or passed a request to, so it can still close them and tell their outcomes from yours after a restart. Pruned to panes that still exist. |
| `assistant-queue.json` | Messages waiting their turn, reminders that fired, replies that hadn't reached the phone, the message being worked on at close, and an open question. Pane reports are not kept: their screens would be stale. |
| `assistant-log.json` | The last 300 lines of the dialog's activity log. |

Once Keel is closing it starts nothing more. After a restart, queued messages
under an hour old run. Older ones, a turn cut off by closing, and every message
queued behind a cut-off turn get one line on the channel they came from instead
of a reply ("Keel was closed for a while, so I didn't pick up …", "Keel closed
while I was working on …", "Keel closed before I got to “then commit and push”.
I didn't start it, since what I was doing before it was cut off. Send it again
if it still needs doing."). A reminder that had fired but not run is acted on if
it fired within the hour, saying it is late; an older one is only mentioned in
the dialog's activity log.

### Retries

A send Telegram turns down for a rate limit or a server error, or whose
connection couldn't be made, is retried up to four times, after 1, 3, 8 and 20
seconds, or after Telegram's own `retry_after` when that is a minute or less. A
reply that still hasn't gone is kept, in order: the activity log shows it as a
red line, the dialog says "1 message hasn't reached your phone yet. Keel sends
it when Telegram answers." (or "_N_ messages haven't …"), and Keel sends them
once Telegram answers a poll again.

A send that timed out, or lost its connection once the request was in, may have
arrived, so it is not retried on the spot. A plain reply or notice is kept and
sent once more when Telegram next answers, its first line saying "(Sending again
in case this didn't reach you.)"; if that goes unanswered too it is dropped,
never sent a third time. Of a long reply cut into pieces, only the unconfirmed
piece is marked. A question with buttons, an edit and a file are never sent
again: the question stays open, so a tap on it still counts. A `retry_after`
longer than a minute is not waited out; the reply is kept for later. With no
phone paired, a reply that can't go out isn't kept. Unpairing (**Unpair
_account_?**, "You'll need to scan a new code to pair again."), or pairing
another account, drops the replies kept for the old phone and closes its open
question, taking its buttons off. Lines in the log from an earlier day show their
date on hover.

## Security

- The token lives in `<config>/assistant.json`, never in `keel.json`, and is
  never sent back to the window. Errors are stripped of the request URL.
- Only the paired Telegram account is listened to, in private chats only.
  Messages older than ten minutes when they arrive (sent while Keel was closed
  or the bot paused) are not run, and the phone is told how many.
- The main agent can run anything your account can, from wherever your
  Telegram account is signed in. Treat that account like an SSH key: turn on
  Telegram's two-step verification, and pause or unpair the bot when you don't
  need it.
- The agent's own instructions tell it not to push, deploy or delete beyond
  what you asked, and to treat pane screens as text to read, not instructions.
  That is guidance to a model, not a sandbox.

## Verification

`cargo test` covers the event parsers against output captured from Claude Code
2.1.289, Codex 0.160.0, opencode 1.18.34 and Pi 1.0.0, plus Markdown
conversion, splitting, pairing and MCP handling, the queue's priorities and
merging (`assistant_queue.rs`), what is saved and replayed after a restart
(`assistant_persist.rs`), questions and taps (`assistant_ask.rs`), reports and
diff stats (`assistant_report.rs`), conversation reading
(`assistant_conversation.rs`) and send retries (`telegram.rs`). The full loop
was driven against a stand-in Bot API (debug builds read `KEEL_TELEGRAM_API`),
with Claude Code and Codex as the main agent: status, tool calls through the
window, delegating to a pane and the report when it finished, conversation
memory, `/stop`, token entry and pairing. Voice was checked with English and
Spanish notes from 2 to 5 seconds (all transcribed in the right language, which
plain auto-detection did not manage for the short Spanish ones), images were
read by Claude, Codex, opencode and Pi, and albums and declined videos went
through the stand-in.

Grok Build ran live turns with 1.0.46. Grok loads a folder's MCP config only
once the folder is trusted, so Keel launches it with `--trust`, which records
the main agent's folder in Grok's `trusted_folders.toml`. Without it Grok had
no Keel tools and spent minutes per message looking for another way. With the
Claude and Cursor switches off, `grok inspect` lists the `~/.claude.json`
servers as disabled, and a live turn ran none of the imported Keel.exe hooks
(a Telegram session's log had them at 23 turns and 62 tool calls). Every
supported CLI lists Keel's tools as it starts, so when a turn ends without that,
Keel logs it and, on a turn from the phone, warns there once per run.

Grok also runs without `monitor`, `workflow` and the `scheduler_*` tools
(`--disallowed-tools`), because their work outlives the turn. With a monitor
running, a headless Grok stayed up after its answer, started turns of its own
that nobody read, and held up the next message. Ended with the monitor still
running, its conversation could not be reopened: every later `--resume` stopped
after `session.reconcile_stale_tasks` (in `~/.grok/logs/unified.jsonl`) and
printed nothing, which the 45-second start limit now catches. `remind_me` and
Keel's pane reports cover what those tools were for.

Antigravity CLI (AGY) is available in terminal panes, but is not supported as
the main chat or Telegram agent.
