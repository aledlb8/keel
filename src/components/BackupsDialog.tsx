/**
 * "Restore a backup…" from the Help menu, and the rows the recovery panel
 * shares with it.
 *
 * Each row is one earlier layout: when it was saved and how many projects it
 * holds — enough to recognise the right one without opening anything.
 * Restoring from here replaces a working layout, so it asks first and says
 * that the current one is kept.
 */

import { useEffect, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { ask } from "@/lib/ask";
import {
  backupNote,
  formatSavedAt,
  projectCount,
  savedWhen,
  type BackupInfo,
  type StateRecovery,
} from "@/lib/backups";
import {
  hideBackups,
  readRecovery,
  restoreAndReport,
  useBackupsDialog,
} from "@/lib/recovery";
import { cn } from "@/lib/utils";

/** One earlier layout. The whole row is the button. */
export function BackupRow({
  backup,
  now,
  disabled,
  onRestore,
}: {
  backup: BackupInfo;
  now: number;
  disabled?: boolean;
  onRestore: (backup: BackupInfo) => void;
}) {
  const note = backupNote(backup.kind);
  return (
    <li>
      <button
        type="button"
        disabled={disabled}
        onClick={() => onRestore(backup)}
        className="flex h-9 w-full items-center gap-3 rounded-control px-3 text-left outline-none transition-colors hover:bg-veil-2 focus-visible:bg-veil-2 disabled:pointer-events-none disabled:opacity-50"
      >
        <span className="min-w-0 flex-1 truncate text-row text-foreground">
          {formatSavedAt(backup.savedAt, now)}
          {note ? <span className="ml-1.5 text-faint">{note}</span> : null}
        </span>
        <span className="shrink-0 text-small tabular-nums text-dim">
          {projectCount(backup.projects)}
        </span>
      </button>
    </li>
  );
}

export function BackupsDialog() {
  const open = useBackupsDialog((state) => state.open);
  const [info, setInfo] = useState<StateRecovery | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const now = Date.now();

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setInfo(null);
    setFailed(false);
    readRecovery().then(
      (next) => alive && setInfo(next),
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [open]);

  const restore = async (backup: BackupInfo) => {
    const yes = await ask(
      `The layout saved ${savedWhen(backup.savedAt, Date.now())} (${projectCount(backup.projects).toLowerCase()}) replaces the one open now, which is kept as a backup first. Every terminal restarts, and agents pick up their conversations as they do at launch.`,
      { title: "Restore this backup?", confirm: "Restore", destructive: true },
    );
    if (!yes) return;
    setBusy(true);
    const done = await restoreAndReport(backup);
    setBusy(false);
    if (done) hideBackups();
  };

  const backups = info?.backups ?? [];

  return (
    <Dialog open={open} onOpenChange={(next) => !next && hideBackups()}>
      <DialogContent showCloseButton={false} className="gap-0 p-0 sm:max-w-[420px]">
        <div className="flex flex-col gap-2 px-5 pb-3 pt-5">
          <DialogTitle>Restore a backup</DialogTitle>
          <DialogDescription className="text-body leading-relaxed">
            Keel keeps the layout each of its last three launches opened, one
            copy a day for a week, and any layout a restore replaced.
          </DialogDescription>
        </div>
        <div className="max-h-[min(360px,60vh)] overflow-y-auto px-2 pb-2">
          {failed ? (
            <p className="px-3 py-2 text-row text-dim">Couldn&apos;t list the backups.</p>
          ) : !info ? (
            <p className="px-3 py-2 text-row text-faint">Looking for backups…</p>
          ) : backups.length === 0 ? (
            <p className="px-3 py-2 text-row text-dim">
              No backups yet. Keel makes the first one the next time it opens or saves.
            </p>
          ) : (
            <ul className={cn("flex flex-col", busy && "opacity-60")}>
              {backups.map((backup) => (
                <BackupRow
                  key={backup.name}
                  backup={backup}
                  now={now}
                  disabled={busy}
                  onRestore={(picked) => void restore(picked)}
                />
              ))}
            </ul>
          )}
        </div>
        <div className="flex items-center gap-1.5 border-t border-line px-4 py-3">
          {info && backups.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void revealItemInDir(info.folder).catch(() => {})}
            >
              Open the backups folder
            </Button>
          ) : null}
          <span className="flex-1" />
          <Button size="sm" variant="outline" onClick={hideBackups}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
