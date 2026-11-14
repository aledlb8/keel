/**
 * Getting a layout back: restoring a backup, starting empty, and the dialog
 * that lists the backups.
 *
 * Both ways out keep what they replace. Rust copies a readable keel.json into
 * the backups (or moves an unreadable one aside) before anything is written
 * over it, and refuses the swap if it cannot.
 */

import { toast } from "sonner";
import { create } from "zustand";

import {
  replacedNote,
  savedWhen,
  startEmptyNote,
  type BackupInfo,
  type Replaced,
  type StateRecovery,
} from "./backups.ts";
import { invoke } from "./invoke.ts";
import { killPty } from "./pty.ts";
import { useKeel } from "../state/store.ts";

export function readRecovery(): Promise<StateRecovery> {
  return invoke("state_backups");
}

/** Whether "Restore a backup…" is open. */
export const useBackupsDialog = create<{ open: boolean }>(() => ({ open: false }));

export function showBackups(): void {
  useBackupsDialog.setState({ open: true });
}

export function hideBackups(): void {
  useBackupsDialog.setState({ open: false });
}

function terminalPanes(): string[] {
  return useKeel.getState().projects.flatMap((project) =>
    project.decks.flatMap((deck) =>
      Object.values(deck.panes)
        .filter((pane) => !pane.editor)
        .map((pane) => pane.id),
    ),
  );
}

/**
 * Put a backup in place of keel.json and reopen from it.
 *
 * From the recovery panel nothing is open. From the Help menu everything is:
 * the layout on screen is saved first, so the copy Rust keeps of it is
 * current; nothing is saved between the swap and the reload, or the old
 * layout would land on top of the restored one; and every terminal restarts
 * from the restored layout, its agent resuming the way it does at launch.
 */
export async function restoreBackup(name: string): Promise<Replaced> {
  const keel = useKeel.getState();
  if (keel.ready && keel.restoreStatus !== "failed") {
    // A failed save still leaves the previous one on disk to be kept.
    await keel.flushPersist().catch(() => {});
  }
  useKeel.setState({ ready: false });
  let replaced: Replaced;
  try {
    replaced = await invoke<Replaced>("state_restore", { name });
  } catch (error) {
    useKeel.setState({ ready: true });
    throw error;
  }
  const panes = terminalPanes();
  await Promise.allSettled(panes.map((paneId) => killPty(paneId)));
  // A new generation is a new process: the supervisor starts one for each
  // pane the restored layout still has, instead of trusting the old one.
  useKeel.setState((state) => {
    const generations = { ...state.generations };
    for (const paneId of panes) generations[paneId] = (generations[paneId] ?? 0) + 1;
    return { generations };
  });
  await useKeel.getState().init();
  return replaced;
}

/** Restore, then say what happened. */
export async function restoreAndReport(backup: BackupInfo): Promise<boolean> {
  try {
    const replaced = await restoreBackup(backup.name);
    toast.success(`Restored the layout saved ${savedWhen(backup.savedAt, Date.now())}`, {
      description: replacedNote(replaced),
    });
    return true;
  } catch (error) {
    toast.error("Couldn't restore that backup", { description: String(error) });
    return false;
  }
}

/**
 * Begin again with no projects. What was there is kept first, and the toast
 * says where, along with how many earlier layouts are still to be had.
 */
export async function startEmpty(): Promise<void> {
  let replaced: Replaced;
  try {
    replaced = await invoke<Replaced>("state_set_aside");
  } catch (error) {
    toast.error("Couldn't keep the current file, so nothing was reset", {
      description: String(error),
    });
    return;
  }
  useKeel.getState().resetLayout();
  await useKeel.getState().flushPersist().catch(() => {});
  const info = await readRecovery().catch(() => null);
  const note = startEmptyNote(replaced, info?.backups.length ?? 0);
  toast.success("Started with an empty layout", note ? { description: note } : undefined);
}
