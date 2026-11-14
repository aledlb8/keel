/**
 * Power-up reopen chrome.
 *
 * Pending terminals show their own loading status so the saved layout stays
 * visible. Only a failed layout load needs a canvas-wide panel, and that panel
 * is honest about it: it says what happened to keel.json (moved aside, missing,
 * or still there and unreadable), offers the most recent backup first, and only
 * offers Retry when there is still a file to retry — a retry with nothing to
 * load could only come back empty. See `recoveryPlan`.
 */

import { useEffect, useState } from "react";

import { BackupRow, BackupsDialog } from "@/components/BackupsDialog";
import { Button } from "@/components/ui/button";
import {
  projectCount,
  recoveryPlan,
  savedWhen,
  type BackupInfo,
  type StateRecovery,
} from "@/lib/backups";
import { readRecovery, restoreAndReport, startEmpty } from "@/lib/recovery";
import { useKeel } from "@/state/store";

export function RestoreChrome() {
  const ready = useKeel((state) => state.ready);
  const restoreStatus = useKeel((state) => state.restoreStatus);
  const persistError = useKeel((state) => state.persistError);
  const showFailed = ready && restoreStatus === "failed";

  return (
    <>
      {persistError && !showFailed ? (
        <div role="alert" className="absolute inset-x-3 top-3 z-40 flex items-center gap-3 rounded-window border border-line-strong bg-[color:var(--keel-chrome-strong)] p-3 text-row shadow-[var(--keel-lift-strong)]">
          <p className="flex-1" title={persistError}>
            Workspace changes couldn&apos;t be saved. Recent chats may not reopen until saving succeeds.
          </p>
          <Button size="sm" variant="outline" onClick={() => {
            void useKeel.getState().flushPersist().catch(() => {});
          }}>Retry save</Button>
        </div>
      ) : null}
      {showFailed ? <RecoveryPanel /> : null}
      <BackupsDialog />
    </>
  );
}

function RecoveryPanel() {
  // `undefined` while asking; `null` when even asking failed.
  const [info, setInfo] = useState<StateRecovery | null | undefined>(undefined);
  const [others, setOthers] = useState(false);
  const [busy, setBusy] = useState(false);
  const now = Date.now();

  useEffect(() => {
    let alive = true;
    readRecovery().then(
      (next) => alive && setInfo(next),
      () => alive && setInfo(null),
    );
    return () => {
      alive = false;
    };
  }, []);

  const plan = recoveryPlan(info ?? null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };
  // Nothing is open here and the broken file is already kept, so no question.
  const restore = (backup: BackupInfo) => void run(() => restoreAndReport(backup));

  return (
    <div className="absolute inset-0 z-40 grid place-items-center bg-scrim backdrop-blur-[var(--keel-blur-strong)]">
      <div className="w-[360px] rounded-window border border-line-strong bg-[color:var(--keel-chrome-strong)] px-5 py-5 shadow-[var(--keel-lift-strong)] backdrop-blur-[var(--keel-blur-strong)]">
        <p className="text-center text-title text-foreground">
          Couldn&apos;t open your saved layout
        </p>
        {info === undefined ? (
          <p className="mt-2 text-center text-row text-faint">Looking for backups…</p>
        ) : (
          <>
            <p className="mt-2 select-text text-center text-row leading-relaxed text-dim">
              {plan.problem} {plan.detail} Saving is paused until you choose
              what to start from.
            </p>

            {plan.latest ? (
              <div className="mt-4 flex flex-col items-center gap-1">
                <Button disabled={busy} onClick={() => plan.latest && restore(plan.latest)}>
                  Restore the most recent backup
                </Button>
                <p className="text-small text-faint">
                  Saved {savedWhen(plan.latest.savedAt, now)}
                  {" · "}
                  {projectCount(plan.latest.projects).toLowerCase()}
                </p>
              </div>
            ) : (
              <p className="mt-4 text-center text-row text-faint">
                There are no backups to restore yet.
              </p>
            )}

            {plan.older.length > 0 ? (
              <div className="mt-3">
                <button
                  type="button"
                  aria-expanded={others}
                  onClick={() => setOthers((open) => !open)}
                  className="mx-auto block rounded-control px-2 py-1 text-small text-dim outline-none transition-colors hover:text-foreground focus-visible:bg-veil-2"
                >
                  {others ? "Hide the other backups" : `Choose another backup (${plan.older.length})`}
                </button>
                {others ? (
                  <ul className="mt-1 flex max-h-[220px] flex-col overflow-y-auto rounded-control bg-veil py-1">
                    {plan.older.map((backup) => (
                      <BackupRow
                        key={backup.name}
                        backup={backup}
                        now={now}
                        disabled={busy}
                        onRestore={restore}
                      />
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}

            <div className="mt-4 flex justify-center gap-2">
              {plan.canRetry ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run(() => useKeel.getState().retryRestore())}
                >
                  Retry
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={plan.latest ? "ghost" : "default"}
                disabled={busy}
                onClick={() => void run(startEmpty)}
              >
                Start empty
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
