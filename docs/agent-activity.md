# Agent lifecycle and conversation restoration

## Ownership

| Identity | Owner | Lifetime |
| --- | --- | --- |
| Pane + generation | Keel | One terminal shell spawn |
| Agent process | OS process tree | One CLI invocation inside that shell |
| Conversation | Provider | A chat, which can survive a process restart |
| Turn | Provider, when supplied | One submission and its response |

`src/lib/agentRuntime.ts` owns lifecycle validation and transitions for a shell
generation. `src/lib/agentActivity.ts` is exclusively the parsed-screen fallback.
The store persists accepted identities and presents activity; it does not
implement a second hook state machine.

A pane's status is one of `idle`, `working`, `waiting`, `done` and `failed`
(`src/lib/types.ts`). The runtime's phases are finer: `idle`, `working`,
`waiting`, `completed`, `cancelled`, `failed` and `ended`, and it remembers how
the last turn ended (`lastTurn`) so a finished turn can be told from a cancelled
one even after the pane was watched. An exited process is tracked separately
(`exited`) and shows as `idle`.

The backend attaches the verified owner process identity to every hook and to
watcher start/exit events. It compares processes as well as provider names. Windows
identities include creation time; other platforms currently use PID identity
(PID reuse in a very long-lived shell remains a limitation). Helper PIDs verify
ancestry; they are not the owner identity.

Stale channel sequences are rejected before changing providers or saved chat IDs.
Sequence ordering belongs to the shell and survives CLI exits. Retired processes
cannot reclaim a pane. A late watcher exit cannot end a replacement that already
emitted hooks; a late watcher start cannot erase the current owner's turn.

Conversation changes reset turn state. Only session start or submission can switch
an existing conversation. Codex turn IDs survive the helper/HTTP/Tauri path: a
previous turn's late Stop or Interrupt cannot end a newer turn. Other providers
have less precise ordering: channel sequence orders receipt, not event creation.

## Provider contracts

### Antigravity CLI (AGY)

Antigravity CLI replaces Gemini CLI in the built-in catalogue. Its id and binary
are `agy`, its badge is **AGY**, and Keel launches
`agy --dangerously-skip-permissions`, consistent with the other built-in agent
commands. Change the command in agent settings to use AGY's own approval defaults.
Keel searches PATH, `~/.local/bin` and, on Windows, `%USERPROFILE%/AppData/Local/agy/bin`,
as well as the usual Homebrew directories. Install and sign in using Google's
[official getting-started guide](https://antigravity.google/docs/getting-started?tab=cli).

Checked 2026-12-02 against the installed AGY 1.5.19 `--help`, AGY 1.5.22's live TUI and Google's
[CLI reference](https://antigravity.google/docs/cli/reference): a specific chat is
reopened with `--conversation <id>`, not Gemini's flags or `--continue` (which
would select the last conversation across panes). Keel does not yet capture AGY
conversation ids automatically: after restarting a pane, use `/resume` in AGY
to choose the previous chat. AGY is a handoff destination, but Keel does not read
its transcripts as a handoff source or offer it as the main chat/Telegram agent.

AGY uses its normal sign-in. Keel shows its model-group quotas and reset times
alongside the other agents, polling the official `agy usage --json` command
(verified with AGY 1.5.22) on the usual two-minute usage interval. The command
returns structured quota groups without making a model request; this is distinct
from the token counts returned by a generated response. Keel converts each
remaining fraction into used percent and keeps the groups and their weekly or
five-hour windows separate, so the existing meters and warnings work normally.
See Google's [quota guide](https://antigravity.google/docs/cli/commands/usage/).

Keel runs the discovered executable directly, with closed stdin, a 20-second
timeout, the active VPN proxy environment and no console window on Windows.
Authentication stays with the official CLI: Keel does not read or refresh AGY or
Gemini credentials. No isolated AGY profiles are advertised or queried. Google's
CLI still stores some AGY configuration below `~/.gemini/antigravity-cli`; that
directory name does not make Gemini CLI's authentication contract applicable.
If quota fetching fails or an older AGY lacks the command, the meter reports an
error; run `agy usage --json` to check the sign-in, and update AGY if needed.
The interactive `/usage` panel remains available in its terminal.

Status and first-prompt delivery use the parsed-screen fallback. The English
inline composer requires a `>` prompt, horizontal rules and `? for shortcuts`;
the workspace-trust picker must not receive an initial prompt. Other layouts
can remain unknown. AGY hooks have a different schema and lifecycle contract,
so Keel does not install Claude/Gemini-style hooks into AGY settings. Live smoke
checks covered the workspace-trust picker and a minimal request in an empty
temporary folder: busy showed `esc to cancel`, the response was `OK`, and the
composer returned to `? for shortcuts`. The trust setting was passed through
AGY's session-only `--settings`, without saving it to the user's configuration.

Old Gemini catalogue entries, including id-only overrides, are retired when
loaded. Existing Gemini panes retain their layout and conversation metadata,
but no longer auto-launch. They are never relabelled as AGY, and their login
or conversation ids are never passed to it. Provider files on disk are untouched.

### Other providers

Reviewed 2026-09-26 against primary sources:

- [Claude Code hooks](https://code.claude.com/docs/en/hooks): SessionStart identifies
  startup/resume/clear/compaction. Compaction preserves an active turn. Stop does
  not fire on user interruption; API failures emit StopFailure. Other Stop hooks
  can request continuation, so subsequent work must retract completion.
- [Codex hooks](https://developers.openai.com/codex/hooks): turn-scoped events carry
  `turn_id`; Interrupt refers to the interrupted turn. Subagent hooks must not
  finish the root pane, even when they carry its session ID.
- [Grok Build hooks](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md):
  StopCancelled and StopFailure differ from successful Stop. Imported Claude hooks
  are not evidence that the invoking process is Claude.
- [OpenCode plugins](https://opencode.ai/docs/plugins/): lifecycle and permission
  events are independent of terminal rendering. Keel serializes SDK lookups and
  delivery, checks root parentage, ignores token deltas and unknown statuses, and
  treats retries/replies as progress rather than new submissions.

Installed versions inspected: Claude Code 2.1.283, Grok 1.0.41, OpenCode 1.18.32.
Version inspection is not a live conversation smoke test.

Pi has no hooks. It documents an extension API that runs inside its own process,
so Keel reports Pi through an extension instead (below), checked against Pi
1.4.0's extension types and run loop. `piHooks.test.ts` executes the exact
embedded extension; no live Pi conversation was driven.

Claude Code `http` hooks (2.1.63 and later), which Keel can use instead of
command hooks ([below](#claude-code-over-http)): Claude makes the POST itself.
Header values may name environment variables listed in `allowedEnvVars`; the URL
may not. SessionStart takes command hooks only. A refused connection, a timeout
or a non-2xx status is a non-blocking error: the action goes ahead and the
transcript shows a hook error. An empty 2xx is success with no output. What an
older Claude does with an `http` hook is not documented.

The installed Claude startup hook was also exercised against the built Keel
executable using an isolated configuration, open loopback listener and the Windows
PowerShell launcher. It delivered one SessionStart with conversation identity.
Reproduce with `cargo build --manifest-path src-tauri/Cargo.toml` then
`pnpm test:agent-hooks` (requires Claude on PATH). This uses `--init-only`, with no
model request, and does not modify the user's provider configuration.

Hook installation precedes launch and preserves user groups and explicit Codex
hook disabling. PostToolUse provides continuation and permission-response evidence.
Claude waits for every hook, so its PreToolUse group matches only AskUserQuestion,
the one tool that changes a pane's state before it runs. StopFailure and
SessionEnd are installed for every provider but Codex, which gets Interrupt;
Grok also gets StopCancelled. Hooks receive a pane-scoped
loopback capability. Process ancestry rejects imported hooks from the wrong provider
and nested CLIs. The helper reads one JSON value without waiting for EOF, posts it
over a plain loopback socket (no HTTP client, TLS roots or async runtime per hook)
and returns neutral JSON. Prompts, tool arguments,
transcripts and credentials are not forwarded by the helper. OpenCode and Grok use separate
Keel-owned files; Claude and Codex merge Keel's groups into settings.
On Windows, Claude runs the hook command with Git Bash, or with PowerShell when Git
Bash is missing, and neither accepts the other's quoting. Keel therefore writes its
path as a plain forward-slash word. When the install path has a space (as under
`C:\Program Files`), Keel uses its 8.3 short name. If the drive keeps no short
names, it quotes the path for bash.

On Windows, Keel removes its command hooks from Codex and Grok instead of
installing them. Their hook runners have no console of their own, so each hook
would open a console window per tool call. Codex and Grok panes on Windows
therefore get their status from the screen alone, never show `failed`, and have
their conversation captured from the CLI's own files (see
[Persistence](#persistence)).

Pi gets `keel-status.ts` in the profile's `extensions/` folder, or
`$PI_CODING_AGENT_DIR/extensions/`, or `~/.pi/agent/extensions/`, rewritten only
when its contents differ (`src-tauri/src/pi_hooks.mjs`). It is inert outside a
Keel shell and never starts a process. It posts only the session ID, an event
name and Pi's PID to the pane's loopback capability with `fetch`, serialized,
never awaited by Pi, with a 2-second timeout and errors swallowed:

| Pi event | Reported as |
| --- | --- |
| `session_start` | SessionStart |
| `agent_start` | UserPromptSubmit |
| `tool_execution_end` | PostToolUse |
| `ui_prompt_start` (a blocking question or confirmation), during a run | PermissionRequest |
| `ui_prompt_end`, during a run | PostToolUse |
| `agent_settled` (nothing will continue on its own) | Stop; StopCancelled when the run was aborted (by the event's own `aborted` flag, since an abort skips `agent_before_settle`); StopFailure when it errored |

A select or confirm shown outside a run, a command's dialog at an idle prompt,
is not reported.
| `session_shutdown` | SessionEnd |

## Activity

| Event | Result |
| --- | --- |
| Session / identity / compaction | Link identity; preserve an existing turn in the same chat |
| Submission | Working; clear previous completion, cancellation or failure |
| Progress | Working unless this turn failed, ended or was cancelled |
| Permission/question wait | Waiting for input; alerts once it has held 1.5 seconds; first in F8 order |
| Answer key (Enter, a digit, `y` or `n`) while a hook-reported wait is open, from the keyboard, a peek's answer bar or the main agent's `press_key` | Working again at once; the screen is sampled as after an interrupt until the next hook |
| Stop after work | Done: one completion, suppressed when this terminal has focus |
| Duplicate or unmatched Stop | No additional completion |
| Failure during a live, uninterrupted turn (Claude StopFailure, OpenCode `session.error`, Grok StopFailure off Windows, Pi error) | Failed, shown as "Stopped on an error": one failure alert; kept until acknowledged; reached by F8 |
| Failure after a local interrupt or with no turn under way; cancellation (including OpenCode's `MessageAbortedError`); session end | Idle, no alert |
| CLI exit | Release that process; retain shell event ordering; one exit alert |
| Shell restart | New generation; invalidate old callbacks and ordering |

Only hook evidence produces `failed`; the screen never does. Acknowledgement
(focusing, jumping to or typing into the pane) clears a pending completion or
failure even before the attention timer paints it; neither the failure event
itself nor tool teardown after it counts as one. A watched terminal goes
straight to idle. A local interrupt, or an answered permission, temporarily
enables fresh screen sampling. A stable live prompt can settle it to cancelled,
never to done. This handles Claude's missing Stop-on-interrupt event, and a
refused permission that ends the turn without a hook. An answer given within the
wait's 1.5-second hold plays no tone. Ordinary protocol work never completes
from silence, a ready-looking composer or a timeout.

Fallback reads xterm's parsed active buffer, not ANSI bytes or the scrollback
viewport. It requires local submission after a recognized composer, observed busy
UI, then a stable ready prompt (2 seconds, with 1 second of visible quiet).
Pending writes block completion. Paste, focus reports, resize redraws and restored
history cannot manufacture a turn. Unsupported/custom/localized layouts may stay
unknown. Screen inference never assigns conversation identity. With Claude's
`http` hooks switched on, a Claude pane's screen is also read until the first
`http` event arrives from that shell generation, as evidence for the self-check
below.

### Alerts

`done`, `waiting`, `failed` and `exited` each alert once
(`src/lib/agentNotify.ts`): a sound, and an OS toast while no Keel window is
focused.

| Kind | Toast | Tone |
| --- | --- | --- |
| `done` | "_title_ finished" | A rising fifth, two overlapping notes |
| `waiting` | "_title_ needs input" | Two separate rising taps a minor third apart |
| `failed` | "_title_ stopped on an error" | A falling tritone, slightly louder |
| `exited` | "_title_ exited" | The `done` tone |

The sound is skipped only while that pane's terminal has focus. A wait must hold
for 1.5 seconds (`WAIT_HOLD_MS`) before it alerts, and alerts once. For agents
read off the screen, a wait that comes back within 10 seconds of one already
alerted is the same wait; each hook-reported wait is a new one. Repeats of one
pane and kind within 2 seconds are dropped, and alerts within 3 seconds of each
other make one sound unless a more urgent kind arrives (waiting, then failed,
then done and exited). Nothing alerts while restoring, for editor panes, or for
panes without an agent. A muted pane (**Mute desktop notifications**) skips the
toast and still plays the sound. Quiet mode holds back sound and toast for every
kind; each tone can also be switched off on its own, which leaves the toast. The
volume has four steps, Normal being the level Keel always played at
(`src/lib/chime.ts`).

### F8 and turn clocks

F8 goes to the first pane that needs you: questions (`waiting`), then failures,
then finished panes, each oldest first by the time it entered that state
(`doneAt`, `src/lib/island.ts`). It skips the pane you are looking at and parked
projects. The sidebar ranks a deck or project by waiting, then failed, then
working, then done (`src/lib/paneStatus.ts`).

A turn starts when a pane goes from idle, done or failed to working or waiting,
and lasts through a question (`src/lib/turnClock.ts`). A working turn with no
output for 5 minutes is quiet; any output, a spinner's redraw included, ends
that, and a wait is never quiet. Quiet is shown, never alerted: board and
switcher rows read "Working 4m" or "Quiet 12m", and the sidebar dot's tooltip
"Working 14m · quiet 12m". Labels move every 30 seconds while the window is in
front. `turnStart` and `quietSince` are not persisted; the store sets them only
when a turn starts, ends or goes quiet. The same turn edges drive the
checkpoints described in [review](review.md#turn-checkpoints).

### Activity trail

For Claude Code, Codex and Grok Build panes of awake projects whose agent is
running and whose conversation is linked, one background thread (`keel-trail`,
`src-tauri/src/trail.rs`) follows the conversation file:

| CLI | File |
| --- | --- |
| Claude Code | `<home>/projects/<dir>/<id>.jsonl` |
| Codex | `<home>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, or `archived_sessions/` |
| Grok Build | `<home>/sessions/<cwd>/<id>/updates.jsonl`, and `signals.json` beside it |

`<home>` is the profile's folder under Keel's `accounts/`, or for the default
login `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME` from Keel's own
environment (set but empty counts as unset), else `~/.claude`, `~/.codex` or
`~/.grok`; the same rule serves Codex capture, hand-off and plan limits (see
[handoff](handoff.md#reading-each-cli)). The thread stats each file about once
a second and reads only the complete lines added since; a file that shrank, was
recreated or whose first bytes changed is read afresh, and one already long is
picked up from its last 4 MB. A missing file is looked for again after 5
seconds, and at most 64 panes are followed. Records go through the handoff
readers one at a time (`src-tauri/src/trail_read.rs`). Each pane gets a summary:
the tool call in flight and its target, the first line of what the agent last
said, how full its context window is, and the files it wrote this turn. The main
window hears `trail:update` only when a summary changes, at most every 900 ms
per pane, and keeps it in the store, unpersisted; screens and the board get it
through the mirror. Nothing is logged, kept or run, and no lock the terminals
use is taken. opencode, whose conversation comes out only by running it, and Pi
are not followed.

The line shown on the board, in the switcher and in the sidebar dot's tooltip
(`src/lib/trail.ts`) is the act while working ("Editing src/state/store.ts",
"Running pnpm check", "Reading 3 files", "Searching for useKeel", "Thinking"
when no call is in flight), the first line of what the agent last said while it
waits (or the call it is on), is done or has failed, and nothing when idle. A
new prompt clears the last message and the file list. A changed conversation ID
(`/clear`, `/new`) restarts the tail and drops the old summary; late updates
for the previous conversation are ignored. Each request to change what is
followed carries a number that only grows, so one that lands late can't undo a
newer one. Parked projects' panes are not followed; waking a project follows
them again.

Context fill comes from Claude's latest main-thread usage record (input, cache
and output tokens) against `max_input_tokens` for that exact model in Claude
Code's model catalogue cache, from Codex's `last_token_usage.total_tokens`
against `model_context_window`, and from Grok's `signals.json`. The pane header
shows it faint, "64%", or the token count ("412k") when the window is unknown.
At 70% it becomes a chip whose tooltip ends "A compact or hand-off is near."

### Follow-up queue

A message queued with **Send when it finishes…** (`src/lib/followUps.ts`) is
sent when a turn ends as done, by status or by the runtime's `lastTurn`, so a
finish you watched counts. It waits for the screen to settle (800 ms of quiet,
6 seconds at most) and sends one message per finished turn; a pane at rest gets
it at once. The queue holds when the last turn failed or was cancelled, when
Keel can't tell how it ended (including a sent message that didn't start a turn
within 20 seconds), while the agent waits for an answer, a hold that lifts
when the turn carries on, and while you have an unsent draft in the agent's
prompt (`src/lib/composerDraft.ts`: typed or pasted text, cleared by Enter,
`Ctrl+C`, `Ctrl+U` or deleting it all; keys during a question and text Keel
types itself don't count), a hold that lifts when the draft is sent or cleared
or on **Resume**. Messages belong to the agent process they were queued for: an
exit, a restart or closing the pane drops them, with a toast that can copy
them. The queue lives in memory only.

Everything that types into a pane (`terminalType`: the queue, Send to agent,
Send to several panes, first prompts, hand-off, the main agent's
`send_to_pane`, a peek's typed answer) requires that the pane's agent has been
seen in this shell generation, by the process watcher or a hook
(`src/state/typing.ts`); otherwise a message would land at a shell prompt and
each line would run, so nothing is typed. Each typer holds the pane from its
paste to its Enter and the next waits its turn (`src/lib/typingLock.ts`). Key
presses (a peek's keys, `press_key`) take neither.

### Parked projects

A parked project's panes have no process. Parking clears their status, `doneAt`,
turn clocks and `exited` flag, and they are left out of the supervisor, the
status tracker (so turn clocks and alerts), F8 and the waiting lists, the board,
the switcher, peek and history, the restore count, hand-off, pop-out and windows
of their own, the activity trail, the usage meter's running CLIs, and every
list of agents to act on: Send to several panes, the Send to agent picker,
Send when it finishes and the away log (`paneRefs` and `awakeProjects` in
`src/lib/island.ts`; `isAwakePane` in `src/lib/parking.ts`). The main agent
sees the project as parked, with no pane IDs.

## Claude Code over HTTP

With **Hear from Claude Code without starting a process** on (Preferences ›
Performance, off by default; see [performance](performance.md)), Keel writes
Claude Code `http` hooks instead of command hooks for UserPromptSubmit,
PreToolUse (still matching only AskUserQuestion), PostToolUse,
PermissionRequest, Stop, StopFailure and SessionEnd. SessionStart stays a
command hook; it runs once per session. Each entry is
`{"type": "http", "url": "http://127.0.0.1:<port>/claude-hook", "timeout": 1,
"headers": {"X-Keel-Token": "$KEEL_HOOK_TOKEN", "X-Keel-Port": "$KEEL_HOOK_PORT"},
"allowedEnvVars": ["KEEL_HOOK_TOKEN", "KEEL_HOOK_PORT"]}`, so the pane's
capability travels in a header taken from the pane's environment. They go into
every Claude settings file that holds Keel's groups: the default home's and each
profile's under `accounts/` (`src-tauri/src/claude_http.rs`,
`src-tauri/src/hook_config.rs`).

The switch can be turned on only on Windows; only when every Claude Code install
Keel finds (one launcher per folder on PATH, in the catalogue's search paths and
beside the detected executable) has a readable version of at least 2.1.63, from
the executable's version resource or the package beside a shim; and only when
the default home's settings neither limit hook addresses (`allowedHttpHookUrls`)
nor leave the two variables out of `httpHookAllowedEnvVars`. Otherwise the reason
shows under the switch.

An `http` event carries no process identity, so the connection says who sent it.
While Claude waits for the answer, Keel looks the connecting socket up in the
system's TCP table (`GetExtendedTcpTable`, `src-tauri/src/tcp_owner.rs`) and
applies the helper's rule: the sender is the pane's Claude or runs under it,
with no other agent in between. An event whose sender can't be resolved is
dropped; one without a token is not looked up. Every request is answered with an
empty `200` before anything slow, since Claude holds the tool call until then.

The URL needs a port that stays put. The listener's port is saved, with whether
the switch is on, in `claude-hooks.json` in Keel's config folder, and bound
exclusively so no second socket can share it. When another Keel holds the port
(a development build beside the installed one), that Keel answers for this
one's panes: an event whose token it doesn't know is passed on to the port named
in `X-Keel-Port`, and the receiving Keel checks the process tree itself. When
another program holds it, Keel moves to a new port and rewrites the URLs.

Keel puts its command hooks back when it quits, in the files it switched where
they point at its port. Only a crash leaves the `http` hooks in place: until Keel
starts again, Claude sessions show a hook error and can wait up to a second on
each step. At the next launch the listener takes the saved port again and the
hooks are applied again, or replaced by command hooks where no Keel answers on
their port.

The switch can't be tried before it is on, and an event that never arrives looks
like an idle pane, so a Claude pane's screen keeps being read until an `http`
event arrives from it. A turn there is Enter followed within 15 seconds by
Claude's busy line. If two such turns in one pane pass without an `http` event
within 20 seconds of either, Keel turns the switch off, puts the command hooks
back, and says so once: "Keel went back to its helper for Claude Code"
(`src/lib/claudeHttpCheck.ts`, `src/lib/claudeHooks.ts`).

With the switch on, Claude posts the whole event, prompt and tool output
included, to the loopback socket. Keel reads only `session_id`,
`hook_event_name`, `tool_name`, `source`, `turn_id`, `agent_id`,
`parent_session_id` and `subagent_type`, from at most 8 MB, and keeps nothing
else. An event relayed to another Keel carries identifiers only, and the command
helper still sends identifiers only.

## Persistence

Accepted IDs are saved immediately with provider and account. Writes are serialized;
closing also drains identities queued during the close-time write. Failed saves
show Retry save. A failed close-time save keeps the window open. Atomic JSON
replacement and failed-load protection remain.

Resume commands name the exact saved ID and preserve quoted executable paths.
Unlinked panes launch fresh. The unused recent-session API, private SQLite schema
readers, timestamp discovery code and SQLite dependency have been removed.
`sessions.rs` retains ID validation and the exact-ID legacy Grok identity repair.

Grok and Codex are the exceptions to hook capture on Windows. For Grok, its HTTP
hooks also accept only `https://` and refuse loopback. Instead, Enter in a Grok
pane makes Keel read Grok's own registry of
live chats (`active_sessions.json`) after 2 and 10 seconds. It takes the entry
whose `pid` is a `grok` process under that pane's shell, newest first, and
ignores entries opened before that process started (an earlier holder of the
PID). New Grok panes still launch bare; the captured ID is resumed with
`--resume`, and a `/new` is picked up on the next Enter.

Enter in a Codex pane on Windows likewise makes Keel look, after 2 and 10
seconds, for the rollout that belongs to it (`codex_pane_session` in
`sessions.rs`). Codex writes nothing until a conversation's first message, and
that first line carries its own time stamp, so a rollout is a candidate only if
its first line was written between a second before the later of the pane's
Codex start and that Enter, and 12 seconds after the Enter. It must also have
begun in the pane's folder no earlier than a second before that Codex started,
on the pane's login (the profile's folder, or `CODEX_HOME`), by a person at the
terminal rather than a subagent, and not be taken: held by another open pane or
on the recently-closed list. Only the first line (`session_meta`, up to 1 MB) of
rollouts modified since then is read. If the pane's own linked rollout was
written to since the Enter, the Enter went there and nothing changes. Keel links
a candidate only when it is the only one and no other Codex pane on the same
login and folder could have begun it, that is, one whose Codex was running and
in which Enter was pressed around the same moment (`src/lib/sessionCapture.ts`).
When it can't tell and the pane's own conversation wasn't written to, the pane
is unlinked on the last look, 10 seconds after the Enter: the next launch starts
fresh, and the trail, hand-off and the closed list treat it as having no
conversation. A `/new` is picked up on the next Enter, beside an earlier-started
Codex pane too, and the captured ID is resumed with `resume`. A linked Codex
pane reopens its conversation after a restart and can be handed off.

Grok also imports the hooks in `~/.claude/settings.json`, which holds Keel's Claude
observer. On Windows every Keel shell sets `GROK_CLAUDE_HOOKS_ENABLED=0`, so
Grok skips that file instead of starting a console shell for each event. A
user's own Claude hooks therefore do not run inside Grok in a Keel pane.

Pi's ID comes from its extension's `session_start`; a linked Pi pane shows the
linked mark and reopens its conversation with `--session` after a restart.

The linked indicator confirms a captured ID, not a successful future resume.
Deleted provider history, disabled persistence, external account changes or an
unsupported CLI version can prevent resumption. A hard kill can interrupt a save.
This is conversation resumption, not PTY resurrection or scrollback persistence.

## Verification

Run `pnpm check` for type checking, frontend tests, rustfmt, Clippy with warnings
denied, and Rust tests. Relevant behavior coverage:

- `attentionTracking.test.ts`: five regressions first demonstrated failing against
  the old implementation, plus store/timer, focus, hidden-deck and generation
  tests, a failure reached by F8, the wait tone, quiet mode, the turn clock, and
  an answered permission ending the wait before its tone.
- `agentRuntime.test.ts`: watcher ordering across all four providers, retired
  processes and turns, interruption, paste and malformed events, failure,
  cancellation after an interrupt, and `lastTurn`.
- `agentNotify.test.ts`: quiet mode, per-pane mute, the 1.5-second wait hold,
  sound coalescing and toast text. `chime.test.ts`: the three tones and volume.
- `island.test.ts` and `paneStatus.test.ts`: F8 order and the needs-you ranking.
  `turnClock.test.ts`: turn starts, quiet and labels.
- `trail.test.ts` and `trailFollow.test.ts`: trail phrases, truncation, context
  fill, and which panes are followed.
- `sessionCapture.test.ts`: Codex rivals and IDs already taken, the closed list
  included. `codexCaptureStore.test.ts`: the store sends the Enter time, rivals'
  Enters and taken IDs, and binds, or unlinks only on the last look.
  `piHooks.test.ts` runs the embedded Pi extension: event order, aborted against
  errored runs, prompts outside a run, a new session. `opencodeHooks.test.ts`: an abort counts as a cancellation.
- `followUps.test.ts`: when a queued message sends, holds and is dropped.
  `composerDraft.test.ts`: what starts and clears a draft. `typingGuard.test.ts`:
  an agent never seen running is treated as a shell, drafts against Keel's own
  typing, and the main agent's refusals. `typingLock.test.ts`: two typers take
  turns from paste to Enter.
- `parking.test.ts`, `parkingStore.test.ts` and `parkedStore.test.ts`: parked
  panes out of the supervisor, tracker, board and every list of agents to act
  on, even after a late sighting of their agent.
- `claudeHttpCheck.test.ts`: screens read until an `http` event, two missed
  turns turning the switch off, Enters without a turn, helper events and other
  agents ignored. `backend.test.ts`: trail follow requests are numbered.
- `persistRestore.test.ts`: eight concurrent panes written to a temporary disk
  file and reloaded, separate accounts, replacement processes, stale events,
  failed writes and recovery.
- `persistQueue.test.ts`: delayed writes and identity changes during close.
  `launch.test.ts`: exact-ID arguments including quoted Windows executables.
- Rust hook tests: real child processes, open stdin, loopback HTTP, process-tree
  checks, Tauri serialization, identity, isolation and revocation. The test
  executable stands in for a provider; this does not test its hook loader.
  `hook_config.rs` also covers where Pi's extension is written, and switching
  Claude's groups to `http` hooks and back to the same bytes. `agent_hooks.rs`:
  an `http` event delivered with a neutral reply, a sender outside the pane's
  Claude refused, another Keel's pane relayed. `tcp_owner.rs`: the process on
  the other end of a real loopback connection. `claude_http.rs`: the saved port,
  version judging and settings restrictions.
- Rust trail tests (`trail.rs`, `trail_read.rs`): line-at-a-time reading, a
  replaced file, the 4 MB tail, the once-a-second throttle and the model's
  window. `sessions.rs`: a Codex rollout's first line must follow the pane's
  Enter, another pane's earlier conversation is never taken, an ambiguous pick
  unlinks. `usage.rs`: a CLI home variable wins over the home folder.
- OpenCode tests execute the exact embedded plugin. Config tests preserve user
  hook groups, Codex trust and disabled settings.

Release smoke coverage still requires interactive conversations in the native app:
two panes of one provider, separate accounts, approval/reply, interruption, long
tools, /clear or /new, exit/relaunch, close/reopen and hidden decks. Fixtures cannot
establish compatibility with every future provider release.
