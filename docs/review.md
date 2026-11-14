# Reviewing and steering agents

Agents rewrite files while you read them, and you often want to say "look at
this" or "do that next" without stopping them. This page covers what the editor
and the git panel do when files change under you, the checkpoint Keel takes of
every agent turn, and the ways to send an agent something.

## Steering

| | |
| --- | --- |
| Send what you are looking at | **Send to agent…** in the editor's right-click menu, or `Ctrl+Shift+A` in the editor for the selected lines (the caret's line when nothing is selected). In a diff: **Send to agent** on a hunk's header or on the bar that appears when lines are picked, the toolbar icon for the whole diff, or `Ctrl+Shift+A` (the picked lines, otherwise the whole diff). Also in the menus of file-tree rows, git changes rows (one or several) and search results. |
| Queue a message for when the agent finishes | **Send when it finishes…** in the pane's menu, or `Ctrl+Shift+L`. |
| Send one prompt to several agents | **Send to several panes…** in the **Project** menu or a project's or deck's right-click menu, or `Ctrl+Shift+M`. |
| Give new agents a first prompt | **First prompt · optional** in **Add terminals**. |

**Send to agent** opens a composer showing the reference as it will be typed: a
path relative to the agent's folder with forward slashes, and the lines
(`src/lib/tree.ts:120-134`). A change says which: `(uncommitted change)`,
`(staged change)`, `(change from commit abc1234)`, `(unsaved edit)`, or, from a
turn's diff, `(change Claude Code made in one turn, 14:02 to 14:09)`. Add a
note ("What should it do with this?") and choose whether the text goes along:
**Include the change itself** is on by default and sends the change as a fenced
`diff` block, because its lines may not be what is on disk; **Include the
selected text** is off by default, since the agent can read the file itself.
Quoted text stops at 20,000 characters with a line saying how much was left
out. **To** lists the project's running agents with their status (never plain
shells), starting on the one you were in last. **Send** types and submits it;
when the agent is working or waiting it reads **Send when it finishes** and
queues it instead. It also queues, rather than typing after your words, when you
have a half-written prompt in that pane ("Queued for _pane_"). **Insert** types
it into the agent's prompt unsent and takes you there. `Ctrl+Enter` sends, `Ctrl+Shift+Enter` inserts. Lines can be picked
in every diff, commit and turn diffs included.

**The follow-up queue.** A queued message is typed and submitted once the
agent's turn ends as done and its screen has been quiet for 800 ms (6 seconds at
most). An agent at rest gets it at once; several go one per finished turn, in
order. The pane header shows **2 queued**, which opens the list: **Move up**,
**Move down**, **Edit**, **Send now**, **Cancel this message**. The queue holds,
and the chip reads **2 queued — held**, when the last turn stopped on an error,
when it was stopped before it finished, while the agent waits for your answer
(this one lifts by itself when it works again), or when Keel couldn't tell
whether the turn finished, including a sent message that hasn't started a turn
within 20 seconds. It also holds while you have a half-written prompt in the
pane: "Held: you were typing in _agent_'s prompt. It goes once you send or clear
that." Typed or pasted text counts as a draft; Enter, `Ctrl+C`, `Ctrl+U` or
deleting it all clears it, and keys pressed while the agent asks a question
don't count. **Resume** lets it go again (for a draft hold, it lets the draft
go too). Messages belong to the agent
process they were queued for: when it exits or restarts, or the pane closes,
they are dropped with a toast that can copy them back. Queues are kept in
memory only, so nothing fires into a conversation after a restart.

**Several panes.** "Agents at rest get it now. Working ones get it when their
turn finishes." The dialog lists the running agents by deck, the current
project's first and the others under **Include other projects**. Agents on the
front deck that are neither working nor waiting start ticked, and each row says
**Sends now**, **Queues** or **Queues, held**; a pane with your draft in it is
queued for instead of typed into.

**First prompt.** Each agent opened from the dialog gets the prompt typed and
submitted once it is running, has been quiet for 1.2 seconds, and (for the CLIs
Keel knows) shows its prompt. Shells don't get it. One that isn't ready after a
minute, asking for a sign-in say, is left alone, with a toast offering **Send
it now**.

**What Keel types into.** Keel types only into an agent it has seen running in
that terminal since the shell started. Into anything else, a pane whose CLI
never started or has exited, a message would land at a shell prompt and each
line would run, so nothing is sent: **Send to agent** says "Nothing was sent to
_pane_" and why, **Send to several panes** says how many "weren't running an
agent, so nothing was typed there", and **Send when it finishes…** refuses with
"No agent is running in that pane". Only one of Keel's typers (the queue, Send
to agent, several panes, a first prompt, a hand-off, the main agent, a peek's
answer) types into a pane at a time, from its paste to its Enter, so two
messages never merge into one prompt.

## Files that change under you

| When | The editor |
| --- | --- |
| An agent rewrites an open file you haven't edited | Replaces only the span that changed, so the caret, selection and scroll stay put, and keeps the change out of undo history. |
| The file has CRLF line endings | Holds LF text while you edit and compares in LF, so a rewrite never marks it unsaved. Saving writes the file's own endings back: one kind on every line, or, for a file that mixes them, each untouched line's own and the most common one for lines you added. |
| It changes on disk while you have unsaved edits | Shows "_name_ changed on disk while you had unsaved edits." with **Reload from disk**, **Compare** (a read-only diff of the disk (−) against your edits (+), and **Back to editing**) and **Keep mine** (the next save overwrites the disk). Saving is refused until you choose. |
| It is deleted while you have unsaved edits | Shows "_name_ was deleted on disk. Your unsaved edits are still here." with **Close** and **Keep mine** (saving writes the file again). |
| It isn't UTF-8 | Opens it read-only, marked **Read-only: not UTF-8 text**, so a save can't write `�` over characters Keel couldn't read. |
| No file watcher is available | Checks open files' modification times every 4 seconds and follows the ones that moved. |

A file tab's right-click menu has **Reload from disk** and **Close**. **Delete**
in the file tree moves the file or folder to the Recycle Bin on Windows (and
removes it outright elsewhere), and asks first when open files inside it have
unsaved edits. Something Windows can't recycle (on a network drive, or too big
for the bin) is never destroyed without a word: deleting it from the file tree
or discarding it as an untracked file asks "Delete _name_ permanently?" ("It
can't go to the Recycle Bin, so deleting it can't be undone.") and goes only on
**Delete permanently**. Quitting Keel, and removing a project, ask about the
unsaved files of every project, not just the one in front ("Discard unsaved
changes?").

In the git panel:

- **Discard changes** on a row under **Changes** puts the file back to what is
  staged, so staged work stays; when part of the file is staged it reads
  **Discard unstaged changes**. **Discard all changes** on a row under
  **Staged** takes the file back to its last commit; a file new in the index is
  unstaged and sent to the Recycle Bin. **Discard everything** in the ⋯ menu
  asks "Discard every change, staged too? This can't be undone". Untracked files
  go to the Recycle Bin on Windows.
- Staging, unstaging or discarding picked lines acts on the diff they were
  picked from, as it was when you picked them. A hunk or lines of a file that
  changed since its diff was drawn are refused: "This file changed since the
  diff was drawn. Look at it again and retry."
- A fully staged file's working diff says "All of this file's changes are
  staged."
- Conflicted files are listed under **Merge conflicts**. Their diff says "This
  file has conflicts" and offers **Open file**, **Take ours**, **Take theirs**
  and **Mark resolved**; the commit box waits until they are resolved.
- Only git's own header makes a diff binary, so a text diff that mentions
  "Binary files" shows as text.

## Turn checkpoints

Every agent turn, in every CLI Keel tracks the status of, gets a checkpoint of
its folder's work tree when it begins and another when it ends. A turn begins
when the pane goes from idle, done or failed to working or waiting. Plain shells
get none. **Take a checkpoint of each agent turn** under Performance in
[Preferences](preferences.md) turns this off: a turn that begins then records
nothing, and one already running still gets its end.

A checkpoint is a commit object that no ref points to, with HEAD as its parent.
It is written through a temporary copy of the index: `git add --all` (which
respects `.gitignore` and takes untracked files), `write-tree`, `commit-tree`.
The real index, HEAD, branches, the stash and the reflog never move, and nothing
appears in `git log --all`. The objects sit in the repository's object store
until git's own gc collects them; Keel keeps only their ids, in memory, for the
last 10 turns of each pane, so the list starts empty after a restart. A snapshot has 5
seconds. A turn goes without one, and says why, when the folder isn't in a git
work tree, a merge or rebase is in progress, git is too slow, or another
snapshot of the repository was still being taken after a start had waited 2
seconds for it. Submodules are left out, and a
turn lists at most 1,000 files.

A checkpoint is of the folder, not of the agent. Two agents working in one
repository share every checkpoint, and each turn's change set holds both
agents' edits.

| | |
| --- | --- |
| See what each turn changed | **Agent turns** in the git panel (the robot icon, after **Changes**). One row per turn, newest first: the agent, the pane, when, how long ("working 4m" while it runs), how many files and the lines added and removed. Open a row for its files; a running turn's list is read when you open it, then every 15 seconds while it stays open. |
| Read one file's change | Click it. It opens as a read-only diff from the start of the turn to its end, tagged like **Claude Code turn · 14:02 – 14:09** (**… – now** while it runs, or when its end has no checkpoint). The tab stays a turn's diff when it is reopened or the layout restored (after a restart it is tagged **Turn from** and the checkpoint's short id); once git has collected the checkpoint it says "This turn's checkpoint is no longer in the repository." **Send to agent** from it reads like `(changes Claude Code made in one turn, 14:02 to 14:09)`. |
| Go to a pane's latest turn | **Changes this turn** (**Changes so far this turn** while it runs) in the pane's menu. |
| Take a whole turn back | **Rewind this turn…** under the open turn, or in the pane's menu when its project is the one in front. |
| Take one file back | **Restore to the start of the turn…** in the file's menu. |

An open turn notes what to know before trusting it: that it has no checkpoint
and why, that the agent is still working, that its end had no checkpoint so the
list runs to the files as they are now and can't be rewound as a whole, that another agent "was also working in
this repository during this turn, so its edits are in this list too", or that
"It made commits along the way. Rewinding changes the files back and keeps the
commits."

**Rewind this turn?** lists what will happen: the files the turn changed or
deleted are written back as they were when it started, files it created go to
the Recycle Bin, later changes to the same files go too, and commits it made
stay. Only working-tree files change; HEAD and the index do not. Before
writing anything Keel takes a checkpoint and adds to it every file it is about
to write over or take away, as it is on disk, ignored files included; if one of
them can't be read (another program holds it open), nothing changes and the
message names it. The notice that follows has **Undo** for 10 seconds, which
keeps the same kind of copy first. If a file can't be written, the rest still
go back and Undo still covers all of them. A file that turned up after the copy
was taken is left alone ("has no copy to come back from, so it was left as it
is"), as is a folder standing where a file goes or the other way round, and a
file that can't go to the Recycle Bin stays where it is: a rewind never deletes
anything for good. A rename that only changed a name's case is not binned.

A whole-turn rewind is refused while that agent is working in the pane, while
the turn's end is still being recorded, when the turn's end has no checkpoint
("This turn's end has no checkpoint, so its changes can't be told apart from
later ones. Restore files one at a time instead."), and when another agent
worked in the repository during the turn: "Another agent worked here during
this turn, so rewinding it would undo that agent's edits too. Restore files one
at a time instead." **Restore to the start of the turn…** is refused only when
the turn has no start checkpoint or while the agent works; it asks first in a dialog, **Restore _name_?**, which says
whether the file changed again after the turn ended (or that it can't be told,
when the end has no checkpoint), since those later changes go too.

## How it works

| Part | File |
| --- | --- |
| Line endings kept on save | `src/lib/lineEndings.ts` |
| Following a rewrite without moving the caret or entering undo | `src/lib/editorSync.ts`, `src/components/editor/CodeEditor.tsx` |
| Changed-on-disk bar, compare, polling without a watcher | `src/components/editor/EditorPane.tsx`, `CompareView.tsx`, `src/state/workspace.ts` |
| Recycle Bin, and asking before a permanent delete | `src-tauri/src/trash.rs`, `src/state/workspace.ts` |
| Asking about unsaved files on quit | `src/lib/closeGuard.ts` |
| Discards, picked lines, conflicts | `src-tauri/src/git.rs`, `git_ops.rs`, `src/components/inspector/git/Changes.tsx`, `src/components/editor/DiffView.tsx` |
| Taking checkpoints, diffing and rewinding them | `src-tauri/src/checkpoint.rs`, `src/lib/checkpoints.ts` |
| Turns, overlaps and refusals | `src/lib/turns.ts`, `src/state/turns.ts` |
| The Agent turns page, the pane-menu entries, turn diff tabs | `src/components/inspector/git/Turns.tsx`, `src/components/menu/turnEntries.ts`, `src/components/editor/TurnTag.tsx`, `src/lib/editorRefs.ts` |
| Send to agent: references and targets | `src/components/steer/SendToAgentDialog.tsx`, `src/lib/agentMessage.ts`, `src/lib/agentTargets.ts` |
| The follow-up queue | `src/lib/followUps.ts`, `src/state/followUps.ts`, `src/components/steer/FollowUpChip.tsx` |
| Several panes, first prompts | `src/components/steer/BroadcastDialog.tsx`, `src/state/steer.ts` |
| Drafts, agents Keel has seen, one typer per pane | `src/lib/composerDraft.ts`, `src/state/typing.ts`, `src/lib/typingLock.ts` |

When a turn ends, its end checkpoint waits for any snapshot of the repository
already running and takes the next one, so it never misses the turn's last
edits; starts within a second of each other share one snapshot. A running
turn's live file list gives way to waiting checkpoints and reuses a snapshot up
to 5 seconds old. Tests: `lineEndings.test.ts`, `editorSync.test.ts`,
`textDiff.test.ts`, `turns.test.ts`, `turnTracking.test.ts`,
`turnCheckpointsOff.test.ts`, `followUps.test.ts`, `agentMessage.test.ts`,
`agentTargets.test.ts`, `composerDraft.test.ts`, `typingGuard.test.ts`,
`typingLock.test.ts`, `closeGuard.test.ts`, and the Rust tests in
`checkpoint.rs`, `git.rs`, `git_ops.rs` and `trash.rs`.
