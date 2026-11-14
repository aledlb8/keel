# Performance

A dozen agents, each with its own MCP servers, builds and tests, can slow the
whole computer. Keel can run them below your own programs, show what each
terminal's processes are using, skip the git work it does at every turn, and let
Claude Code report to Keel without a process per tool call. The switches are
under **Performance** in [Preferences](preferences.md).

| | |
| --- | --- |
| See what each terminal is using | **View › Load…**, "Load" in `Ctrl+P`, **See what each terminal is using** in Preferences, or the gauge in the status bar. |
| Run agents below your own programs | **Run agents at lower priority**: **In the background** (the default), **Always** or **Never**. |
| Stop taking turn checkpoints | Turn off **Take a checkpoint of each agent turn** (on by default). |
| Let Claude Code post its events | Turn on **Hear from Claude Code without starting a process** (off by default). |

## Priority

With **In the background**, every pane's shell starts at Below normal priority,
so the agent CLI, its MCP servers and every build or test it runs inherit it.
The pane you are typing into, in the Keel window that has the keyboard, stays at
Normal so its CLI answers at once; while the agent board has focus, or no Keel
window does, no pane is in front. When focus moves, the panes affected have
their running process trees re-classed from one process snapshot, once the
change has held still for 300 ms, and checked again a second later. **Always**
keeps even the pane you are typing into at Below normal; **Never** runs agents
on equal terms with your other programs.

Only Normal and Below normal are ever exchanged. Nothing is raised above Normal,
a process that chose another class for itself is left alone (except one that
lowered itself to Below normal, which is raised while its pane is in front),
and nothing outside a pane's own process tree is touched. Priority only decides
who waits when the processor is contended: it does not reduce memory, the
number of processes, disk or network use, and when the processor is free agents
lose nothing. It works on Windows only; elsewhere the setting does nothing,
because an unprivileged process lowered once cannot be raised again.

## Load

**Load** lists every running terminal, heaviest first by **CPU** or by
**Memory**: its agent, title and project, the process names that recur ("node
×6, python ×2"), how many processes its tree holds, their memory and their CPU.
Click a row to go to that pane. Above the list are the totals for everything
Keel started, itself included, with the computer's own CPU and committed memory
beside them ("70 GB of 76 GB committed (92%)"). Below it, **Keel itself** (its
window, and the console behind each terminal) and one line per parked project:
"Parked — nothing running". Memory is private bytes, what Windows has set aside
for those processes alone. When three or more agents each run the same number of
helper processes (three or more), one line says so: "17 agents each run 9 helper
processes. Helpers an agent starts for itself, such as MCP servers, are set in
that agent's own settings." The view measures every two seconds, only while it
is open and Keel is in front.

The gauge in the status bar opens it. While Keel is in front it reads the
processor and committed memory every five seconds, and grows words only for
pressure that lasts: **CPU busy** after the processor has been 90% busy for 20
seconds, **Memory nearly full** after committed memory has held at 90% of its
limit for 10. Each clears once the reading has been clearly lower (under 80% and
85%) for 15 seconds.

## Turn checkpoints

Each agent turn runs a few git commands as it starts and ends (see
[review](review.md#turn-checkpoints)). With **Take a checkpoint of each agent
turn** off, a turn that begins records nothing and takes no snapshot; one already
running still gets its end. With no turns to list, **Agent turns** in the git
panel then says "Turn checkpoints are off", with **Turn them on in
Preferences**.

## Claude Code without a helper process

By default Claude Code runs a hook command for every event: Git Bash and Keel's
small helper, two process starts per tool call, for every Claude session on the
computer.
Claude Code 2.1.63 and later can post a hook event itself. With **Hear from
Claude Code without starting a process** on, Keel writes `http` hooks into
Claude Code's `settings.json` for every event that takes them, posting to
`http://127.0.0.1:<port>/claude-hook`, and nothing is started per tool call.
SessionStart stays a command hook, since Claude Code takes only command hooks
there; it runs once per session. The switch works on Windows only, and Keel turns it on only when every
Claude Code install it can find is new enough, and says why under the switch
when it can't be turned on (an older Claude Code, one whose version it can't
read, settings that limit hook addresses or variables, another copy of Keel
holding the port).

Keel puts its command hooks back when it quits. Only a crash leaves the `http`
hooks in place: until Keel starts again, Claude Code sessions outside Keel show a
hook error and can wait up to a second on each step. If a Claude pane visibly
runs two turns and no event arrives from it within 20 seconds, Keel turns the
switch off, puts the command hooks back and says so once: "Keel went back to its
helper for Claude Code". How the events are checked is in
[agent activity](agent-activity.md#claude-code-over-http).

## How it works

| Part | File |
| --- | --- |
| Priority classes and the pane in front | `src-tauri/src/priority.rs`, `src-tauri/src/pane_tree.rs`, `src/lib/agentPriority.ts`, `src/state/priority.ts` |
| Measuring processes and the machine | `src-tauri/src/load.rs`, `src/lib/load.ts`, `src/state/load.ts` |
| The Load view and the status-bar gauge | `src/components/LoadDialog.tsx`, `src/components/LoadChip.tsx`, `src/lib/pressure.ts` |
| Claude Code's `http` hooks | `src-tauri/src/claude_http.rs`, `src-tauri/src/tcp_owner.rs`, `src/lib/claudeHttpCheck.ts` |

Tests: `agentPriority.test.ts`, `load.test.ts`, `pressure.test.ts`,
`turnCheckpointsOff.test.ts`, `claudeHttpCheck.test.ts`, and the Rust tests in
`priority.rs`, `load.rs`, `pane_tree.rs`, `claude_http.rs` and `tcp_owner.rs`.
