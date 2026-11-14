/**
 * Turn checkpoints, as Rust exposes them (`checkpoint.rs`).
 *
 * A checkpoint is a snapshot of a work tree as a git commit no ref points to.
 * Taking one never fails loudly: without git, a repository, or time, the
 * answer is a reason instead of a commit. Paths are relative to the project
 * folder passed as `root`.
 */

import { invoke } from "./invoke.ts";
import type { CommitFile, GitDiff } from "./workspace.ts";

export interface Checkpoint {
  /** The top of the work tree the folder is in; null outside one. */
  repo: string | null;
  commit: string | null;
  /** HEAD when it was taken. */
  head: string | null;
  /** Why there is no checkpoint, in a few words. */
  reason: string | null;
}

export interface TurnFiles {
  files: CommitFile[];
  /** More files changed than are listed. */
  truncated: boolean;
}

export interface Rewound {
  /** A checkpoint of the files just before, to undo from. */
  safety: string;
  /** Every file it set out to put back or take away. */
  paths: string[];
  restored: number;
  removed: number;
  /**
   * Some files could not be written — one another program holds open, say.
   * The rest were, and the safety checkpoint can still undo them.
   */
  error: string | null;
}

export interface Restored {
  restored: number;
  removed: number;
  error: string | null;
}

/**
 * A checkpoint at a turn's start, or its `end`. Starts in one repository
 * within a second of each other share one; an end only takes one begun after
 * it, so the turn's last edits are in it.
 */
export function checkpointTake(folder: string, end = false): Promise<Checkpoint> {
  return invoke("checkpoint_take", { folder, end });
}

/** The top of the work tree a project folder is in, or null. */
export function checkpointRepo(root: string): Promise<string | null> {
  return invoke("checkpoint_repo", { root });
}

/**
 * What changed from `base` to `rev`, or to the work tree now when `rev` is
 * null. `listing` is for the panel's "so far" list of a running turn: its
 * snapshot of now steps aside for any turn's checkpoint, and makes do with
 * one taken in the last few seconds.
 */
export function checkpointFiles(
  root: string,
  base: string,
  rev: string | null,
  listing = false,
): Promise<TurnFiles> {
  return invoke("checkpoint_files", { root, base, rev, listing });
}

export function checkpointDiff(
  root: string,
  base: string,
  rev: string | null,
  path: string,
  origPath: string | null = null,
  context = 3,
): Promise<GitDiff> {
  return invoke("checkpoint_diff", { root, base, rev, path, origPath, context });
}

/**
 * Put what changed from `base` to `rev` (or to now) back the way `base` had
 * it: every such file, or only `paths`.
 */
export function checkpointRewind(
  root: string,
  base: string,
  rev: string | null,
  paths: string[] | null = null,
): Promise<Rewound> {
  return invoke("checkpoint_rewind", { root, base, rev, paths });
}

/** Undo a rewind from the checkpoint it took first. */
export function checkpointUndo(root: string, safety: string, paths: string[]): Promise<Restored> {
  return invoke("checkpoint_undo", { root, safety, paths });
}
