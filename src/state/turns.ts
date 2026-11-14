/**
 * Every agent turn's checkpoints, live state only — the commits live in the
 * repository, unreferenced, and Keel keeps their ids here for the session.
 *
 * The status tracker (`startAttentionTracking` in store.ts) already says when
 * each pane's turn begins and ends, in `turnStart`. This follows that record:
 * a pane appearing in it took a checkpoint of its folder's work tree, a pane
 * leaving it took another, and the pair is the turn's change set. The turn
 * itself is never waited on: checkpoints are taken in the background and a
 * turn that can't have one simply shows that it has none.
 *
 * Only the main window keeps turns. Screens and the board mirror the main
 * store, not this one, so they show no turns of their own.
 */

import { create } from "zustand";
import { toast } from "sonner";

import { ask } from "../lib/ask.ts";
import {
  checkpointDiff,
  checkpointFiles,
  checkpointRepo,
  checkpointRewind,
  checkpointTake,
  checkpointUndo,
  type Rewound,
  type TurnFiles,
} from "../lib/checkpoints.ts";
import { fileName } from "../lib/git.ts";
import {
  addTurn,
  changedSince,
  headMoved,
  latestTurn,
  noteOverlaps,
  patchTurn,
  restoreBlock,
  restoreMessage,
  restorePaths,
  rewindBlock,
  runningTurn,
  sameRepo,
  turnEdges,
  turnId,
  type Turn,
} from "../lib/turns.ts";
import type { Pane, Project } from "../lib/types.ts";
import type { CommitFile } from "../lib/workspace.ts";
import { useKeel, type KeelState } from "./store.ts";
import { useWorkspace } from "./workspace.ts";

interface TurnsState {
  /** Newest first; each pane keeps its last few. */
  turns: Turn[];
  /** A turn to open in the git panel, once it is on screen. */
  focus: string | null;
  /** A rewind, restore or undo is on its way. */
  busy: boolean;
  setFocus: (id: string | null) => void;
}

export const useTurns = create<TurnsState>((set) => ({
  turns: [],
  focus: null,
  busy: false,
  setFocus: (focus) => set({ focus }),
}));

function patch(id: string, change: Partial<Turn>) {
  const turns = useTurns.getState().turns;
  let next = patchTurn(turns, id, change);
  // Its work tree just became known: the first moment an overlap shows.
  if (next !== turns && change.repo) next = noteOverlaps(next, id, Date.now());
  if (next !== turns) useTurns.setState({ turns: next });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function findPane(state: KeelState, paneId: string): { project: Project; pane: Pane } | null {
  for (const project of state.projects) {
    for (const deck of project.decks) {
      const pane = deck.panes[paneId];
      if (pane) return { project, pane };
    }
  }
  return null;
}

// ---- Following turns ---------------------------------------------------------

function beginTurn(state: KeelState, paneId: string, startedAt: number) {
  const found = findPane(state, paneId);
  if (!found || found.pane.editor || !found.pane.agentId) return;
  const { project, pane } = found;
  const folder = pane.cwd ?? project.path;
  const turn: Turn = {
    id: turnId(paneId, startedAt),
    paneId,
    projectId: project.id,
    agentId: pane.agentId,
    title: pane.title,
    folder,
    repo: null,
    startedAt,
    endedAt: null,
    start: null,
    end: null,
    startHead: null,
    endHead: null,
    pendingStart: true,
    pendingEnd: false,
    missing: null,
    endMissing: null,
    failed: false,
    sharedWith: [],
  };
  useTurns.setState({ turns: addTurn(useTurns.getState().turns, turn) });
  void checkpointTake(folder)
    .then((checkpoint) =>
      patch(turn.id, {
        repo: checkpoint.repo,
        start: checkpoint.commit,
        startHead: checkpoint.head,
        pendingStart: false,
        missing: checkpoint.commit ? null : (checkpoint.reason ?? "no checkpoint was taken"),
      }),
    )
    .catch((error: unknown) =>
      patch(turn.id, { pendingStart: false, missing: errorMessage(error) }),
    );
}

function endTurn(state: KeelState, paneId: string) {
  const turn = runningTurn(useTurns.getState().turns, paneId);
  if (!turn) return;
  // The pane may be gone — closed mid-turn — but its folder is where it was.
  const pane = findPane(state, paneId)?.pane;
  patch(turn.id, {
    endedAt: Date.now(),
    pendingEnd: true,
    failed: state.status[paneId] === "failed",
    title: pane?.title ?? turn.title,
  });
  void checkpointTake(turn.folder, true)
    .then((checkpoint) =>
      patch(turn.id, {
        end: checkpoint.commit,
        endHead: checkpoint.head,
        pendingEnd: false,
        endMissing: checkpoint.commit ? null : (checkpoint.reason ?? "no checkpoint was taken"),
        ...(checkpoint.repo ? { repo: checkpoint.repo } : {}),
      }),
    )
    .catch((error: unknown) =>
      patch(turn.id, { pendingEnd: false, endMissing: errorMessage(error) }),
    );
}

let revealInspector: (() => void) | null = null;

/**
 * Checkpoint every agent turn from now on. `showInspector` brings the files
 * and git dock forward, for "Changes this turn" from a pane's menu.
 */
export function startTurnCheckpoints(showInspector: () => void): () => void {
  revealInspector = showInspector;
  let seen = useKeel.getState().turnStart;
  const unsubscribe = useKeel.subscribe((state) => {
    if (state.turnStart === seen) return;
    const { began, ended } = turnEdges(seen, state.turnStart);
    seen = state.turnStart;
    for (const paneId of ended) endTurn(state, paneId);
    // Off in the preferences: no turn is recorded, so no snapshot is taken.
    // One already running still gets its end, so its pair is whole.
    if (!state.settings.performance.turnCheckpoints) return;
    for (const paneId of began) {
      const startedAt = state.turnStart[paneId];
      if (startedAt !== undefined) beginTurn(state, paneId, startedAt);
    }
  });
  return () => {
    unsubscribe();
    revealInspector = null;
  };
}

// ---- Reading them --------------------------------------------------------------

const repos = new Map<string, Promise<string | null>>();

/** The top of the work tree a project folder is in, asked once per folder. */
export function repoOf(root: string): Promise<string | null> {
  let known = repos.get(root);
  if (!known) {
    known = checkpointRepo(root).catch(() => null);
    repos.set(root, known);
    // A folder that wasn't a repository yet may become one; ask again later.
    void known.then((repo) => {
      if (repo === null) repos.delete(root);
    });
  }
  return known;
}

/**
 * A finished turn's files never change, so they are read once per project
 * folder. A running one's are read fresh every time, as a listing: a
 * snapshot that gives way to any turn's checkpoint (see `checkpointFiles`).
 */
const finishedFiles = new Map<string, TurnFiles>();

export async function turnFiles(turn: Turn, root: string): Promise<TurnFiles> {
  if (!turn.start) throw new Error(turn.missing ?? "This turn has no checkpoint.");
  const settled = turn.endedAt !== null && turn.end !== null;
  const key = `${turn.id}|${turn.start}..${turn.end ?? "now"}|${root}`;
  const cached = settled ? finishedFiles.get(key) : undefined;
  if (cached) return cached;
  const files = await checkpointFiles(root, turn.start, settled ? turn.end : null, !settled);
  if (settled) finishedFiles.set(key, files);
  return files;
}

/**
 * Whether a turn happened in the work tree a project folder is in. A pane can
 * wander off into another repository; that turn's checkpoints are there, and
 * nothing in this project's git panel can read or take them back.
 */
async function turnIsHere(turn: Turn, root: string): Promise<boolean> {
  if (sameRepo(turn.repo, await repoOf(root))) return true;
  toast.error(
    turn.repo
      ? `That turn happened in ${turn.repo}, outside this project's repository.`
      : "That turn wasn't in a git repository.",
  );
  return false;
}

/** From a pane's menu: open the git panel on the pane's latest turn. */
export function showPaneTurn(projectId: string, paneId: string) {
  const turn = latestTurn(useTurns.getState().turns, paneId);
  if (!turn) {
    toast("No turns recorded for this pane yet.");
    return;
  }
  const keel = useKeel.getState();
  if (keel.activeProjectId !== projectId) keel.jumpToPane(paneId);
  revealInspector?.();
  const workspace = useWorkspace.getState();
  workspace.setTab("git");
  workspace.setGitView("turns");
  useTurns.setState({ focus: turn.id });
  const project = keel.projects.find((item) => item.id === projectId);
  if (project && turn.repo) void turnIsHere(turn, project.path);
}

/** The pane's latest turn, for its menu. */
export function paneTurn(paneId: string): Turn | undefined {
  return latestTurn(useTurns.getState().turns, paneId);
}

// ---- Taking them back ----------------------------------------------------------

function settle(root: string) {
  const workspace = useWorkspace.getState();
  if (workspace.root === root) void workspace.refreshGit(true);
}

/** Long enough to read and reach for Undo; hovering holds it too. */
const UNDO_MS = 10_000;

/**
 * Say how a rewind went, with Undo. A rewind that stopped partway — a file
 * another program holds open — says so, and can still be undone: the
 * checkpoint taken first covers every file it set out to touch.
 */
function offerUndo(root: string, result: Rewound, message: string) {
  const action = { label: "Undo", onClick: () => void undoRewind(root, result) };
  if (result.error) {
    toast.error(`Only part of it went back: ${result.error}`, { action, duration: UNDO_MS });
  } else if (result.paths.length === 0) {
    toast(message);
  } else {
    toast.success(message, { action, duration: UNDO_MS });
  }
}

async function undoRewind(root: string, result: Rewound) {
  if (useTurns.getState().busy) return;
  useTurns.setState({ busy: true });
  try {
    const undone = await checkpointUndo(root, result.safety, result.paths);
    const count = undone.restored + undone.removed;
    if (undone.error) toast.error(`Only part of it was undone: ${undone.error}`);
    else if (count === 0) toast("Nothing to undo: those files are as they were");
    else toast.success(`Put back ${plural(count, "file")} as they were`);
  } catch (error) {
    toast.error(errorMessage(error));
  } finally {
    useTurns.setState({ busy: false });
    settle(root);
  }
}

function findTurn(id: string): Turn | undefined {
  return useTurns.getState().turns.find((turn) => turn.id === id);
}

/**
 * Put every file a turn changed back to how it was when the turn began, after
 * asking. Refused while the agent works, when another agent's turn ran
 * alongside it (rewinding would undo that agent's edits too), and when its
 * end has no checkpoint (it would undo everything since, too).
 */
export async function rewindTurn(id: string) {
  const root = useWorkspace.getState().root;
  const turn = findTurn(id);
  if (!root || !turn || useTurns.getState().busy) return;
  const block = rewindBlock(turn, useTurns.getState().turns, Date.now());
  if (block) {
    toast.error(block);
    return;
  }
  if (!(await turnIsHere(turn, root))) return;
  let files: CommitFile[];
  let since = 0;
  try {
    files = (await turnFiles(turn, root)).files;
    if (turn.end) since = changedSince(files, (await checkpointFiles(root, turn.end, null)).files);
  } catch (error) {
    toast.error(errorMessage(error));
    return;
  }
  if (files.length === 0) {
    toast("This turn changed no files here.");
    return;
  }
  const parts = [
    `${plural(files.length, "file")} this turn changed go back to how they were when it started. Files it created go to the Recycle Bin.`,
  ];
  if (since > 0) {
    parts.push(
      since === files.length
        ? "All of them changed again after the turn ended; those later changes go too."
        : `${since} of them changed again after the turn ended; those later changes go too.`,
    );
  }
  if (headMoved(turn)) parts.push("The commits it made stay; only the files change back.");
  parts.push("You can undo this from the notice that follows.");
  const ok = await ask(parts.join(" "), {
    title: "Rewind this turn?",
    confirm: "Rewind",
    destructive: true,
  });
  if (!ok || !turn.start) return;
  // Asking took time: the agent may have started again meanwhile.
  const again = rewindBlock(findTurn(id) ?? turn, useTurns.getState().turns, Date.now());
  if (again) {
    toast.error(again);
    return;
  }
  useTurns.setState({ busy: true });
  try {
    const result = await checkpointRewind(root, turn.start, turn.end, null);
    offerUndo(
      root,
      result,
      result.paths.length === 0
        ? "Nothing to rewind: those files are already as they were"
        : `Rewound ${plural(result.paths.length, "file")}`,
    );
  } catch (error) {
    toast.error(errorMessage(error));
  } finally {
    useTurns.setState({ busy: false });
    settle(root);
  }
}

/**
 * Whether any of `paths` differs now from how a checkpoint had it. One file
 * at a time, through a copy of the index: no whole snapshot, so it never
 * holds up another turn's checkpoint.
 */
async function changedSinceCheckpoint(root: string, rev: string, paths: string[]): Promise<boolean> {
  const diffs = await Promise.all(paths.map((path) => checkpointDiff(root, rev, null, path)));
  return diffs.some((diff) => diff.binary || diff.hunks.length > 0);
}

/**
 * Put one file a turn changed back to how it was when the turn began, after
 * asking — and saying so when the file has changed since the turn ended,
 * since those later changes go too.
 */
export async function restoreTurnFile(
  id: string,
  file: Pick<CommitFile, "path" | "origPath" | "status">,
) {
  const root = useWorkspace.getState().root;
  const turn = findTurn(id);
  if (!root || !turn || !turn.start || useTurns.getState().busy) return;
  const block = restoreBlock(turn, useTurns.getState().turns);
  if (block) {
    toast.error(block);
    return;
  }
  if (!(await turnIsHere(turn, root))) return;
  const paths = restorePaths(file);
  let since: boolean | null = null;
  if (turn.end) {
    try {
      since = await changedSinceCheckpoint(root, turn.end, paths);
    } catch (error) {
      toast.error(errorMessage(error));
      return;
    }
  }
  const message = restoreMessage(fileName(file.path), file.status === "added", since);
  const ok = await ask(message, {
    title: `Restore ${fileName(file.path)}?`,
    confirm: "Restore",
    destructive: true,
  });
  if (!ok || !turn.start || useTurns.getState().busy) return;
  // Asking took time: the agent may have started again meanwhile.
  const again = restoreBlock(findTurn(id) ?? turn, useTurns.getState().turns);
  if (again) {
    toast.error(again);
    return;
  }
  useTurns.setState({ busy: true });
  try {
    const result = await checkpointRewind(root, turn.start, turn.end, paths);
    offerUndo(
      root,
      result,
      result.paths.length === 0
        ? `${fileName(file.path)} is already as it was`
        : `Restored ${fileName(file.path)} to the start of the turn`,
    );
  } catch (error) {
    toast.error(errorMessage(error));
  } finally {
    useTurns.setState({ busy: false });
    settle(root);
  }
}
