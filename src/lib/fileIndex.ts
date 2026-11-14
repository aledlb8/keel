/**
 * The project's files, listed once and kept for the switcher to rank.
 *
 * Opening the switcher shows whatever listing it already has at once and asks
 * Rust for a fresh one in the background, unless the one it has is only a few
 * seconds old. Agents add and remove files all the time, so a listing is never
 * trusted for long; but it is never waited on either.
 */

import { FileSearch, indexFiles } from "./fileRank.ts";
import { workspaceFiles } from "./workspace.ts";

export interface ProjectFiles {
  root: string;
  showHidden: boolean;
  search: FileSearch;
  /** The project has more files than were listed. */
  truncated: boolean;
  /** When it was listed, epoch ms. */
  at: number;
}

/** A listing this young is not asked for again. */
const FRESH_MS = 10_000;
/** Listings kept, for flipping between a few projects. */
const KEPT = 4;

const listings = new Map<string, ProjectFiles>();
const pending = new Map<string, Promise<ProjectFiles | null>>();

function keyOf(root: string, showHidden: boolean): string {
  return `${showHidden ? "all" : "visible"}\n${root}`;
}

/** The listing already in hand for this folder, however old. */
export function cachedFiles(root: string | null, showHidden: boolean): ProjectFiles | null {
  return root ? (listings.get(keyOf(root, showHidden)) ?? null) : null;
}

/**
 * A listing for this folder: the one in hand when it is fresh, otherwise a new
 * one. Null when the folder cannot be listed.
 */
export function loadFiles(root: string, showHidden: boolean): Promise<ProjectFiles | null> {
  const key = keyOf(root, showHidden);
  const held = listings.get(key);
  if (held && Date.now() - held.at < FRESH_MS) return Promise.resolve(held);
  const already = pending.get(key);
  if (already) return already;
  const loading = workspaceFiles(root, showHidden)
    .then((listing) => {
      const files: ProjectFiles = {
        root,
        showHidden,
        search: new FileSearch(indexFiles(listing.files)),
        truncated: listing.truncated,
        at: Date.now(),
      };
      listings.delete(key);
      listings.set(key, files);
      while (listings.size > KEPT) {
        const oldest = listings.keys().next().value;
        if (oldest === undefined) break;
        listings.delete(oldest);
      }
      return files;
    })
    .catch(() => held ?? null)
    .finally(() => pending.delete(key));
  pending.set(key, loading);
  return loading;
}
