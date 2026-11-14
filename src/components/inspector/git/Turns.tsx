/**
 * What each agent turn did to this repository, newest first.
 *
 * Keel takes a checkpoint of the work tree when an agent's turn begins and
 * another when it ends (see `state/turns.ts`); the difference is the turn's
 * change set. One row per turn: whose it was, when, for how long, and how many
 * files and lines it moved. Click one to open it in place: its files (each
 * opens as a read-only diff, start of turn to end — or to now while it runs),
 * and a way to take the whole turn back. Each file's menu restores just that
 * file.
 *
 * A checkpoint is of the folder, not of the agent. When another agent worked
 * here at the same time its edits are in the list too, and the card says so
 * rather than pretending to tell them apart.
 */

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Bot, FileDiff, FileText, Undo2 } from "lucide-react";

import { AgentMark } from "@/components/AgentMark";
import { Fold } from "@/components/Fold";
import { FileIcon } from "@/components/inspector/FileIcon";
import { GitLetter } from "@/components/inspector/GitLetter";
import { LoadingRows } from "@/components/inspector/LoadingRows";
import { ContextMenuEntries, type MenuEntry } from "@/components/menu/MenuEntries";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { StatusDot } from "@/components/StatusDot";
import { Button } from "@/components/ui/button";
import type { TurnFiles } from "@/lib/checkpoints";
import { fileName, parentRel, relativeTime } from "@/lib/git";
import { agentAccent } from "@/lib/tokens";
import {
  headMoved,
  NO_END,
  repoTurns,
  restoreBlock,
  rewindBlock,
  SHARED_TURN,
  sharers,
  totals,
  turnLength,
  type Turn,
} from "@/lib/turns";
import { formatElapsed } from "@/lib/turnClock";
import { useForegroundNow } from "@/lib/useForegroundNow";
import { startForegroundClock } from "@/lib/windowFocus";
import { cn } from "@/lib/utils";
import type { CommitFile } from "@/lib/workspace";
import { openPreferencesInMain } from "@/state/settings";
import { useKeel } from "@/state/store";
import { repoOf, restoreTurnFile, rewindTurn, turnFiles, useTurns } from "@/state/turns";
import { useWorkspace } from "@/state/workspace";

import { Empty, plural, Stat } from "./shared";

const workspace = useWorkspace.getState;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The work tree the open project is in; undefined while it is being asked. */
function useRootRepo(root: string | null): string | null | undefined {
  const [repo, setRepo] = useState<{ root: string | null; repo: string | null } | null>(null);
  useEffect(() => {
    if (!root) return;
    let live = true;
    void repoOf(root).then((found) => {
      if (live) setRepo({ root, repo: found });
    });
    return () => {
      live = false;
    };
  }, [root]);
  if (!root) return null;
  return repo?.root === root ? repo.repo : undefined;
}

export function TurnsView() {
  const root = useWorkspace((state) => state.root);
  const turns = useTurns((state) => state.turns);
  const focus = useTurns((state) => state.focus);
  const checkpointing = useKeel((state) => state.settings.performance.turnCheckpoints);
  const repo = useRootRepo(root);
  const list = useMemo(() => repoTurns(turns, repo ?? null), [turns, repo]);
  const now = useForegroundNow(list.some((turn) => turn.endedAt === null));
  const [open, setOpen] = useState<string | null>(null);

  // "Changes this turn" from a pane's menu lands here with its turn open.
  useEffect(() => {
    if (!focus) return;
    setOpen(focus);
    useTurns.getState().setFocus(null);
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-turn="${CSS.escape(focus)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
  }, [focus]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-3 [mask-image:linear-gradient(to_bottom,transparent,black_8px)]">
      <div className="pt-1" />
      {repo === undefined ? (
        <LoadingRows label="Loading turns" rows={4} />
      ) : list.length === 0 && !checkpointing ? (
        <Empty
          icon={Bot}
          title="Turn checkpoints are off"
          detail="Keel isn't recording what each agent turn changes, so there is nothing here to review or take back."
        >
          <Button size="sm" variant="ghost" className="mt-3 text-dim" onClick={openPreferencesInMain}>
            Turn them on in Preferences
          </Button>
        </Empty>
      ) : list.length === 0 ? (
        <Empty
          icon={Bot}
          title="No agent turns yet"
          detail="Each time an agent works in this repository, what that turn changed shows here, ready to review or take back."
        />
      ) : (
        list.map((turn) => (
          <TurnItem
            key={turn.id}
            turn={turn}
            turns={turns}
            now={now}
            open={open === turn.id}
            onToggle={() => setOpen((current) => (current === turn.id ? null : turn.id))}
          />
        ))
      )}
    </div>
  );
}

// ---- One turn -------------------------------------------------------------------

/**
 * How often an open running turn reads its files again. Each read is a
 * snapshot of the whole work tree, through the same one-at-a-time gate as
 * every turn's start and end checkpoints. Following every status change —
 * every couple of seconds while an agent works — kept other agents' turns
 * from getting checkpoints in a big repository.
 */
const LIVE_FILES_MS = 15_000;

/** Whether an element is in view in its scroller; true where that can't be told. */
function useInView(ref: RefObject<HTMLElement | null>, active: boolean): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const element = ref.current;
    if (!active || !element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) =>
      setInView(entries.some((entry) => entry.isIntersecting)),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, active]);
  return inView;
}

/**
 * Read a turn's files: a finished one's once; a running one's — or one whose
 * end has no checkpoint — when it is opened, then every `LIVE_FILES_MS`
 * while it stays open, on screen and in front.
 */
function useTurnFiles(turn: Turn, open: boolean, inView: boolean): { files: TurnFiles | null; error: string | null } {
  const root = useWorkspace((state) => state.root);
  const running = turn.endedAt === null || turn.end === null;
  const [state, setState] = useState<{ files: TurnFiles | null; error: string | null }>({
    files: null,
    error: null,
  });
  const watching = running && open && inView;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!watching) return;
    return startForegroundClock(() => setTick((count) => count + 1), LIVE_FILES_MS);
  }, [watching]);
  useEffect(() => {
    if (!root || !turn.start || turn.pendingEnd || (running && !watching)) return;
    let live = true;
    turnFiles(turn, root)
      .then((files) => live && setState({ files, error: null }))
      .catch((error: unknown) => live && setState((previous) => ({ ...previous, error: errorMessage(error) })));
    return () => {
      live = false;
    };
    // `turn` is replaced on every change to it; these are the parts that matter.
  }, [root, turn.id, turn.start, turn.end, turn.endedAt, turn.pendingEnd, running, watching, tick]);
  return state;
}

function TurnItem({
  turn,
  turns,
  now,
  open,
  onToggle,
}: {
  turn: Turn;
  turns: Turn[];
  now: number;
  open: boolean;
  onToggle: () => void;
}) {
  const agent = useKeel((state) => state.agents.find((item) => item.id === turn.agentId));
  // The pane's name now, if it is still open: titles follow what the agent is doing.
  const title = useKeel((state) => {
    for (const project of state.projects) {
      for (const deck of project.decks) {
        const pane = deck.panes[turn.paneId];
        if (pane) return pane.title;
      }
    }
    return null;
  }) ?? turn.title;
  const status = useKeel((state) => state.status[turn.paneId]);
  const card = useRef<HTMLDivElement | null>(null);
  const inView = useInView(card, open);
  const { files, error } = useTurnFiles(turn, open, inView);
  const running = turn.endedAt === null;
  const elapsed = formatElapsed(now - turn.startedAt);
  // Measured to now — still running, or ended without a checkpoint — its
  // files are only read while it is open.
  const live = running || !turn.end;
  const sum = files ? totals(files.files) : null;

  const summary = turn.pendingStart
    ? "Taking a checkpoint…"
    : !turn.start
      ? "No checkpoint"
      : !files
        ? live || error
          ? null
          : "…"
        : files.files.length === 0
          ? running
            ? "No file changes yet"
            : "No file changes"
          : running
            ? `${plural(files.files.length, "file")} so far`
            : plural(files.files.length, "file");

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        data-open={open}
        data-turn={turn.id}
        className="k-commit items-center gap-2.5 pl-2.5"
        title={`${title}\n${new Date(turn.startedAt).toLocaleString()}`}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onToggle();
          }
        }}
      >
        <AgentMark
          agentId={turn.agentId}
          name={agent?.name ?? "?"}
          accent={agentAccent(agent?.accent)}
          size={18}
        />
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-[3px]">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="k-commit-subject min-w-0 text-body">{title}</span>
            {running ? (
              <StatusDot status={status === "waiting" ? "waiting" : "working"} />
            ) : turn.failed ? (
              <StatusDot status="failed" />
            ) : null}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-small text-faint">
            <span className="shrink-0">{relativeTime(turn.startedAt / 1000)}</span>
            <span className="shrink-0">
              · {running ? (elapsed ? `working ${elapsed}` : "working") : turnLength(turn, now)}
            </span>
            {summary ? <span className="min-w-0 truncate">· {summary}</span> : null}
            <span className="flex-1" />
            {sum && files && files.files.length > 0 ? (
              <Stat stat={{ ...sum, binary: false }} className="shrink-0" />
            ) : null}
          </span>
        </span>
      </div>
      <Fold open={open}>
        <div ref={card} className="mx-[var(--keel-inset)] pr-1">
          <TurnCard turn={turn} turns={turns} now={now} files={files} error={error} agentName={agent?.name ?? null} />
        </div>
      </Fold>
    </>
  );
}

function TurnCard({
  turn,
  turns,
  now,
  files,
  error,
  agentName,
}: {
  turn: Turn;
  turns: Turn[];
  now: number;
  files: TurnFiles | null;
  error: string | null;
  agentName: string | null;
}) {
  const agents = useKeel((state) => state.agents);
  const busy = useTurns((state) => state.busy);
  const running = turn.endedAt === null;
  const others = sharers(turns, turn, now);
  const blocked = rewindBlock(turn, turns, now);
  // A disabled button shows no tooltip, so the reason sits beside it; the
  // shared-turn and no-end ones are half said by the notes above already.
  const why =
    blocked === SHARED_TURN || blocked === NO_END
      ? "Restore files one at a time from their menus."
      : running
        ? "Rewind it once it finishes."
        : blocked;
  const notes: string[] = [];
  if (!turn.start && !turn.pendingStart) {
    notes.push(`No checkpoint for this turn: ${turn.missing ?? "none was taken"}.`);
  }
  if (running && turn.start) notes.push(`${agentName ?? "The agent"} is still working: this is what it has changed so far.`);
  if (!running && turn.start && !turn.end && !turn.pendingEnd) {
    notes.push(
      `Its end has no checkpoint (${turn.endMissing ?? "none was taken"}), so this runs to the files as they are now and holds any changes made since. It can't be rewound as a whole.`,
    );
  }
  const other = others.count === 1 ? others.listed[0] : undefined;
  if (other) {
    const name = agents.find((item) => item.id === other.agentId)?.name ?? "Another agent";
    notes.push(`${name} (${other.title}) was also working in this repository during this turn, so its edits are in this list too.`);
  } else if (others.count === 1) {
    notes.push("Another agent was also working in this repository during this turn, so its edits are in this list too.");
  } else if (others.count > 1) {
    notes.push(`${others.count} other agents were also working in this repository during this turn, so their edits are in this list too.`);
  }
  if (headMoved(turn)) notes.push("It made commits along the way. Rewinding changes the files back and keeps the commits.");

  return (
    <div className="k-commit-card">
      {notes.length > 0 ? (
        <div className="flex flex-col gap-1 px-3 pb-1 pt-2.5">
          {notes.map((note) => (
            <p key={note} className="text-small leading-relaxed text-faint">
              {note}
            </p>
          ))}
        </div>
      ) : null}
      {turn.start ? (
        <div className={cn("pb-1 pt-1", notes.length > 0 && "border-t border-line")}>
          {error && !files ? (
            <p className="px-3 py-1.5 text-small text-faint">{error}</p>
          ) : !files ? (
            <LoadingRows label="Loading the turn's files" rows={3} />
          ) : files.files.length === 0 ? (
            <p className="px-3 py-1.5 text-small text-faint">
              {running ? "No file changes yet." : "No file changes."}
            </p>
          ) : (
            <>
              <FilesHeader files={files.files} />
              {files.files.map((file) => (
                <TurnFileRow key={file.path} turn={turn} turns={turns} file={file} />
              ))}
              {files.truncated ? (
                <p className="px-3 py-1 text-small text-faint">More files changed than are listed.</p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {turn.start && files && files.files.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-3 py-2">
          <button
            type="button"
            className="k-tag gap-1 disabled:opacity-40"
            disabled={busy || blocked !== null}
            title="Put every file this turn changed back to how it was when it started"
            onClick={() => void rewindTurn(turn.id)}
          >
            <Undo2 className="size-3" />
            Rewind this turn…
          </button>
          {why ? (
            <span className="min-w-0 flex-1 text-small leading-snug text-faint">{why}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function FilesHeader({ files }: { files: CommitFile[] }) {
  const sum = totals(files);
  return (
    <p className="flex items-center gap-2 px-3 pb-0.5 pt-1 text-small text-faint">
      <span className="flex-1">{plural(files.length, "file")} changed</span>
      <Stat stat={{ ...sum, binary: false }} />
    </p>
  );
}

function openTurnFile(turn: Turn, file: CommitFile) {
  if (!turn.start) return;
  // A finished turn reads start to end; a running one, or one whose end has
  // no checkpoint, start to now.
  const rev = turn.endedAt !== null && turn.end ? turn.end : null;
  void workspace().openTurnDiff(turn.start, rev, file);
}

function TurnFileRow({ turn, turns, file }: { turn: Turn; turns: Turn[]; file: CommitFile }) {
  const deleted = file.status === "deleted";
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}
          className="k-row k-row-dense mx-1 w-[calc(100%-8px)] gap-2"
          onClick={() => openTurnFile(turn, file)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openTurnFile(turn, file);
            }
          }}
        >
          <FileIcon name={fileName(file.path)} />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span
              className={cn(
                "max-w-full shrink-0 truncate text-body text-dim",
                deleted && "line-through decoration-foreground/25",
              )}
            >
              {fileName(file.path)}
            </span>
            <span className="min-w-0 truncate text-small text-faint">{parentRel(file.path)}</span>
          </span>
          <Stat stat={file.stat} />
          <GitLetter status={file.status} />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuEntries entries={() => turnFileMenu(turn, turns, file)} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function turnFileMenu(turn: Turn, turns: Turn[], file: CommitFile): MenuEntry[] {
  const blocked = restoreBlock(turn, turns);
  return [
    {
      kind: "item",
      label: "Open changes",
      icon: FileDiff,
      onSelect: () => openTurnFile(turn, file),
    },
    {
      kind: "item",
      label: "Open file",
      icon: FileText,
      disabled: file.status === "deleted",
      onSelect: () => void workspace().openFile(file.path),
    },
    { kind: "separator" },
    blocked
      ? { kind: "label", label: blocked }
      : {
          // Asks in a dialog that says whether the file changed after the
          // turn, which takes a look at the disk first.
          kind: "item",
          label: "Restore to the start of the turn…",
          icon: Undo2,
          destructive: true,
          disabled: useTurns.getState().busy,
          onSelect: () => void restoreTurnFile(turn.id, file),
        },
  ];
}
