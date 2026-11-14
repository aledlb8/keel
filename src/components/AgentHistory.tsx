/**
 * The agent board's second list: what agents did lately, newest first —
 * finished, stopped on an error, asked for input, exited — split where you
 * last went away from Keel. Each row goes to its pane. Like the rest of the
 * board it holds no state of its own: the log is the main window's, mirrored
 * (see `lib/agentLog.ts`, `startAgentLog`).
 */

import { useMemo } from "react";

import { AgentMark } from "@/components/AgentMark";
import { StatusDot } from "@/components/StatusDot";
import {
  entryPlace,
  logGroups,
  logKindWords,
  panePlaces,
  unseenCount,
  type EntryPlace,
  type LogKind,
} from "@/lib/agentLog";
import { sinceLabel } from "@/lib/island";
import { askMain } from "@/lib/mirror";
import { agentAccent } from "@/lib/tokens";
import { formatElapsed } from "@/lib/turnClock";
import type { PaneStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { BoardView } from "@/state/agentLogSlice";
import { useKeel } from "@/state/store";

/** The dot each kind of entry wears: the status it left the agent in. */
const KIND_STATUS: Record<LogKind, PaneStatus> = {
  asked: "waiting",
  failed: "failed",
  finished: "done",
  exited: "idle",
};

/** Why a row can't be gone to: its tooltip, and the word after where it is. */
const AWAY: Record<Exclude<EntryPlace, "open">, { title: string; word: string }> = {
  closed: { title: "This terminal has been closed", word: "closed" },
  parked: { title: "This terminal's project is parked", word: "parked" },
};

export function AgentHistory({ now }: { now: number }) {
  const log = useKeel((state) => state.agentLog);
  const mark = useKeel((state) => state.agentLogMark);
  const agents = useKeel((state) => state.agents);
  const projects = useKeel((state) => state.projects);
  const groups = useMemo(() => logGroups(log, mark), [log, mark]);
  const places = useMemo(() => panePlaces(projects), [projects]);

  if (groups.length === 0) {
    return (
      <main className="min-h-0 flex-1 overflow-y-auto p-2">
        <p className="px-3 py-6 text-center text-body text-faint">
          Nothing yet. When an agent finishes, stops on an error, asks for input or exits, it is listed here.
        </p>
      </main>
    );
  }

  return (
    <main className="min-h-0 flex-1 overflow-y-auto p-2">
      {groups.map((group) => (
        <section key={group.title} className="mb-3">
          <h2 className="px-2 pb-1 pt-1.5 text-small font-medium uppercase tracking-[0.06em] text-faint">
            {group.title} · {group.entries.length}
          </h2>
          <ul className="flex flex-col gap-0.5">
            {group.entries.map((entry) => {
              const agent = agents.find((item) => item.id === entry.agentId) ?? null;
              const where =
                entry.deckCount > 1 ? `${entry.projectName} / ${entry.deckName}` : entry.projectName;
              const ran = entry.turnMs === null ? "" : formatElapsed(entry.turnMs);
              const place = entryPlace(places, entry.paneId);
              const away = place === "open" ? null : AWAY[place];
              const gone = away !== null;
              const what = `${logKindWords(entry.kind)}${ran ? ` after ${ran}` : ""}`;
              return (
                <li key={entry.id}>
                  <button
                    type="button"
                    disabled={gone}
                    title={away ? away.title : `Go to ${entry.title}`}
                    aria-label={`${entry.title}: ${what}, ${where}, ${sinceLabel(entry.at, now)}${entry.seen ? "" : ", new"}`}
                    // Through the main window's history, so Back returns here.
                    onClick={() => askMain("jumpTo", [entry.paneId])}
                    className="flex w-full items-center gap-2.5 rounded-control px-2 py-1.5 text-left enabled:hover:bg-veil-2"
                  >
                    <StatusDot status={KIND_STATUS[entry.kind]} />
                    <AgentMark
                      agentId={entry.agentId}
                      name={agent?.name}
                      accent={agentAccent(agent?.accent)}
                      size={16}
                      muted={gone}
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      {/* Not yet seen reads brighter; colour stays for status. */}
                      <span
                        className={cn(
                          "truncate text-row",
                          entry.seen || gone ? "text-dim" : "text-foreground",
                        )}
                      >
                        {entry.title}
                      </span>
                      <span className="truncate text-small text-faint">
                        {what} · {where}
                        {away ? ` · ${away.word}` : ""}
                      </span>
                      {entry.said ? (
                        <span className="truncate text-small text-faint">{entry.said}</span>
                      ) : null}
                    </span>
                    <span className="shrink-0 text-small text-faint">{sinceLabel(entry.at, now)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </main>
  );
}

/** The board's two lists, as tabs in its bar. History counts what you have not seen. */
export function BoardTabs({ view }: { view: BoardView }) {
  const unseen = useKeel((state) => unseenCount(state.agentLog));
  const setView = useKeel((state) => state.setBoardView);
  const tab = (value: BoardView, label: string, count = 0) => (
    <button
      type="button"
      role="tab"
      aria-selected={view === value}
      data-active={view === value}
      onClick={() => setView(value)}
      className="flex h-[var(--keel-h-chip)] items-center gap-1.5 rounded-control px-2 text-body font-medium text-faint transition-colors hover:bg-veil hover:text-dim data-[active=true]:bg-veil-2 data-[active=true]:text-foreground data-[active=true]:shadow-[inset_0_1px_0_0_var(--keel-sheen)]"
    >
      {label}
      {count > 0 ? (
        <span className="k-count" aria-label={`${count} not seen`}>
          {count}
        </span>
      ) : null}
    </button>
  );
  return (
    <div role="tablist" aria-label="Agent board" className="flex items-center gap-0.5">
      {tab("agents", "Agents")}
      {tab("history", "History", unseen)}
    </div>
  );
}
