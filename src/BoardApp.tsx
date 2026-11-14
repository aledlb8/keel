/**
 * The agent board: every agent in Keel, in one small window.
 *
 * For the monitor at the edge of a big setup, or a corner of a small one —
 * what is waiting on you, what is still working, what is idle and what has
 * exited, across every project, deck and window (see `boardGroups`). Where Keel
 * can read an agent's conversation, its row also says what it is doing, or
 * what it last said (`trailLine`). Clicking a row goes to that agent in
 * whichever window it is in; resting on one, or Ctrl+Space, peeks at its
 * screen and answers it there (`PeekItem`). A second tab lists what agents
 * did lately (`AgentHistory`). Like a screen it holds no state of its own; it
 * mirrors the main window's.
 */

import { useEffect, useMemo } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Pin, PinOff, X } from "lucide-react";

import { AgentHistory, BoardTabs } from "@/components/AgentHistory";
import { AgentMark } from "@/components/AgentMark";
import { AskHost } from "@/components/AskHost";
import { PeekHost, PeekItem } from "@/components/peek/PeekPopover";
import { StatusDot } from "@/components/StatusDot";
import { KeelMark, WindowButton } from "@/components/Titlebar";
import { isBrowserChromeKey } from "@/lib/appShortcuts";
import { boardGroups } from "@/lib/board";
import { sinceLabel } from "@/lib/island";
import { needsYou, needsYouPhrase } from "@/lib/paneStatus";
import { askMain } from "@/lib/mirror";
import { trailLine } from "@/lib/trail";
import { agentAccent } from "@/lib/tokens";
import { turnLabel } from "@/lib/turnClock";
import { useForegroundNow } from "@/lib/useForegroundNow";
import { cn } from "@/lib/utils";
import { startWindowFocusTracking } from "@/lib/windowFocus";
import { useKeel } from "@/state/store";

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export default function BoardApp() {
  const projects = useKeel((state) => state.projects);
  const status = useKeel((state) => state.status);
  const doneAt = useKeel((state) => state.doneAt);
  const exited = useKeel((state) => state.exited);
  const agents = useKeel((state) => state.agents);
  const screens = useKeel((state) => state.screens);
  const turnStart = useKeel((state) => state.turnStart);
  const quietSince = useKeel((state) => state.quietSince);
  const trail = useKeel((state) => state.trail);
  const onTop = useKeel((state) => state.board?.onTop ?? false);
  const view = useKeel((state) => state.boardView);
  // The board is read while other windows have the keyboard: it keeps time
  // whenever it can be seen, not only while focused.
  const now = useForegroundNow(true, true);

  useEffect(() => {
    const stopFade = startWindowFocusTracking();
    const blockNativeMenu = (event: MouseEvent) => event.preventDefault();
    const blockChrome = (event: KeyboardEvent) => {
      if (!isBrowserChromeKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("contextmenu", blockNativeMenu);
    window.addEventListener("keydown", blockChrome, true);
    void getCurrentWindow().setTitle("Agents — Keel").catch(() => {});
    return () => {
      stopFade();
      window.removeEventListener("contextmenu", blockNativeMenu);
      window.removeEventListener("keydown", blockChrome, true);
    };
  }, []);

  const groups = useMemo(
    () => boardGroups(projects, status, doneAt, exited, screens),
    [projects, status, doneAt, exited, screens],
  );

  const keel = useKeel.getState;
  const appWindow = getCurrentWindow();
  const goTo = (paneId: string) => askMain("jumpTo", [paneId]);

  return (
    <div className="flex h-full flex-col text-foreground">
      <header
        data-tauri-drag-region
        className="k-glass flex h-[38px] shrink-0 items-stretch border-b border-line"
      >
        <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2 pl-3.5">
          <span data-tauri-drag-region className="text-dim">
            <KeelMark />
          </span>
          <BoardTabs view={view} />
        </div>
        <WindowButton
          label={onTop ? "Stop keeping on top" : "Keep on top of other windows"}
          onClick={() => keel().setBoardOnTop(!onTop)}
        >
          {onTop ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
        </WindowButton>
        <WindowButton label="Minimize" onClick={() => void appWindow.minimize()}>
          <Minus className="size-3.5" />
        </WindowButton>
        <WindowButton label="Close" danger onClick={() => keel().closeBoard()}>
          <X className="size-4" />
        </WindowButton>
      </header>

      <PeekHost />
      {view === "history" ? <AgentHistory now={now} /> : null}
      <main hidden={view === "history"} className="min-h-0 flex-1 overflow-y-auto p-2">
        {groups.length === 0 ? (
          <p className="px-3 py-6 text-center text-body text-faint">
            No agents are open. Start one in any project and it shows up here.
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.title} className="mb-3">
              <h2 className="px-2 pb-1 pt-1.5 text-small font-medium uppercase tracking-[0.06em] text-faint">
                {group.title} · {group.rows.length}
              </h2>
              <ul className="flex flex-col gap-0.5">
                {group.rows.map((row) => {
                  const agent = agents.find((item) => item.id === row.agentId) ?? null;
                  const where =
                    row.deckCount > 1 ? `${row.projectName} / ${row.deckName}` : row.projectName;
                  const gone = group.title === "Exited";
                  // What it is doing, or what it last said (see `trailLine`).
                  const line = gone ? null : trailLine(row.status, trail[row.paneId]);
                  return (
                    <PeekItem key={row.paneId} paneId={row.paneId} glance onGo={goTo}>
                      <button
                        type="button"
                        title={`Go to ${row.title}`}
                        // Through the main window's history, so Back returns here.
                        onClick={() => askMain("jumpTo", [row.paneId])}
                        className="flex w-full items-center gap-2.5 rounded-control px-2 py-1.5 text-left hover:bg-veil-2"
                      >
                        <StatusDot status={row.status} />
                        <AgentMark
                          agentId={row.agentId}
                          name={agent?.name}
                          accent={agentAccent(agent?.accent)}
                          size={16}
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className={cn("truncate text-row", gone ? "text-dim" : "text-foreground")}>
                            {row.title}
                          </span>
                          {line ? (
                            <span className="truncate text-small text-dim" title={line}>
                              {line}
                            </span>
                          ) : null}
                          <span className="truncate text-small text-faint">
                            {/* Said in words too, so the dot is never the only cue. */}
                            {!gone && needsYou(row.status) ? `${sentence(needsYouPhrase(row.status))} · ` : ""}
                            {where}
                            {row.away ? " · own window" : ""}
                          </span>
                        </span>
                        {row.since !== null ? (
                          <span className="shrink-0 text-small text-faint">
                            {sinceLabel(row.since, now)}
                          </span>
                        ) : row.status === "working" ? (
                          <span className="shrink-0 text-small tabular-nums text-faint">
                            {turnLabel(row.status, {
                              turnStart: turnStart[row.paneId],
                              quietSince: quietSince[row.paneId],
                            }, now)}
                          </span>
                        ) : null}
                      </button>
                    </PeekItem>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </main>
      {/* Every window can ask (see `ask`), so nothing here is a silent "no". */}
      <AskHost />
    </div>
  );
}
