/**
 * The island: the pill in the middle of the top bar.
 *
 * At rest it says where you are. It grows to say the one thing that needs you —
 * an agent finished, terminals are coming back, the tunnel is coming up, the
 * host stopped answering, what agents did while you were away — and it takes
 * you there when you click it. Resting on the waiting agents peeks at the
 * next one's screen and answers it there (`usePeekTrigger`). Click it
 * at rest and a switcher drops out of it: every waiting and working agent, every
 * terminal, deck, project and workspace, and the app's actions, a few keystrokes
 * away.
 *
 * Rules that keep it from turning into a notification centre:
 *
 *  - **One thing at a time.** System states outrank agents; the most urgent
 *    wins and the rest wait their turn.
 *  - **News, not state.** An agent finishing grows the island once and then it
 *    settles into a count. Nothing repeats, and hovering holds it open.
 *  - **Never about what you are looking at.** An agent that finishes in the pane
 *    you have focused was never waiting for you (see the store's tracker).
 *  - **It always goes somewhere.** Every message is also the button that acts on
 *    it, and both have a key: F8 for the next waiting agent, Ctrl+P for the
 *    switcher.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Popover } from "radix-ui";
import {
  ArrowUpRight,
  ChevronRight,
  FileText,
  FolderOpen,
  Layers,
  LoaderCircle,
  Search,
  ShieldCheck,
  Square,
  SquareCheck,
} from "lucide-react";

import { AgentMark } from "@/components/AgentMark";
import { AwayNote, useAwayDismiss } from "@/components/AwayNote";
import { PeekHost, PeekPopover, usePeekTrigger } from "@/components/peek/PeekPopover";
import { STATUS_COLOR, StatusDot } from "@/components/StatusDot";
import { FileIcon } from "@/components/inspector/FileIcon";
import {
  mainScope,
  switcherCommands,
  type SwitcherScope,
  type ViewState,
} from "@/components/switcher/commands";
import { useFileMatches } from "@/components/switcher/useFileMatches";
import type { TitlebarActions } from "@/components/Titlebar";
import { StatusLight } from "@/components/VpnDialog";
import { WorkspaceMark } from "@/components/WorkspaceMark";
import { summaryText } from "@/lib/agentLog";
import * as backend from "@/lib/backend";
import { freshAgents, paneCount } from "@/lib/closedPanes";
import { recentPanes } from "@/lib/recency";
import {
  lookingAt,
  paneRefs,
  rankBy,
  sinceLabel,
  systemMoment,
  waitingPanes,
  workingPanes,
  type PaneRef,
  type WaitingPane,
} from "@/lib/island";
import { shortcutKeys, withShortcut } from "@/lib/keymap";
import { monogram } from "@/lib/monogram";
import { needsYouPhrase, type NeedsYou } from "@/lib/paneStatus";
import { isPeekKey } from "@/lib/peek";
import { agentAccent } from "@/lib/tokens";
import { trailLine } from "@/lib/trail";
import { turnLabel } from "@/lib/turnClock";
import { useForegroundNow } from "@/lib/useForegroundNow";
import { cn } from "@/lib/utils";
import type { Agent } from "@/lib/types";
import { orderedProjects, workspaceOf } from "@/lib/workspaces";
import { useAwayNote } from "@/state/agentLog";
import {
  goToDeck,
  goToProject,
  goToWorkspace,
  jumpTo,
  recency,
  reopenClosed,
} from "@/state/navigation";
import { useKeel } from "@/state/store";
import { useWorkspace } from "@/state/workspace";

/** How long each kind of news keeps the island grown, once you stop hovering. */
const HOLD_MS = { arrival: 6_000, "vpn-connected": 2_600, nudge: 1_600 };

type News = { kind: keyof typeof HOLD_MS; at: number };

/** How long the light along the island's edge rests between passes. */
const SCAN_REST_MS = 4_000;

/**
 * Put the caret in a pane's terminal once its deck is on screen. A terminal on a
 * hidden deck cannot take focus, so this waits for the switch to paint.
 */
export function focusTerminal(paneId: string | null | undefined) {
  if (!paneId) return;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          `[data-pane="${CSS.escape(paneId)}"] .xterm-helper-textarea`,
        )
        ?.focus();
    }),
  );
}

function whereOf(ref: PaneRef): string {
  return ref.deckCount > 1 ? `${ref.projectName} / ${ref.deckName}` : ref.projectName;
}

/** A count of agents waiting on you, tinted by the most urgent of them. */
function countPill(status: NeedsYou): CSSProperties {
  const color = STATUS_COLOR[status];
  return { color, background: `color-mix(in srgb, ${color} 15%, transparent)` };
}

export interface IslandProps {
  actions: TitlebarActions;
  /** Which docks are open, for the switcher's show-and-hide commands. */
  view?: ViewState | undefined;
  /** Called after the island moves you somewhere, so covering views can lift. */
  onNavigate: () => void;
}

export function Island({ actions, view, onNavigate }: IslandProps) {
  const projects = useKeel((state) => state.projects);
  const workspaces = useKeel((state) => state.workspaces);
  const activeProjectId = useKeel((state) => state.activeProjectId);
  const status = useKeel((state) => state.status);
  const doneAt = useKeel((state) => state.doneAt);
  const agents = useKeel((state) => state.agents);
  const hostLost = useKeel((state) => state.hostLost);
  const restoreStatus = useKeel((state) => state.restoreStatus);
  const restoreLeft = useKeel((state) => state.restoreLeft);
  const restoreTotal = useKeel(
    (state) => Object.keys(state.restorePanes).length,
  );
  const vpnPhase = useKeel((state) => state.vpn.phase);
  const vpnProfile = useKeel((state) => state.vpn.profileName);
  const switcher = useKeel((state) => state.switcher);
  const setSwitcher = useKeel((state) => state.setSwitcher);
  const nudge = useKeel((state) => state.islandNudge);
  const away = useAwayNote((state) => state.summary);
  const island = useRef<HTMLDivElement | null>(null);

  const project = projects.find((item) => item.id === activeProjectId) ?? null;
  const group = project ? workspaceOf(workspaces, project.id) : null;
  const deck = project
    ? (project.decks.find((item) => item.id === project.activeDeckId) ??
      project.decks[0] ??
      null)
    : null;
  const watching = lookingAt(projects, activeProjectId);

  const waiting = useMemo(
    () => waitingPanes(projects, status, doneAt, watching),
    [projects, status, doneAt, watching],
  );
  const working = useMemo(
    () => workingPanes(projects, status),
    [projects, status],
  );
  const agentById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );

  const system = systemMoment({
    hostLost,
    restoring: restoreStatus === "restoring",
    restoreLeft,
    restoreTotal,
    vpnConnecting: vpnPhase === "connecting",
  });

  // ---- News ----------------------------------------------------------------

  const [news, setNews] = useState<News | null>(null);
  const [hovered, setHovered] = useState(false);

  // Anything that finished before the island mounted is state, not news.
  const newestSeen = useRef(Date.now());
  useEffect(() => {
    const newest = waiting.reduce((max, entry) => Math.max(max, entry.since), 0);
    if (newest > newestSeen.current) {
      newestSeen.current = newest;
      setNews({ kind: "arrival", at: Date.now() });
    }
    // Once nobody is waiting, an arrival has nothing left to say.
    if (waiting.length === 0) {
      setNews((current) => (current?.kind === "arrival" ? null : current));
    }
  }, [waiting]);

  const previousPhase = useRef(vpnPhase);
  useEffect(() => {
    if (previousPhase.current === "connecting" && vpnPhase === "connected") {
      setNews({ kind: "vpn-connected", at: Date.now() });
    }
    previousPhase.current = vpnPhase;
  }, [vpnPhase]);

  const previousNudge = useRef(nudge);
  useEffect(() => {
    if (nudge === previousNudge.current) return;
    previousNudge.current = nudge;
    setNews({ kind: "nudge", at: Date.now() });
  }, [nudge]);

  // A peek at the next waiting agent, from the marks or the count. It holds
  // the news open like hovering does: what it hangs from must stay put.
  const peek = usePeekTrigger(waiting[0]?.paneId ?? null, {
    side: "bottom",
    align: "center",
    onGo: (paneId) => jump(paneId),
  });

  useEffect(() => {
    if (!news || hovered || switcher || peek.open) return;
    const timer = setTimeout(() => setNews(null), HOLD_MS[news.kind]);
    return () => clearTimeout(timer);
  }, [news, hovered, switcher, peek.open]);

  // ---- Actions -------------------------------------------------------------

  function jump(paneId: string) {
    const moved = jumpTo(paneId);
    setNews(null);
    setSwitcher(false);
    if (!moved) return;
    onNavigate();
    focusTerminal(paneId);
  }

  function retryHost() {
    void backend
      .detectAgents()
      .then(() => useKeel.getState().clearHostLost())
      .catch(() => {
        /* Stay lost until a call succeeds. */
      });
  }

  // ---- What the island says ------------------------------------------------

  // Coming back to things that happened outranks any one agent's news, and
  // gives way only to the window itself being in trouble.
  const moment = system
    ? system.kind
    : switcher
      ? "rest"
      : away
        ? "away"
        : (news?.kind ?? "rest");
  useAwayDismiss(moment === "away", island);

  const lead = waiting[0] ?? null;
  const leadAgent = lead?.agentId ? agentById.get(lead.agentId) : undefined;
  const accent =
    moment === "arrival"
      ? agentAccent(leadAgent?.accent)
      : moment === "host-lost"
        ? "var(--keel-dead)"
        : "var(--keel-done)";

  let content: ReactNode;
  let contentKey: string = moment;
  let label: string;

  switch (moment) {
    case "host-lost":
      label = "Keel isn't responding. Terminals keep running.";
      content = (
        <span className="flex h-full items-center gap-2.5 pl-3 pr-[3px]">
          <StatusLight tone="error" color="var(--keel-dead)" size={7} />
          <span className="text-body font-medium text-foreground">
            Keel isn&apos;t responding
          </span>
          <span className="text-body text-faint">Terminals keep running</span>
          <IslandChip onClick={retryHost}>Retry</IslandChip>
        </span>
      );
      break;

    case "restoring": {
      const progress = system?.kind === "restoring" ? system : null;
      label = "Reopening terminals";
      content = (
        <span className="flex h-full items-center gap-2.5 px-3">
          <LoaderCircle className="size-3.5 animate-spin text-faint" />
          <span className="text-body text-dim">Reopening terminals</span>
          {progress && progress.total > 0 ? (
            <span className="text-body tabular-nums text-faint">
              {progress.done} of {progress.total}
            </span>
          ) : null}
        </span>
      );
      break;
    }

    case "vpn-connecting":
      label = "Connecting VPN";
      content = (
        <button
          type="button"
          onClick={actions.openVpn}
          className="k-focus-inset flex h-full items-center gap-2.5 rounded-full px-3"
        >
          <StatusLight tone="connecting" color="var(--keel-working)" size={7} />
          <span className="text-body text-dim">Connecting VPN</span>
          {vpnProfile ? (
            <span className="max-w-[180px] truncate text-body text-faint">
              {vpnProfile}
            </span>
          ) : null}
        </button>
      );
      break;

    case "vpn-connected":
      label = "VPN connected";
      content = (
        <button
          type="button"
          onClick={actions.openVpn}
          className="k-focus-inset flex h-full items-center gap-2 rounded-full px-3"
        >
          <ShieldCheck
            className="size-3.5"
            style={{ color: "var(--keel-done)" }}
          />
          <span className="text-body text-dim">VPN connected</span>
          {vpnProfile ? (
            <span className="max-w-[180px] truncate text-body text-faint">
              {vpnProfile}
            </span>
          ) : null}
        </button>
      );
      break;

    case "away":
      label = away ? summaryText(away) : "";
      content = away ? <AwayNote summary={away} /> : null;
      break;

    case "nudge":
      label = "No agents waiting";
      content = (
        <span className="flex h-full items-center gap-2 px-3.5">
          <span className="text-body text-faint">No agents waiting</span>
        </span>
      );
      break;

    case "arrival": {
      if (!lead) {
        label = "";
        content = null;
        break;
      }
      const many = waiting.length > 1;
      const activityLabel = needsYouPhrase(lead.status);
      contentKey = many ? `arrival:${waiting.length}` : `arrival:${lead.paneId}`;
      label = many
        ? `${waiting.length} agents waiting`
        : `${leadAgent?.name ?? lead.title} ${activityLabel} in ${whereOf(lead)}`;
      content = (
        <button
          type="button"
          {...peek.keyProps}
          onClick={() => jump(lead.paneId)}
          title={withShortcut(
            many ? "Go to the next one" : "Go to it",
            "nextWaiting",
          )}
          className="k-focus-inset flex h-full items-center gap-2.5 rounded-full pl-1 pr-[3px]"
        >
          {/* The one Jump goes to lies on top; resting on it peeks at it. */}
          <span {...peek.hoverProps} className="flex">
            <MarkStack panes={waiting.slice(0, 3)} agentById={agentById} />
          </span>
          <span className="text-body font-medium text-foreground">
            {many
              ? `${waiting.length} agents waiting`
              : `${leadAgent?.name ?? "Shell"} ${activityLabel}`}
          </span>
          <span className="max-w-[220px] truncate text-body text-faint">
            {many ? `next in ${lead.projectName}` : `in ${whereOf(lead)}`}
          </span>
          <span className="flex h-5 items-center gap-1 rounded-full bg-foreground pl-2 pr-1.5 text-small font-medium text-background">
            Jump
            <ArrowUpRight className="size-3" />
          </span>
        </button>
      );
      break;
    }

    default:
      label = project
        ? `${group ? `${group.name} / ` : ""}${project.name}${project.decks.length > 1 && deck ? `, ${deck.name}` : ""}`
        : "Go to";
      content = (
        <span className="flex h-full items-center">
          <button
            type="button"
            onClick={() => setSwitcher(!switcher)}
            title={withShortcut("Go to…", "goTo")}
            aria-haspopup="dialog"
            aria-expanded={switcher}
            className="group/rest k-focus-inset flex h-full min-w-0 items-center gap-2.5 rounded-full px-3"
          >
            {project ? (
              <>
                {/* The group is a badge, not a crumb. Two names either side of
                    a rule read as a trail you are halfway along; the mark says
                    which workspace you are scoped to and leaves the project as
                    the place you are. Its name is in the title, one hover
                    away. */}
                <span className="flex min-w-0 items-center gap-2">
                  {group ? <WorkspaceMark name={group.name} size={16} /> : null}
                  <span className="max-w-[220px] truncate text-body text-dim transition-colors group-hover/rest:text-foreground">
                    {project.name}
                  </span>
                </span>
                {project.decks.length > 1 && deck ? (
                  <>
                    <span
                      aria-hidden
                      className="h-3 w-px shrink-0 bg-line-strong"
                    />
                    <span className="max-w-[160px] truncate text-body text-faint transition-colors group-hover/rest:text-dim">
                      {deck.name}
                    </span>
                  </>
                ) : null}
              </>
            ) : (
              <span className="flex items-center gap-1.5 text-body text-faint transition-colors group-hover/rest:text-dim">
                <Search className="size-3" />
                Go to…
              </span>
            )}
          </button>
          {waiting.length > 0 ? (
            <button
              type="button"
              {...peek.hoverProps}
              {...peek.keyProps}
              onClick={() => lead && jump(lead.paneId)}
              title={withShortcut(
                `${waiting.length} waiting. Go to the next one`,
                "nextWaiting",
              )}
              aria-label={`${waiting.length} agents waiting`}
              className="-ml-1 mr-[3px] flex h-5 items-center gap-1.5 rounded-full pl-1.5 pr-2 text-small font-semibold tabular-nums transition-[filter] hover:brightness-125"
              style={countPill(lead?.status ?? "done")}
            >
              <StatusDot status={lead?.status ?? "done"} />
              {waiting.length}
            </button>
          ) : null}
        </span>
      );
  }

  // ---- Shape ---------------------------------------------------------------

  const measure = useRef<HTMLSpanElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  // Layout width, not the painted box: new content arrives scaled down, and
  // measuring mid-animation left the pill a few pixels short for good.
  const remeasure = useCallback(() => {
    if (measure.current) setWidth(measure.current.offsetWidth);
  }, []);
  // Every new message is measured before it paints, so the pill never waits a
  // frame on the observer — which could miss a quick pair of changes entirely.
  useLayoutEffect(remeasure, [contentKey, label, remeasure]);
  // The observer catches what the message key does not, like a font arriving.
  useLayoutEffect(() => {
    const element = measure.current;
    if (!element) return;
    const observer = new ResizeObserver(remeasure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [remeasure]);

  const shape: CSSProperties & Record<"--island-accent", string> = {
    width: width ?? undefined,
    "--island-accent": accent,
  };

  const restoreShare =
    system?.kind === "restoring" && system.total > 0
      ? system.done / system.total
      : null;

  return (
    <Popover.Root open={switcher} onOpenChange={setSwitcher}>
      <Popover.Anchor asChild>
        <div
          ref={island}
          role="status"
          aria-live="polite"
          aria-label={label}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          data-moment={moment}
          className={cn(
            "k-island relative h-[var(--keel-h-control)] max-w-full shrink-0 overflow-hidden rounded-full",
            moment === "host-lost"
              ? "bg-[color:color-mix(in_srgb,var(--keel-dead)_14%,transparent)]"
              : moment === "rest"
                ? "bg-veil-2 hover:bg-veil-3"
                : "bg-veil-3",
            moment === "nudge" && "k-island-shake",
          )}
          style={shape}
        >
          <span
            ref={measure}
            className="absolute left-0 top-0 flex h-full w-max items-center"
          >
            <span key={contentKey} className="k-island-swap flex h-full items-center">
              {content}
            </span>
          </span>

          {moment === "arrival" ? (
            <span key={`glow:${news?.at}`} aria-hidden className="k-island-glow" />
          ) : null}

          {moment === "rest" && working.length > 0 ? (
            <WorkingScan count={working.length} />
          ) : null}

          {restoreShare !== null ? (
            <span aria-hidden className="absolute inset-x-3 bottom-0 h-px bg-veil-3">
              <span
                className="block h-full bg-foreground/60 transition-[width] duration-500 ease-out"
                style={{ width: `${Math.round(restoreShare * 100)}%` }}
              />
            </span>
          ) : null}
        </div>
      </Popover.Anchor>

      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="center"
          sideOffset={8}
          collisionPadding={12}
          onCloseAutoFocus={(event) => {
            // Back to the terminal you were in, not to the pill.
            event.preventDefault();
            focusTerminal(lookingAt(
              useKeel.getState().projects,
              useKeel.getState().activeProjectId,
            ));
          }}
          className={cn(
            "z-50 origin-(--radix-popover-content-transform-origin) outline-none",
            "data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:slide-in-from-top-2",
            "data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
            "duration-150",
          )}
        >
          <Switcher
            waiting={waiting}
            working={working}
            agentById={agentById}
            actions={actions}
            view={view}
            searchFiles={project !== null}
            activeProjectId={activeProjectId}
            onJump={jump}
            onClose={() => setSwitcher(false)}
            onNavigate={onNavigate}
          />
        </Popover.Content>
      </Popover.Portal>
      <PeekHost />
    </Popover.Root>
  );
}

/**
 * Agents still working: a light passes along the island's bottom edge, rests,
 * and passes again. A light that never stopped moving would have the window
 * redraw every frame for as long as any agent works.
 */
function WorkingScan({ count }: { count: number }) {
  const [pass, setPass] = useState(0);
  const rest = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(rest.current), []);
  return (
    <span
      key={pass}
      aria-hidden
      title={`${count} working`}
      className="k-island-scan"
      onAnimationEnd={() => {
        clearTimeout(rest.current);
        rest.current = setTimeout(() => setPass((n) => n + 1), SCAN_REST_MS);
      }}
    />
  );
}

function IslandChip({
  onClick,
  children,
}: {
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-5 items-center rounded-full bg-foreground px-2.5 text-small font-medium text-background transition-opacity hover:opacity-85"
    >
      {children}
    </button>
  );
}

/** Up to three agent marks, overlapping like a hand of cards. */
function MarkStack({
  panes,
  agentById,
}: {
  panes: WaitingPane[];
  agentById: Map<string, Agent>;
}) {
  return (
    <span className="flex items-center pl-0.5">
      {panes.map((entry, index) => {
        const agent = entry.agentId ? agentById.get(entry.agentId) : undefined;
        return (
          <span
            key={entry.paneId}
            className={cn("rounded-chip", index > 0 && "-ml-[5px]")}
            style={{
              zIndex: panes.length - index,
              // Cut out of the pill's own fill, so each card reads as lying on it.
              boxShadow: "0 0 0 1.5px color-mix(in srgb, #fff 12%, var(--keel-chrome))",
            }}
          >
            <AgentMark
              agentId={entry.agentId}
              name={agent?.name}
              accent={agentAccent(agent?.accent)}
              size={20}
              className="bg-[color:var(--keel-chrome-strong)]"
            />
          </span>
        );
      })}
    </span>
  );
}

// ---- Switcher --------------------------------------------------------------

const GROUPS = [
  // Before you type: where you were, then who needs you.
  "Recent",
  "Waiting",
  "Working",
  "Terminals",
  "Decks",
  "Workspaces",
  "Projects",
  "Files",
  "Recently closed",
  "Actions",
] as const;

type Group = (typeof GROUPS)[number];

interface Entry {
  id: string;
  group: Group;
  label: string;
  detail?: string;
  search: string[];
  leading: ReactNode;
  trailing?: ReactNode;
  /** An action shown before anything is typed. */
  resting?: boolean;
  /** A terminal's row: Ctrl+Space peeks at it. */
  paneId?: string;
  run: () => void;
}

/** How many of each group show before you type. Typing searches all of them. */
const RESTING_LIMIT: Record<Group, number> = {
  Recent: 6,
  Waiting: 99,
  Working: 99,
  // Recent stands in for these until you type; then every terminal is searched.
  Terminals: 0,
  Decks: 9,
  Workspaces: 6,
  Projects: 6,
  Files: 0,
  "Recently closed": 3,
  Actions: 99,
};

/**
 * The switcher's list: the island drops it out of the top bar, and a window
 * of its own shows it under its bar, scoped to its deck.
 */
export function Switcher({
  waiting,
  working,
  agentById,
  actions,
  view,
  scope,
  searchFiles,
  activeProjectId,
  onJump,
  onClose,
  onNavigate,
}: {
  waiting: WaitingPane[];
  working: PaneRef[];
  agentById: Map<string, Agent>;
  /** The main window's actions; null in a window of its own. */
  actions: TitlebarActions | null;
  view?: ViewState | undefined;
  /** Which pane, deck and project the actions are for; the main window's by default. */
  scope?: SwitcherScope | undefined;
  /** List the project's files too. They open on the main window's deck. */
  searchFiles: boolean;
  /** The project in front: its decks show before you type. */
  activeProjectId: string | null;
  onJump: (paneId: string) => void;
  onClose: () => void;
  onNavigate: () => void;
}) {
  const projects = useKeel((state) => state.projects);
  const workspaces = useKeel((state) => state.workspaces);
  const sidebar = useKeel((state) => state.sidebar);
  const turnStart = useKeel((state) => state.turnStart);
  const quietSince = useKeel((state) => state.quietSince);
  const closed = useKeel((state) => state.closed);
  const trail = useKeel((state) => state.trail);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // The terminal peeked at with Ctrl+Space, hanging from its row.
  const [peek, setPeek] = useState<string | null>(null);
  const now = useForegroundNow();
  const list = useRef<HTMLDivElement | null>(null);
  // Files are the main window's: an editor opens on the deck it shows.
  const files = useFileMatches(query, searchFiles);
  const fileEntries = useMemo<Entry[]>(
    () =>
      files.matches.map((match) => ({
        id: `file:${match.rel}`,
        group: "Files",
        label: match.name,
        detail: match.folder || "Project folder",
        search: [match.rel],
        leading: (
          <Tile>
            <FileIcon name={match.name} />
          </Tile>
        ),
        trailing: files.changed.has(match.rel) ? (
          <span className="text-small text-faint">Changed</span>
        ) : undefined,
        run: () => {
          onClose();
          void useWorkspace.getState().openFile(match.rel);
          onNavigate();
        },
      })),
    [files.matches, files.changed, onClose, onNavigate],
  );

  const entries = useMemo<Entry[]>(() => {
    const mark = (ref: PaneRef) => {
      const agent = ref.agentId ? agentById.get(ref.agentId) : undefined;
      return (
        <AgentMark
          agentId={ref.agentId}
          name={agent?.name}
          accent={agentAccent(agent?.accent)}
          size={24}
        />
      );
    };
    const paneEntry = (
      ref: PaneRef,
      group: Group,
      trailing?: ReactNode,
      // What it is doing or last said, ahead of where it is.
      line?: string | null,
    ): Entry => {
      const agent = ref.agentId ? agentById.get(ref.agentId) : undefined;
      return {
        id: `pane:${ref.paneId}`,
        group,
        label: ref.title,
        detail: line ? `${line} · ${whereOf(ref)}` : whereOf(ref),
        search: [ref.title, agent?.name ?? "shell", ref.projectName, ref.deckName],
        leading: mark(ref),
        trailing,
        paneId: ref.paneId,
        run: () => onJump(ref.paneId),
      };
    };

    const searching = query.trim() !== "";
    const listed = orderedProjects(projects, workspaces, sidebar);
    const refs = paneRefs(listed);
    const here = scope?.paneId ?? lookingAt(projects, activeProjectId);
    const recent = searching
      ? []
      : recentPanes(refs, recency, {
          skip: new Set([...waiting.map((entry) => entry.paneId), ...(here ? [here] : [])]),
          projectId: activeProjectId,
          limit: RESTING_LIMIT.Recent,
        });
    const recentIds = new Set(recent.map((ref) => ref.paneId));

    const busy = new Set([
      ...waiting.map((entry) => entry.paneId),
      ...working.map((entry) => entry.paneId),
    ]);

    const result: Entry[] = [
      ...recent.map((ref) => paneEntry(ref, "Recent")),
      ...waiting.map((entry) =>
        paneEntry(
          entry,
          "Waiting",
          <span className="flex items-center gap-1.5 text-small text-dim">
            <StatusDot status={entry.status} />
            {sinceLabel(entry.since, now)}
          </span>,
          trailLine(entry.status, trail[entry.paneId]),
        ),
      ),
      ...working.filter((entry) => !recentIds.has(entry.paneId)).map((entry) =>
        paneEntry(
          entry,
          "Working",
          <span className="flex items-center gap-2 text-small tabular-nums text-faint">
            <StatusLight tone="connecting" color="var(--keel-working)" size={6} />
            {turnLabel("working", {
              turnStart: turnStart[entry.paneId],
              quietSince: quietSince[entry.paneId],
            }, now)}
          </span>,
          trailLine("working", trail[entry.paneId]),
        ),
      ),
    ];

    // Searching, every terminal: equally good matches, most recently visited first.
    if (searching) {
      for (const ref of recency.order("pane", refs, (item) => item.paneId)) {
        if (busy.has(ref.paneId)) continue;
        result.push(paneEntry(ref, "Terminals"));
      }
    }

    // At rest, the decks of the project in front, by number; searching, all
    // of them, ties going to the one visited last.
    const decks = listed.flatMap((project) =>
      project.decks.length < 2 || (!searching && project.id !== activeProjectId)
        ? []
        : project.decks.map((deck, index) => ({ project, deck, index })),
    );
    const orderedDecks = searching
      ? recency.order("deck", decks, (item) => item.deck.id)
      : decks;
    for (const { project, deck, index } of orderedDecks) {
      const count = Object.keys(deck.panes).length;
      const current =
        project.id === activeProjectId && deck.id === project.activeDeckId;
      result.push({
        id: `deck:${deck.id}`,
        group: "Decks",
        label: deck.name,
        detail: project.name,
        search: [deck.name, project.name, String(index + 1)],
        leading: (
          <Tile>
            <span className="text-small font-semibold tabular-nums">
              {index + 1}
            </span>
          </Tile>
        ),
        trailing: (
          <span className="text-small text-faint">
            {current ? "Current" : `${count} ${count === 1 ? "terminal" : "terminals"}`}
          </span>
        ),
        run: () => {
          goToDeck(project.id, deck.id);
          onClose();
          onNavigate();
        },
      });
    }

    for (const workspace of workspaces) {
      if (!query.trim() && workspace.projectIds.includes(activeProjectId ?? "")) {
        continue;
      }
      const count = workspace.projectIds.length;
      result.push({
        id: `workspace:${workspace.id}`,
        group: "Workspaces",
        label: workspace.name,
        detail: count
          ? `${count} ${count === 1 ? "project" : "projects"}`
          : "Empty",
        search: [
          workspace.name,
          ...workspace.projectIds.flatMap((id) => {
            const project = projects.find((item) => item.id === id);
            return project ? [project.name, project.path] : [];
          }),
        ],
        leading: <Tile>{monogram(workspace.name)}</Tile>,
        trailing: (
          <span className="text-small text-faint">
            {workspace.projectIds.includes(activeProjectId ?? "")
              ? "Current"
              : count
                ? `${count} ${count === 1 ? "project" : "projects"}`
                : "Empty"}
          </span>
        ),
        run: () => {
          goToWorkspace(workspace.id);
          onClose();
          onNavigate();
        },
      });
    }

    // Most recently visited first, so equal matches — or none typed — go that way.
    for (const project of recency.order("project", listed, (item) => item.id)) {
      if (!query.trim() && project.id === activeProjectId) continue;
      const count = project.decks.reduce(
        (total, deck) => total + Object.keys(deck.panes).length,
        0,
      );
      const group = workspaceOf(workspaces, project.id);
      result.push({
        id: `project:${project.id}`,
        group: "Projects",
        label: project.name,
        detail: group ? group.name : project.path,
        search: [project.name, project.path, group?.name ?? ""],
        leading: (
          <Tile>
            <FolderOpen className="size-3.5" />
          </Tile>
        ),
        trailing: (
          <span className="text-small text-faint">
            {project.id === activeProjectId
              ? "Current"
              : `${count} ${count === 1 ? "terminal" : "terminals"}`}
          </span>
        ),
        run: () => {
          goToProject(project.id);
          onClose();
          onNavigate();
        },
      });
    }

    for (const entry of closed) {
      const project = projects.find((item) => item.id === entry.projectId);
      if (!project) continue;
      const where =
        entry.kind === "pane" && project.decks.length > 1
          ? `${project.name} / ${entry.deckName}`
          : project.name;
      const count = paneCount(entry);
      const fresh = freshAgents(entry);
      const pane = entry.kind === "pane" ? entry.pane : null;
      const agent = pane?.agentId ? agentById.get(pane.agentId) : undefined;
      result.push({
        id: `closed:${entry.id}`,
        group: "Recently closed",
        label: pane ? pane.title : entry.deckName,
        detail: pane
          ? `${where}${fresh ? " · starts a new conversation" : ""}`
          : `${where} · ${count} ${count === 1 ? "terminal" : "terminals"}`,
        search: [
          pane ? pane.title : entry.deckName,
          agent?.name ?? "",
          project.name,
          entry.deckName,
          "closed reopen",
        ],
        leading: pane?.editor ? (
          <Tile>
            <FileText className="size-3.5" />
          </Tile>
        ) : pane ? (
          <AgentMark
            agentId={pane.agentId}
            name={agent?.name}
            accent={agentAccent(agent?.accent)}
            size={24}
          />
        ) : (
          <Tile>
            <Layers className="size-3.5" />
          </Tile>
        ),
        trailing: (
          <span className="text-small text-faint">
            {sinceLabel(entry.closedAt, now)}
          </span>
        ),
        run: () => {
          onClose();
          const paneId = reopenClosed(entry.id);
          if (!paneId) return;
          onNavigate();
          focusTerminal(paneId);
        },
      });
    }

    // Whatever the menus can do to this pane, deck, project and the app.
    for (const command of switcherCommands(scope ?? mainScope(), actions, view ?? null)) {
      const Icon = command.icon;
      result.push({
        id: `action:${command.key}`,
        group: "Actions",
        label: command.label,
        ...(command.detail ? { detail: command.detail } : {}),
        search: command.search,
        leading: (
          <Tile>
            {command.leading ??
              (Icon ? (
                <Icon className="size-3.5" />
              ) : command.checked !== undefined ? (
                command.checked ? (
                  <SquareCheck className="size-3.5" />
                ) : (
                  <Square className="size-3.5" />
                )
              ) : (
                <ChevronRight className="size-3.5" />
              ))}
          </Tile>
        ),
        trailing:
          command.shortcut || command.checked !== undefined ? (
            <span className="flex items-center gap-2">
              {command.checked !== undefined ? (
                <span className="text-small text-faint">{command.checked ? "On" : "Off"}</span>
              ) : null}
              {command.shortcut ? <Keys>{command.shortcut}</Keys> : null}
            </span>
          ) : undefined,
        resting: command.resting === true,
        run: () => {
          onClose();
          command.run();
        },
      });
    }

    return result;
  }, [
    waiting,
    working,
    turnStart,
    quietSince,
    trail,
    agentById,
    projects,
    workspaces,
    sidebar,
    closed,
    activeProjectId,
    actions,
    view,
    scope,
    query,
    now,
    onJump,
    onClose,
    onNavigate,
  ]);

  const visible = useMemo(() => {
    const ranked = rankBy(entries, query, (entry) => entry.search);
    const searching = query.trim() !== "";
    return GROUPS.flatMap((group) =>
      // Files come ranked already, by name and by what you are working on.
      group === "Files"
        ? fileEntries
        : ranked
            .filter(
              (entry) =>
                entry.group === group &&
                // Every menu's actions are a search away; a few show at rest.
                (searching || group !== "Actions" || entry.resting),
            )
            .slice(0, searching ? 8 : RESTING_LIMIT[group]),
    );
  }, [entries, fileEntries, query]);

  useEffect(() => setActive(0), [query]);
  // A peek belongs to the row it opened on.
  useEffect(() => setPeek(null), [active, query]);

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const count = visible.length;
    // Ctrl+Space, because Tab already moves down the list (see `isPeekKey`).
    if (isPeekKey(event)) {
      event.preventDefault();
      const paneId = visible[active]?.paneId;
      setPeek((current) => (current || !paneId ? null : paneId));
      return;
    }
    if (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey)) {
      event.preventDefault();
      if (count) setActive((index) => (index + 1) % count);
    } else if (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey)) {
      event.preventDefault();
      if (count) setActive((index) => (index - 1 + count) % count);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActive(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActive(Math.max(0, count - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      visible[active]?.run();
    }
  }

  return (
    <div className="flex w-[min(580px,calc(100vw-24px))] flex-col overflow-hidden rounded-window border border-line-strong bg-popover text-foreground shadow-[var(--keel-lift-strong)]">
      <label className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-4">
        <Search className="size-4 shrink-0 text-faint" />
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Go to a terminal, deck, project, file or action"
          aria-label="Go to"
          aria-controls="island-switcher-list"
          aria-activedescendant={visible[active] ? `island-${visible[active].id}` : undefined}
          aria-keyshortcuts="Control+Space"
          spellCheck={false}
          autoComplete="off"
          className="min-w-0 flex-1 bg-transparent text-title text-foreground outline-none placeholder:text-faint"
        />
        <Keys>Esc</Keys>
      </label>

      <div
        ref={list}
        id="island-switcher-list"
        role="listbox"
        aria-label="Places and actions"
        className="max-h-[min(440px,60vh)] overflow-y-auto py-1.5"
      >
        {visible.length === 0 ? (
          <p className="px-4 py-8 text-center text-row text-faint">
            Nothing matches &ldquo;{query.trim()}&rdquo;
          </p>
        ) : (
          visible.map((entry, index) => {
            const first = index === 0 || visible[index - 1]?.group !== entry.group;
            return (
              <div key={entry.id}>
                {first ? (
                  <p className="flex items-center gap-2 px-4 pb-1 pt-2.5 text-small font-medium text-faint">
                    {entry.group}
                    {entry.group === "Waiting" ? (
                      <span
                        className="rounded-full px-1.5 text-micro font-semibold leading-4 tabular-nums"
                        style={countPill(waiting[0]?.status ?? "done")}
                      >
                        {waiting.length}
                      </span>
                    ) : null}
                  </p>
                ) : null}
                <button
                  type="button"
                  id={`island-${entry.id}`}
                  role="option"
                  aria-selected={index === active}
                  data-index={index}
                  // Not while peeking: the way to the peek crosses other rows.
                  onPointerMove={() => index !== active && !peek && setActive(index)}
                  onClick={entry.run}
                  className={cn(
                    "mx-1.5 flex h-11 w-[calc(100%-12px)] items-center gap-3 rounded-control px-2.5 text-left outline-none transition-colors duration-75",
                    index === active &&
                      "bg-veil-2 shadow-[inset_0_1px_0_0_var(--keel-sheen)]",
                  )}
                >
                  {entry.leading}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-row text-foreground">
                      {entry.label}
                    </span>
                    {entry.detail ? (
                      <span className="truncate text-small text-faint">
                        {entry.detail}
                      </span>
                    ) : null}
                  </span>
                  {entry.trailing ? (
                    <span className="shrink-0">{entry.trailing}</span>
                  ) : null}
                </button>
              </div>
            );
          })
        )}
      </div>

      <footer className="flex h-9 shrink-0 items-center gap-4 border-t border-line px-4 text-small text-faint">
        <span className="flex items-center gap-1.5">
          <Keys>↑</Keys>
          <Keys>↓</Keys>
          to move
        </span>
        <span className="flex items-center gap-1.5">
          <Keys>Enter</Keys>
          to go
        </span>
        {visible[active]?.paneId ? (
          <span className="flex items-center gap-1.5">
            <Keys>Ctrl</Keys>
            <Keys>Space</Keys>
            to peek
          </span>
        ) : null}
        {shortcutKeys("nextWaiting") ? (
          <span className="ml-auto flex items-center gap-1.5">
            <Keys>{shortcutKeys("nextWaiting")}</Keys>
            next waiting agent
          </span>
        ) : null}
      </footer>
      {peek ? (
        <PeekPopover
          paneId={peek}
          // Its row keeps its id when an answer moves it to another group.
          locate={() => document.getElementById(`island-pane:${peek}`)}
          takeFocus
          side="right"
          align="start"
          onGo={onJump}
          onClose={() => setPeek(null)}
        />
      ) : null}
    </div>
  );
}

function Tile({ children }: { children: ReactNode }) {
  return (
    <span className="grid size-6 shrink-0 place-items-center rounded-chip bg-veil-2 text-dim shadow-[inset_0_0_0_1px_var(--keel-line)]">
      {children}
    </span>
  );
}

function Keys({ children }: { children: ReactNode }) {
  return (
    <kbd className="k-keycap">
      {children}
    </kbd>
  );
}
