/**
 * The strip along the top of a pane: which agent, which profile, and what you
 * can do to it — split, fullscreen, close, and hand its conversation to
 * another agent.
 *
 * This used to be a chip floating over the terminal on hover, and it could not
 * be made reliable. It shared a stacking context with xterm's own positioned
 * layers — the scrollbar sits at z-index 11, the IME helpers at 5 — so parts of
 * it were covered by things you could not see, and whether it took clicks at
 * all hung on WebView2's stale idea of `:hover`. A strip in the layout overlaps
 * nothing and is always live. Hover only changes how bright it is, never
 * whether it works.
 *
 * The strip is also the pane's handle: press on any part of it that is not a
 * button and drag, and the pane can be dropped against another one.
 *
 * It is where focus is said out loud, too: the strip of the pane taking your
 * keystrokes lifts off its slab and brightens its title, while every other one
 * recedes. See `.k-pane-head`.
 *
 * And it says how full the agent's context window is, when its conversation
 * file records that (see `contextFill`): faint, until a compact or hand-off is
 * near. That is a fact about the conversation, not status, so it spends no
 * colour.
 */

import { useSyncExternalStore } from "react";
import {
  BellOff,
  ChevronDown,
  CircleAlert,
  Forward,
  History,
  Keyboard,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Plus,
  RotateCw,
  Settings2,
  SplitSquareHorizontal,
  SplitSquareVertical,
  X,
} from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AgentMark } from "@/components/AgentMark";
import { InlineRename } from "@/components/InlineRename";
import { DropdownMenuEntries, type MenuEntry } from "@/components/menu/MenuEntries";
import { FollowUpChip } from "@/components/steer/FollowUpChip";
import { withShortcut } from "@/lib/keymap";
import { passKeyPane, subscribePassKey } from "@/lib/passKey";
import { hasAgentHooks } from "@/lib/agentEvents";
import { contextFill } from "@/lib/trail";
import { cn } from "@/lib/utils";
import type { Agent, AgentAccount, Pane } from "@/lib/types";
import { nextProfileName, useKeel } from "@/state/store";

const DEFAULT_ACCOUNT = "__default__";

export interface PaneHeaderProps {
  pane: Pane;
  agent: Agent | null;
  /** The agent's colour, already resolved. */
  accent: string;
  /** Every account in the app; the header picks out this agent's own. */
  accounts: AgentAccount[];
  /** The shell has exited; offer to start it again. */
  exited: boolean;
  focused: boolean;
  zoomed: boolean;
  cwd: string | null;
  onFocus: () => void;
  onSplit: (direction: "row" | "column") => void;
  onZoom: () => void;
  onClose: () => void;
  onRestart: () => void;
  onAccountChange: (accountId: string | null) => void;
  onCreateAccount: (agentId: string, name: string) => void;
  /** Open the agents & profiles dialog on this agent. */
  onManageProfiles: () => void;
  /** The pane's name is being edited here. */
  renaming: boolean;
  onStartRename: () => void;
  onRename: (title: string) => void;
  onStopRename: () => void;
  /** A press on the strip itself, which may turn into dragging the pane. */
  onDragStart: (event: React.PointerEvent<HTMLDivElement>) => void;
  /** Unmute from the header indicator. Muting itself is a menu action. */
  onMute: (muted: boolean) => void;
  /**
   * Who this pane's conversation can be handed to, built when the menu
   * opens. `null` when it has no conversation Keel can read.
   */
  handoff: (() => MenuEntry[]) | null;
  /** What a handoff from this pane is doing right now, if one is running. */
  handoffPhase: string | null;
  /** The agent has just finished: the moment a handoff is most likely wanted. */
  finished: boolean;
}

/** Hand the conversation to another agent: an icon, or a named chip once done. */
function HandoffButton({
  entries,
  phase,
  ready,
}: {
  entries: () => MenuEntry[];
  phase: string | null;
  ready: boolean;
}) {
  const label = phase ? `Handing off: ${phase.toLowerCase()}…` : "Hand off to another agent";
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={label}
          aria-label={label}
          aria-busy={phase ? true : undefined}
          data-ready={ready && !phase ? "true" : undefined}
          className={cn("k-icon-btn k-handoff h-6", ready && !phase ? "" : "w-6")}
        >
          {phase ? (
            <LoaderCircle className="size-3.5 animate-spin" />
          ) : (
            <Forward className="size-3.5" />
          )}
          {ready && !phase ? <span>Hand off</span> : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        // As wide as its longest row, not the button: "Ask Claude Code for
        // notes first" must fit.
        className="w-max min-w-56 max-w-[22rem]"
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <DropdownMenuLabel>Hand off to</DropdownMenuLabel>
        <DropdownMenuEntries entries={entries} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function HeaderButton({
  label,
  onClick,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-danger={danger ? "true" : undefined}
      onClick={onClick}
      className="k-icon-btn size-6"
    >
      {children}
    </button>
  );
}

export function PaneHeader({
  pane,
  agent,
  accent,
  accounts,
  exited,
  focused,
  zoomed,
  cwd,
  onFocus,
  onSplit,
  onZoom,
  onClose,
  onRestart,
  onAccountChange,
  onCreateAccount,
  onManageProfiles,
  renaming,
  onStartRename,
  onRename,
  onStopRename,
  onDragStart,
  onMute,
  handoff,
  handoffPhase,
  finished,
}: PaneHeaderProps) {
  const agentAccounts = agent
    ? accounts.filter((account) => account.agentId === agent.id)
    : [];
  const currentAccount =
    agentAccounts.find((account) => account.id === pane.accountId) ?? null;
  // "Send the next key to the terminal" is armed for this pane, in this window.
  const passing = useSyncExternalStore(
    subscribePassKey,
    () => passKeyPane() === pane.id,
  );
  // How full the agent's context window is, when its conversation says.
  // Numbers, so the header redraws only when they change.
  const used = useKeel((state) => state.trail[pane.id]?.context?.used ?? null);
  const contextWindow = useKeel((state) => state.trail[pane.id]?.context?.window ?? null);
  const fill = used === null ? null : contextFill({ used, window: contextWindow });

  return (
    <div
      data-no-select
      data-focused={focused ? "true" : undefined}
      className="k-pane-head flex h-7 shrink-0 cursor-grab items-center gap-1 pl-2.5 pr-1"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        // Same portal caveat as below: only presses on the strip itself.
        if (!event.currentTarget.contains(event.target as Node)) return;
        if ((event.target as HTMLElement).closest("button, input")) return;
        // No preventDefault: the mousedown below still has to focus the pane.
        onDragStart(event);
      }}
      onMouseDown={(event) => {
        // The profile menu is portalled to <body>, but React still bubbles its
        // events up through here. Only presses that physically landed on the
        // strip count — a click in the menu must never refocus the terminal,
        // because that pulls focus out of the menu and closes it mid-click.
        if (!event.currentTarget.contains(event.target as Node)) return;
        const target = event.target as HTMLElement;
        // The rename field needs its mousedown to place the caret.
        if (target.closest("input")) return;
        // Keep keyboard focus wherever it already is; a pressed button should
        // not park the caret on itself.
        event.preventDefault();
        if (!target.closest("button")) onFocus();
      }}
    >
      <span className="mr-0.5 flex shrink-0" title={cwd ?? undefined}>
        <AgentMark
          agentId={agent?.id ?? pane.agentId ?? null}
          name={agent?.name}
          accent={accent}
          size={16}
        />
      </span>

      {renaming ? (
        <InlineRename
          value={pane.title}
          className="h-5 max-w-56 flex-initial text-body"
          onCommit={onRename}
          onDone={onStopRename}
        />
      ) : (
        <span
          className="k-pane-title min-w-0 truncate text-body"
          title="Double-click to rename"
          onDoubleClick={onStartRename}
        >
          {pane.title}
        </span>
      )}

      {agent && pane.resumeAgent && hasAgentHooks(agent.id) ? (
        <span
          role="img"
          aria-label={pane.sessionReady ? "Conversation linked" : "Conversation not linked yet"}
          title={pane.sessionReady
            ? "This pane reopens its linked conversation."
            : "No conversation linked yet. Reopening this pane will start a new chat."}
          className={pane.sessionReady ? "text-faint" : "text-working"}
        >
          {pane.sessionReady ? <History className="size-3" /> : <CircleAlert className="size-3" />}
        </span>
      ) : null}

      {agent?.accountEnv ? (
        // Non-modal: a modal menu makes the whole window inert while it is
        // open, so the next click anywhere is spent just closing it.
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title={`Profile: ${currentAccount?.name ?? "Default"}`}
              className="flex h-5 min-w-0 max-w-32 items-center gap-1 rounded-chip px-1.5 text-small text-dim transition-colors duration-100 hover:bg-veil-2 hover:text-foreground focus-visible:bg-veil-2 data-[state=open]:bg-veil-2 data-[state=open]:text-foreground"
            >
              <span className="truncate">
                {currentAccount?.name ?? "Default"}
              </span>
              <ChevronDown className="size-3 shrink-0" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="min-w-44"
            // Leave focus alone on close rather than bouncing it to the trigger.
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <DropdownMenuRadioGroup
              value={pane.accountId ?? DEFAULT_ACCOUNT}
              onValueChange={(value) => {
                const next = value === DEFAULT_ACCOUNT ? null : value;
                // Re-picking the current profile would restart the agent for
                // nothing.
                if (next !== pane.accountId) onAccountChange(next);
              }}
            >
              <DropdownMenuRadioItem value={DEFAULT_ACCOUNT}>
                Default
              </DropdownMenuRadioItem>
              {agentAccounts.map((account) => (
                <DropdownMenuRadioItem key={account.id} value={account.id}>
                  {account.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() =>
                onCreateAccount(agent.id, nextProfileName(agentAccounts))
              }
            >
              <Plus className="size-3.5" />
              Add profile
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onManageProfiles}>
              <Settings2 className="size-3.5" />
              Manage profiles…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {exited ? (
        <>
          <span className="k-pane-note ml-1 shrink-0 text-small">
            Exited
          </span>
          <HeaderButton label="Relaunch" onClick={onRestart}>
            <RotateCw className="size-3.5" />
          </HeaderButton>
        </>
      ) : null}

      {passing ? (
        <span
          role="status"
          title="The next key you press goes to the program in this terminal. Esc cancels."
          className="ml-1 flex h-5 min-w-0 shrink items-center gap-1 rounded-chip bg-veil-2 px-1.5 text-small text-foreground animate-in fade-in-0"
        >
          <Keyboard aria-hidden className="size-3 shrink-0" />
          <span className="truncate">Next key goes to the terminal</span>
        </span>
      ) : null}

      <FollowUpChip paneId={pane.id} />

      {pane.muted && !pane.editor ? (
        <HeaderButton label="Unmute desktop notifications" onClick={() => onMute(false)}>
          <BellOff className="size-3.5" />
        </HeaderButton>
      ) : null}

      {fill && !exited ? (
        // A word in the strip until a compact or hand-off is near; then it
        // lifts onto a chip, the way the "next key" notice does, with no hue.
        <span
          role="note"
          title={fill.title}
          aria-label={fill.title}
          className={cn(
            "ml-1 flex h-5 shrink-0 items-center text-small tabular-nums",
            fill.high ? "rounded-chip bg-veil-2 px-1.5 font-medium text-foreground" : "k-pane-note",
          )}
        >
          {fill.label}
        </span>
      ) : null}

      <span className="min-w-0 flex-1" />

      <div
        className={cn(
          "flex shrink-0 items-center gap-px transition-opacity duration-100",
          // Quieter on panes you are not using, unless there's a finished
          // agent to hand off or a handoff under way. Purely visual: the
          // buttons take clicks at every opacity. 75% is as quiet as a faint
          // icon can go on the slab and still read (3.2:1; 60% was 2.5:1).
          focused || finished || handoffPhase
            ? "opacity-100"
            : "opacity-75 group-hover/pane:opacity-100",
        )}
      >
        {handoff ? (
          <HandoffButton entries={handoff} phase={handoffPhase} ready={finished} />
        ) : null}
        <HeaderButton
          label={withShortcut("Split right", "splitRight")}
          onClick={() => onSplit("row")}
        >
          <SplitSquareHorizontal className="size-3.5" />
        </HeaderButton>
        <HeaderButton
          label={withShortcut("Split down", "splitDown")}
          onClick={() => onSplit("column")}
        >
          <SplitSquareVertical className="size-3.5" />
        </HeaderButton>
        <HeaderButton
          label={withShortcut(zoomed ? "Restore" : "Fullscreen", "fullscreen")}
          onClick={onZoom}
        >
          {zoomed ? (
            <Minimize2 className="size-3.5" />
          ) : (
            <Maximize2 className="size-3.5" />
          )}
        </HeaderButton>
        <HeaderButton
          label={withShortcut("Close", "closePane")}
          danger
          onClick={onClose}
        >
          <X className="size-3.5" />
        </HeaderButton>
      </div>
    </div>
  );
}
