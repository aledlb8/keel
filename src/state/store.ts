/**
 * The single source of truth: projects, their decks, and the terminals inside.
 *
 * Pane operations are addressed by `(projectId, paneId)` and find their own deck.
 * Callers almost never care which deck a terminal is on — the store does, so the
 * deck layer stays invisible right up until you actually open a second one.
 *
 * Live terminal state (bytes, PTY handles) deliberately does not live here. Only
 * the arrangement does, because the arrangement is what gets written to disk.
 */

import { create } from "zustand";
import { agentSignal, type AgentScreen } from "../lib/agentActivity.ts";
import { AgentRuntime } from "../lib/agentRuntime.ts";
import { claudeHttpCheck } from "../lib/claudeHttpCheck.ts";
import { type AgentEvent } from "../lib/agentEvents.ts";
import {
  notifyAgent,
  WaitAlerts,
  type AgentAlert,
  type AgentAlertKind,
} from "../lib/agentNotify.ts";

import * as backend from "../lib/backend.ts";
import {
  besideOf,
  closedPaneOf,
  freshAgents,
  keepProjects,
  paneFromClosed,
  placeReopened,
  pushClosed,
  readClosed,
  renameLeaves,
  restoreTarget,
  type ClosedEntry,
  type ClosedPane,
} from "../lib/closedPanes.ts";
import type { DropZone } from "../lib/dock.ts";
import { lookingAt, waitingPanes } from "../lib/island.ts";
import type { FollowUpView, TurnEnd } from "../lib/followUps.ts";
import { louder, type Attention } from "../lib/paneStatus.ts";
import { nextTurnStart, quietSince } from "../lib/turnClock.ts";
import { codexPeers, SubmitLog, SUBMITS_KEPT_MS } from "../lib/sessionCapture.ts";
import { typingFor } from "../lib/typingLock.ts";
import type { PaneTrail } from "../lib/trail.ts";
import {
  readKeybindingOverrides,
  setKeybindingOverrides,
  withOverride,
  withoutOverride,
  type Binding,
  type KeybindingOverrides,
  type ShortcutId,
} from "../lib/keymap.ts";
import { isSessionId, unboundSession } from "../lib/launch.ts";
import { PersistQueue } from "../lib/persistQueue.ts";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  resolveSettings,
  settingsToSave,
  type Settings,
  type SettingsPatch,
} from "../lib/settings.ts";
import {
  briefFromOsc,
  briefFromPrompt,
  isGenericLabel,
  type TitleSource,
} from "../lib/paneTitle.ts";
import { editorRefId, editorRefName, isRev, turnDiffIntact, turnParts } from "../lib/editorRefs.ts";
import {
  atLaunch,
  awakeProjects,
  balanceKept,
  drawnDeck,
  isParked,
  OPENED_RESOLUTION_MS,
  terminalIds,
  withParking,
} from "../lib/parking.ts";
import { moveTo, swapAt } from "../lib/order.ts";
import { killPty } from "../lib/pty.ts";
import { pathWithin } from "../lib/terminalCwd.ts";
import { runsAgent } from "../lib/terminalKeys.ts";
import {
  balance,
  closePane as closeInTree,
  dockAtEdge,
  dockPane,
  gridOf,
  listPanes,
  movePane as moveInTree,
  neighbourPane,
  paneLeaf,
  paneToward,
  relabelPanes,
  resizeSplit,
  splitPane,
  swapPanes,
  type MoveDirection,
} from "../lib/tree.ts";
import type {
  Agent,
  AgentAccount,
  AgentHome,
  AgentSpec,
  Deck,
  Direction,
  EditorRef,
  Pane,
  PaneActivity,
  PaneEditor,
  PaneStatus,
  PersistedState,
  Project,
  SidebarRoot,
  VpnPhase,
  VpnSettings,
  VpnState,
  Workspace,
  Arrangement,
  BoardSettings,
  Display,
  Screen,
  WindowBounds,
} from "../lib/types.ts";
import {
  BOARD_WINDOW,
  MAIN_WINDOW,
  deckAfterLeaving,
  displayAt,
  displayToward,
  mainDeckOf,
  nearestToward,
  poppedOutHome,
  readArrangements,
  readBoard,
  readBounds,
  readScreens,
  screenIdOf,
  sameDisplay,
  screenLabel,
  screenOfDeck,
} from "../lib/screens.ts";
import {
  askToAddTerminals,
  closeBoardWindow,
  closeScreenWindow,
  displays,
  focusPaneIn,
  focusWindow,
  openBoardWindow,
  openScreenWindow,
  setWindowOnTop,
  windowBounds,
  type Placement,
} from "../lib/windows.ts";
import {
  dissolveWorkspace as dissolveWorkspaceLayout,
  emptyWorkspace,
  forgetProject,
  insertWorkspace,
  nextWorkspaceName,
  normalizeWorkspaces,
  placeProject,
  rememberWorkspaceProject,
  renameWorkspace as renameWorkspaceList,
  reorderRoot,
  repairSidebar,
  rootIndexOfProject,
  setWorkspaceCollapsed,
  shiftMember,
  shiftRoot,
  workspaceOf,
  type Layout,
} from "../lib/workspaces.ts";
import { agentLogSlice, type AgentLogSlice } from "./agentLogSlice.ts";

/** UI-only reopen chrome. Never written to PersistedState. */
export type RestoreStatus = "idle" | "restoring" | "partial" | "failed";

/**
 * Per-pane output bookkeeping. Lives outside the store on purpose: a busy agent
 * writes hundreds of times a second and none of that should re-render React.
 */
const activity = new Map<string, AgentRuntime>();
/**
 * Account the live shell process was spawned with. A CLI typed later inherits
 * that environment, so the pane must show the same login — and only for the
 * agent whose variable was set.
 */
const shellSpawn = new Map<string, { agentId: string | null; accountId: string | null }>();
/** When Enter was pressed in each pane lately: which Codex could have begun a conversation. */
const submits = new SubmitLog();

/** Pane ids that already reported a post-reopen spawn settle. */
const restoreSettled = new Set<string>();

/** A name being edited in place, and which copy of it on screen is the editor. */
export interface RenameTarget {
  kind: "workspace" | "project" | "deck" | "pane";
  id: string;
  /** A pane's name shows in both the sidebar and its own header. */
  where: "sidebar" | "pane";
}

/** How one generation of a pane's process started. */
export interface SpawnRecord {
  generation: number;
  /** The private-VPN proxy its environment points at, if any. */
  proxyPort: number | null;
  /** Set when it could not start. */
  error?: string | undefined;
}

/** What a caller needs to describe a terminal it wants opened. */
export interface PaneSpec {
  agentId: string | null;
  /** Left out, the agent's chosen profile for new terminals is used. */
  accountId?: string | null;
  cwd?: string | null;
  title?: string;
}

export interface KeelState extends AgentLogSlice {
  ready: boolean;
  /** A failed workspace write must be visible while conversations are live. */
  persistError: string | null;
  agents: Agent[];
  accounts: AgentAccount[];
  projects: Project[];
  workspaces: Workspace[];
  /** Top-level sidebar order: workspaces mixed with ungrouped projects. */
  sidebar: SidebarRoot[];
  activeProjectId: string | null;
  /** Recomputed on a timer from output timing, never written to disk. */
  status: Record<string, PaneStatus>;
  /** Panes whose shell has exited. Not persisted. */
  exited: Record<string, true>;
  /** Panes playing their exit before they are removed. Not persisted. */
  closing: Record<string, true>;
  /** Session reopen chrome — not persisted. */
  restoreStatus: RestoreStatus;
  /** Panes still settling after a layout reopen. */
  restoreLeft: number;
  /** Panes that existed when the app opened. New chats are not in here. */
  restorePanes: Record<string, true>;
  /** Host IPC looks dead (UI banner). Not persisted. */
  hostLost: boolean;

  /** Private OpenVPN tunnel. Only autoConnect/connectOnLaunch/profileId are persisted. */
  vpn: VpnState;
  refreshVpn: () => Promise<void>;
  connectVpn: (profileId?: string | null) => Promise<void>;
  disconnectVpn: () => Promise<void>;
  setVpnAutoConnect: (autoConnect: boolean) => void;
  setVpnProfile: (profileId: string | null) => void;
  openVpnSettings: () => void;
  closeVpnSettings: () => void;

  init: () => Promise<void>;
  /** Write the current layout now, skipping the debounce. */
  flushPersist: () => Promise<void>;
  noteAgentEvent: (paneId: string, generation: number, event: AgentEvent) => void;
  needsAgentScreen: (paneId: string, generation: number) => boolean;
  /** Re-run state_load / hydrate after a failed restore. */
  retryRestore: () => Promise<void>;
  /** Abandon broken session layout → empty projects UI. */
  resetLayout: () => void;
  /** Pane finished its post-reopen spawn attempt. */
  settleRestore: (paneId: string, ok: boolean) => void;
  noteSpawnFail: (paneId: string) => void;
  /**
   * How each pane's current process started: the VPN proxy it was given, or
   * why it could not start. Written by the supervisor; read by whichever
   * window draws the pane.
   */
  spawned: Record<string, SpawnRecord>;
  noteSpawned: (paneId: string, record: SpawnRecord) => void;
  noteHostLost: () => void;
  clearHostLost: () => void;
  refreshAgents: () => Promise<void>;
  addAccount: (agentId: string, name: string) => string | null;
  setPaneAccount: (
    projectId: string,
    paneId: string,
    accountId: string | null,
  ) => void;
  renameAccount: (accountId: string, name: string) => void;
  /** Which profile new terminals of this agent start on; null is the CLI's own sign-in. */
  setDefaultAccount: (agentId: string, accountId: string | null) => void;
  /** Panes signed in with it fall back to the default login and restart. */
  removeAccount: (accountId: string) => void;
  /** Replace the agent catalogue on disk and re-detect. Rejects invalid input. */
  saveAgents: (agents: AgentSpec[]) => Promise<void>;

  /** Bumped to respawn a pane's process in the same terminal. Not persisted. */
  generations: Record<string, number>;
  restartPane: (paneId: string) => void;
  /** Suppress this pane's OS toasts; sounds still follow terminal focus. */
  setPaneMuted: (paneId: string, muted: boolean) => void;
  /**
   * The shell reported a folder change (OSC on each prompt). Kept on the pane
   * so the next spawn starts there and the status bar shows where you are.
   * Anything outside the pane's project is refused — a restart can only land
   * where Keel is allowed to open a shell.
   */
  notePaneCwd: (paneId: string, dir: string) => void;
  /** Agent process left the shell; the next spawn should not type the command. */
  releaseAgent: (paneId: string, generation?: number, processId?: string) => void;
  /**
   * A catalogue CLI is running in this shell (`agentId`), or the shell is idle
   * again (`null`). A shell the user opened becomes that agent for activity,
   * profiles, and session capture, and returns to a shell when the process exits.
   */
  noteRunningAgent: (
    paneId: string,
    generation: number | undefined,
    agentId: string | null,
    processId?: string,
  ) => void;
  /**
   * Record the login this shell process was actually given. Called when the
   * PTY starts, before any CLI the user types into it.
   */
  noteShellSpawn: (
    paneId: string,
    agentId: string | null,
    accountId: string | null,
  ) => void;
  /** Bind this pane to the conversation that actually started in it. */
  bindSession: (paneId: string, sessionId: string) => void;
  /** The agents & profiles dialog; `agentId` preselects an agent. */
  agentSettings: { open: boolean; agentId: string | null };
  openAgentSettings: (agentId?: string | null) => void;
  closeAgentSettings: () => void;

  /** The Add terminals dialog. */
  launcher: boolean;
  setLauncher: (open: boolean) => void;

  /** When each finished pane finished, for ordering what is waiting. Not persisted. */
  doneAt: Record<string, number>;
  /** When each working or waiting pane's turn began. Not persisted. */
  turnStart: Record<string, number>;
  /** Working panes that have printed nothing for five minutes: since when. Not persisted. */
  quietSince: Record<string, number>;
  /**
   * Follow-up messages queued per pane, as headers show them. The queues
   * themselves live in memory in the main window (`state/followUps.ts`);
   * this copy is what reaches screens. Never saved.
   */
  followUps: Record<string, FollowUpView>;
  /** What each followed agent is doing, read from its conversation file (`trailFollow`). Not persisted. */
  trail: Record<string, PaneTrail>;
  noteTrail: (paneId: string, trail: PaneTrail | null) => void;
  /** The go-to switcher that drops out of the top bar's island. */
  switcher: boolean;
  setSwitcher: (open: boolean) => void;
  /** Which top-bar menu is open ("project", "go", …), or "" for none. */
  menubar: string;
  setMenubar: (value: string) => void;
  /** Bumped when a jump finds nothing waiting, so the island can say so. */
  islandNudge: number;
  /** Bring a pane forward wherever it lives: its project, its deck, focus. */
  jumpToPane: (paneId: string) => boolean;
  /** Go to the agent that has been waiting longest. Returns its pane, if any. */
  jumpToNextWaiting: () => string | null;

  /** Shortcuts you changed. Applied to `keymap` and written to disk. */
  keybindings: KeybindingOverrides;
  /**
   * Give an action a chord, or none. Actions in `displace` lose theirs, for
   * when the chord was taken and you chose to move it.
   */
  setKeybinding: (
    id: ShortcutId,
    binding: Binding | null,
    displace?: ShortcutId[],
  ) => void;
  resetKeybinding: (id: ShortcutId) => void;
  resetKeybindings: () => void;

  /**
   * Preferences, defaults filled in. Only what differs is written to disk; a
   * screen or the board sees them through the mirror like any other state,
   * and `state/settings.ts` applies them in every window.
   */
  settings: Settings;
  /** Change any preferences at once. Values are clamped exactly as a file is read. */
  changeSettings: (patch: SettingsPatch) => void;

  /** Which name is being edited in place, if any. */
  renaming: RenameTarget | null;
  startRename: (target: RenameTarget) => void;
  stopRename: () => void;

  renameProject: (projectId: string, name: string) => void;
  renameWorkspace: (workspaceId: string, name: string) => void;
  renamePane: (projectId: string, paneId: string, title: string) => void;
  /**
   * Rename a pane from what the agent is doing. No-ops if you have named it
   * yourself. OSC titles only apply while the pane still has its factory name.
   */
  autoTitlePane: (paneId: string, raw: string, source: TitleSource) => void;
  /** Shift a project one place among its neighbours — members, or top-level. */
  moveProject: (projectId: string, delta: -1 | 1) => void;
  /** Shift a workspace one place among the top-level sidebar rows. */
  moveWorkspace: (workspaceId: string, delta: -1 | 1) => void;
  /** Shift a deck one place; its number follows its position. */
  moveDeck: (projectId: string, deckId: string, delta: -1 | 1) => void;
  /**
   * Put a standalone project at `index` among the top-level rows, counted
   * without it. Nested projects use `placeProjectIn`.
   */
  reorderProject: (projectId: string, index: number) => void;
  /** Put a workspace at `index` among the top-level rows, counted without it. */
  reorderWorkspace: (workspaceId: string, index: number) => void;
  /**
   * Move a project to a top-level slot or into a workspace. Covers join, leave,
   * and reorder with one call.
   */
  placeProjectIn: (
    projectId: string,
    dest:
      | { kind: "root"; index: number }
      | { kind: "member"; workspaceId: string; index: number },
  ) => void;
  /** Put a deck at `index` among its project's decks, counted without it. */
  reorderDeck: (projectId: string, deckId: string, index: number) => void;
  /**
   * Put a terminal at `index` in a deck's reading order, carrying it over from
   * another deck of the same project first. The layout keeps its shape;
   * terminals trade places inside it.
   */
  placePane: (
    projectId: string,
    paneId: string,
    deckId: string,
    index: number,
  ) => void;
  setAllCollapsed: (collapsed: boolean) => void;

  addProject: (path: string, name?: string, workspaceId?: string) => Project;
  removeProject: (projectId: string) => void;
  /** Selection only ever moves to another project; it is never cleared. */
  selectProject: (projectId: string) => void;
  toggleCollapsed: (projectId: string) => void;
  /**
   * Stop every terminal of a project and keep everything else exactly as it
   * is; its windows of their own come home. Does not ask: see
   * `state/parking.ts`. Waking starts them again the way a launch does.
   */
  parkProject: (projectId: string) => void;
  wakeProject: (projectId: string) => void;
  /** You are in this project: keep its last-opened time (`Project.openedAt`). */
  noteProjectOpened: (projectId: string, at?: number) => void;
  /** Projects the last launch left asleep for going unopened. Not persisted. */
  launchParked: string[];

  /**
   * Create a workspace. Pass a project to start with that member inside it.
   * Starts an in-place rename so the placeholder name is only a moment.
   */
  addWorkspace: (projectId?: string) => string;
  /** Ungroup. Member projects become standalone; they are not deleted. */
  dissolveWorkspace: (workspaceId: string) => void;
  selectWorkspace: (workspaceId: string) => void;
  toggleWorkspaceCollapsed: (workspaceId: string) => void;

  addDeck: (projectId: string, name?: string) => string | null;
  removeDeck: (projectId: string, deckId: string) => void;
  renameDeck: (projectId: string, deckId: string, name: string) => void;
  selectDeck: (projectId: string, deckId: string) => void;
  /** Carry a running terminal to another deck without restarting it. */
  movePaneToDeck: (projectId: string, paneId: string, deckId: string) => void;

  addPane: (
    projectId: string,
    spec: PaneSpec,
    placement?: {
      beside?: string | null;
      direction?: Direction;
      /** The deck to add it to. Left out, the deck the main window shows. */
      deck?: string;
    },
  ) => string | null;
  /** Onto `deckId`, or the deck the main window shows for the project. */
  addPanes: (projectId: string, specs: PaneSpec[], deckId?: string) => void;
  duplicatePane: (
    projectId: string,
    paneId: string,
    direction: Direction,
  ) => void;
  closePane: (projectId: string, paneId: string) => void;
  /**
   * Close from the UI: a pane on screen shrinks away first, then `closePane`
   * removes it. Anything off screen closes at once.
   */
  dismissPane: (projectId: string, paneId: string) => void;
  /** Panes and decks that closed, most recent first. See `lib/closedPanes.ts`. */
  closed: ClosedEntry[];
  /**
   * Bring back a closed pane or deck — the most recent, or `entryId` — and go
   * to it. Null when there was nothing to reopen.
   */
  reopenClosed: (entryId?: string) => Reopened | null;
  /**
   * Show a file or diff on the active deck: in the editor pane already holding
   * it, else the focused editor pane, else any editor pane — or a new one
   * standing along the right edge of the layout.
   */
  openInEditor: (projectId: string, ref: EditorRef) => void;
  selectEditorTab: (projectId: string, paneId: string, tabId: string) => void;
  /** Take a tab out of its pane. The pane closes with its last tab. */
  closeEditorTab: (projectId: string, paneId: string, tabId: string) => void;
  /**
   * Rewrite the tabs of every editor pane in a folder's projects: return the
   * tab moved, `null` to drop it, or the same object to leave it. Panes left
   * with nothing to show close.
   */
  rewriteEditorTabs: (
    projectPath: string,
    change: (ref: EditorRef) => EditorRef | null,
  ) => void;
  focusPane: (projectId: string, paneId: string) => void;
  /** On `deckId`, or the deck the main window shows for the project. */
  cyclePane: (projectId: string, step: 1 | -1, deckId?: string) => void;
  /**
   * Focus the pane that way on screen, on `deckId` or the deck the main window
   * shows. While a pane is fullscreen, the fullscreen moves with it.
   */
  focusPaneToward: (projectId: string, direction: MoveDirection, deckId?: string) => void;
  movePane: (
    projectId: string,
    paneId: string,
    direction: MoveDirection,
  ) => void;
  /**
   * Drag and drop. An edge zone docks the pane against its target — a pane, a
   * group of panes, or the whole layout — and the middle swaps two panes.
   */
  dropPane: (
    projectId: string,
    paneId: string,
    /** A pane id, or a split id. */
    targetId: string,
    zone: DropZone,
  ) => void;
  resizeSplit: (
    projectId: string,
    deckId: string,
    splitId: string,
    seam: number,
    delta: number,
  ) => void;
  /** On `deckId`, or the deck the main window shows for the project. */
  balanceLayout: (projectId: string, deckId?: string) => void;
  toggleZoom: (projectId: string, paneId: string) => void;

  /** Decks in windows of their own. */
  screens: Screen[];
  /** Where the main window was, to come back there. */
  mainBounds: WindowBounds | undefined;
  /** Where every window was on each set of monitors. */
  arrangements: Record<string, Arrangement>;
  /**
   * The Keel window that has the keyboard, and the terminal focused in it,
   * as the windows report them. Not saved.
   */
  windowFocus: { label: string; paneId: string | null } | null;
  /**
   * Show a deck in a window of its own, placed as asked. A deck already on a
   * screen has that window brought forward instead. The main window moves to
   * another deck if it was showing this one.
   */
  openScreen: (
    projectId: string,
    deckId: string,
    placement?: Placement,
    /** A popped-out pane's deck: where its terminals go back to. */
    returnTo?: string,
  ) => void;
  /** Close a screen; its deck goes back to the main window. */
  closeScreen: (screenId: string) => void;
  /** A screen's window is gone however it went; forget the screen. */
  noteScreenClosed: (screenId: string) => void;
  /** Have a screen show another deck. The one it showed goes back to the main window. */
  showOnScreen: (screenId: string, deckId: string) => void;
  /** Bring the main window's deck for a project back from its screen. */
  bringDeckHome: (deckId: string) => void;
  /** Swap in a saved arrangement of screens, as far as its decks still exist. */
  arrangeScreens: (arrangement: Arrangement) => void;
  rememberArrangements: (arrangements: Record<string, Arrangement>) => void;
  noteWindowBounds: (label: string, bounds: WindowBounds) => void;
  noteWindowFocus: (label: string, focused: boolean, paneId: string | null) => void;
  /** The agent board while it is open, else `null`. */
  board: BoardSettings | null;
  openBoard: () => void;
  closeBoard: () => void;
  noteBoardClosed: () => void;
  setBoardOnTop: (onTop: boolean) => void;
  /** Make a login for an agent and move a pane onto it, restarting the pane. */
  createPaneAccount: (projectId: string, paneId: string, agentId: string, name: string) => void;
  /** Carry a running terminal onto a deck of its own, made for it. */
  movePaneToNewDeck: (projectId: string, paneId: string) => void;
  /**
   * Put one terminal in a small window of its own, kept above everything —
   * to keep an eye on an agent while you work elsewhere. It goes on a deck of
   * its own, so the window has exactly it.
   */
  popOutPane: (projectId: string, paneId: string) => void;
  /** Keep a screen above every other window, or stop. */
  setScreenOnTop: (screenId: string, onTop: boolean) => void;
  /** Open "add terminals" for a deck, in whichever window shows it. */
  addTerminalsTo: (projectId: string, deckId: string) => void;
  /** Give the keyboard to the Keel window that way from window `fromLabel`. */
  focusToward: (fromLabel: string, direction: MoveDirection) => void;
  /**
   * Send a deck to the monitor that way from window `fromLabel`: onto the
   * screen there, home to the main window if that is there, or into a new
   * window filling that monitor.
   */
  sendDeckToward: (fromLabel: string, deckId: string, direction: MoveDirection) => void;
  /**
   * Show a deck on a monitor, by name: onto the screen there, home to the main
   * window if that is there, or into a new window filling it. `null` brings it
   * home to the main window wherever that is.
   */
  showDeckOn: (deckId: string, monitor: string | null) => void;

  noteOutput: (paneId: string) => void;
  noteActivity: (paneId: string, kind: PaneActivity, data?: string) => void;
  noteScreen: (paneId: string, generation: number, screen: AgentScreen) => void;
  notePaneExit: (paneId: string, generation?: number) => void;
}

/** What reopening a closed pane or deck brought back. */
export interface Reopened {
  projectId: string;
  deckId: string;
  paneIds: string[];
  /** Agent panes that start a new conversation: theirs was never captured. */
  fresh: number;
}

/** How long a closing pane takes to shrink away. Matches `k-pane-out`. */
const PANE_EXIT_MS = 170;

function makeId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function defaultTitle(agents: Agent[], agentId: string | null): string {
  if (!agentId) return "Shell";
  return agents.find((agent) => agent.id === agentId)?.name ?? agentId;
}

/** Identity to restore when a CLI the user started in this shell exits. */
function atRestHome(pane: Pane): AgentHome {
  return {
    agentId: pane.agentId,
    accountId: pane.accountId,
    resumeAgent: false,
    sessionId: pane.sessionId,
    sessionReady: pane.sessionReady,
    title: pane.title,
  };
}

/**
 * A saved home is the at-rest pane, never a live process. A document that
 * cannot name that pane drops the field.
 */
function readAgentHome(pane: Pane): { agentHome?: AgentHome | undefined } {
  const raw = pane.agentHome;
  if (!raw || typeof raw !== "object") return { agentHome: undefined };
  const agentId = raw.agentId === null || typeof raw.agentId === "string" ? raw.agentId : undefined;
  if (agentId === undefined) return { agentHome: undefined };
  const sessionId =
    typeof raw.sessionId === "string" && isSessionId(raw.sessionId) ? raw.sessionId : null;
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title : "Shell";
  return {
    agentHome: {
      agentId,
      accountId: typeof raw.accountId === "string" ? raw.accountId : null,
      resumeAgent: false,
      sessionId,
      sessionReady: sessionId !== null && raw.sessionReady === true,
      title,
    },
  };
}

/** An editor pane with nothing in it yet. */
function blankEditorPane(paneId: string): Pane {
  return {
    id: paneId,
    agentId: null,
    accountId: null,
    resumeAgent: false,
    ...unboundSession(),
    title: "Editor",
    cwd: null,
    editor: { tabs: [], active: null },
  };
}

/** An editor pane showing `active` among `tabs`, named after what it shows. */
function showTab(pane: Pane, tabs: EditorRef[], active: string | null): Pane {
  const shown = tabs.find((tab) => editorRefId(tab) === active) ?? tabs[0];
  return {
    ...pane,
    editor: { tabs, active: shown ? editorRefId(shown) : null },
    title: pane.titleLocked || !shown ? pane.title : editorRefName(shown),
  };
}

function normalizeEditor(editor: PaneEditor): PaneEditor {
  const tabs = (Array.isArray(editor.tabs) ? editor.tabs : [])
    .filter(
      (tab) =>
        tab &&
        typeof tab.rel === "string" &&
        (tab.kind === "file" || tab.kind === "diff") &&
        turnDiffIntact(tab),
    )
    .map((tab) => ({
      kind: tab.kind,
      rel: tab.rel,
      staged: tab.staged === true,
      ...(tab.kind === "diff" && isRev(tab.rev) ? { rev: tab.rev } : {}),
      ...(tab.kind === "diff" ? turnParts(tab) : {}),
    }));
  const ids = tabs.map(editorRefId);
  return {
    tabs,
    active:
      editor.active && ids.includes(editor.active) ? editor.active : (ids[0] ?? null),
  };
}

export function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Move the first matching item one place along, clamped to the ends. */
function shift<T>(items: T[], match: (item: T) => boolean, delta: -1 | 1): T[] {
  const from = items.findIndex(match);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= items.length) return items;
  const next = [...items];
  swapAt(next, from, to);
  return next;
}

/** "Profile N" with the lowest N none of these profiles is already using. */
export function nextProfileName(accounts: AgentAccount[]): string {
  const taken = new Set(
    accounts.map((account) => account.name.toLocaleLowerCase()),
  );
  for (let index = 1; ; index += 1) {
    if (!taken.has(`profile ${index}`)) return `Profile ${index}`;
  }
}

export function emptyDeck(name: string): Deck {
  return {
    id: makeId("deck"),
    name,
    tree: null,
    panes: {},
    zoomed: null,
    focused: null,
  };
}

function countPanes(projects: Project[]): number {
  return Object.keys(paneIdsOf(projects)).length;
}

/**
 * Every terminal — the panes a reopen waits on. Editor panes start nothing,
 * and neither does a parked project.
 */
function paneIdsOf(projects: Project[]): Record<string, true> {
  const ids: Record<string, true> = {};
  for (const project of awakeProjects(projects)) {
    for (const deck of project.decks) {
      for (const [paneId, pane] of Object.entries(deck.panes)) {
        if (pane.editor) continue;
        ids[paneId] = true;
      }
    }
  }
  return ids;
}

/** Add fields introduced after v3 without disturbing the saved layout tree. */
function normalizeProjects(projects: Project[]): Project[] {
  return projects.map((project) => ({
    ...withParking(project),
    decks: project.decks.map((deck) => ({
      ...deck,
      panes: Object.fromEntries(
        Object.entries(deck.panes).map(([id, pane]) => [
          id,
          {
            ...pane,
            accountId: pane.accountId ?? null,
            // Keep retired conversation metadata, but never launch it as AGY.
            resumeAgent: pane.agentId === "gemini" ? false : (pane.resumeAgent ?? pane.agentId !== null),
            sessionId: pane.sessionId ?? null,
            sessionReady: pane.sessionReady ?? false,
            ...readAgentHome(pane),
            muted: pane.muted === true ? true : undefined,
            ...(pane.editor ? { editor: normalizeEditor(pane.editor) } : {}),
          },
        ]),
      ),
    })),
  }));
}

export const DEFAULT_VPN: VpnSettings = {
  autoConnect: false,
  profileId: null,
};

/** Stem of the isolated working copy Keel writes; never a user-selected profile. */
const KEEL_WORKING_PROFILE = "keel-app";

function persistedProfileId(id: string | null | undefined): string | null {
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  if (!trimmed || trimmed.toLowerCase() === KEEL_WORKING_PROFILE) return null;
  return trimmed;
}

function readVpn(document: Record<string, unknown> | null): VpnSettings {
  const raw = document?.vpn;
  if (!raw || typeof raw !== "object") return { ...DEFAULT_VPN };
  const vpn = raw as Record<string, unknown>;
  return {
    autoConnect: vpn.connectOnLaunch === true,
    profileId: persistedProfileId(
      typeof vpn.profileId === "string" ? vpn.profileId : null,
    ),
  };
}

/** New shells wait while connecting, but never after the attempt settles. */
function spawnAllowedAfter(phase: VpnPhase): boolean {
  return phase !== "connecting";
}

function vpnFromSnapshot(
  previous: VpnState,
  snapshot: backend.VpnSnapshot,
  spawnAllowed: boolean,
): VpnState {
  const phase =
    snapshot.phase === "connecting" ||
    snapshot.phase === "connected" ||
    snapshot.phase === "error"
      ? snapshot.phase
      : "idle";
  return {
    ...previous,
    phase,
    spawnAllowed,
    connectInstalled: snapshot.connectInstalled,
    openvpnPath: snapshot.openvpnPath,
    profiles: snapshot.profiles,
    profileId: snapshot.profileId ?? previous.profileId,
    profileName: snapshot.profileName,
    adapter: snapshot.adapter,
    tunnelIp: snapshot.tunnelIp,
    proxyPort: snapshot.proxyPort,
    isolated: snapshot.isolated,
    error: snapshot.error,
  };
}

function emptyVpn(settings: VpnSettings): VpnState {
  return {
    autoConnect: settings.autoConnect,
    profileId: settings.profileId,
    phase: settings.autoConnect ? "connecting" : "idle",
    spawnAllowed: !settings.autoConnect,
    connectInstalled: false,
    openvpnPath: null,
    profiles: [],
    profileName: null,
    adapter: null,
    tunnelIp: null,
    proxyPort: null,
    isolated: true,
    error: null,
    dialogOpen: false,
  };
}

/**
 * The profile a new terminal starts on. A spec that names one — even null, the
 * CLI's own sign-in — keeps it; otherwise the agent's chosen profile, if any.
 */
function accountFor(spec: PaneSpec, accounts: AgentAccount[]): string | null {
  if (spec.accountId !== undefined) return spec.accountId;
  if (!spec.agentId) return null;
  return (
    accounts.find(
      (account) => account.agentId === spec.agentId && account.isDefault,
    )?.id ?? null
  );
}

function isDocumentVersion(version: unknown): version is 3 | 4 | 5 {
  return version === 3 || version === 4 || version === 5;
}

function readAccounts(document: Record<string, unknown> | null): AgentAccount[] {
  if (
    !document ||
    (document.version !== 4 && document.version !== 5) ||
    !Array.isArray(document.accounts)
  ) {
    return [];
  }
  return document.accounts.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const account = entry as Record<string, unknown>;
    if (
      typeof account.id !== "string" ||
      typeof account.agentId !== "string" ||
      typeof account.name !== "string"
    ) {
      return [];
    }
    return [
      {
        id: account.id,
        agentId: account.agentId,
        name: account.name,
        ...(account.isDefault === true ? { isDefault: true } : {}),
      } satisfies AgentAccount,
    ];
  });
}

/** The deck a pane is sitting on, or `null` if the project has never seen it. */
export function deckOfPane(project: Project, paneId: string): Deck | null {
  return project.decks.find((deck) => paneId in deck.panes) ?? null;
}

export function activeDeck(project: Project | null | undefined): Deck | null {
  if (!project) return null;
  return (
    project.decks.find((deck) => deck.id === project.activeDeckId) ??
    project.decks[0] ??
    null
  );
}

/** The most notable agent state on a deck. Never "idle". */
export type { Attention };

export function deckAttention(
  deck: Deck,
  status: Record<string, PaneStatus>,
): Attention | null {
  // A blocked or failed agent needs attention before ongoing or completed work.
  let best: Attention | null = null;
  for (const paneId of Object.keys(deck.panes)) {
    const state = status[paneId] ?? "idle";
    if (state !== "idle") best = louder(best, state);
  }
  return best;
}

/**
 * Earlier builds put the layout straight on the project (v2), and before that
 * kept workspaces and saved setups above it (v1). Carry the folders across in
 * both cases and fold any surviving layout into a first deck.
 */
function migrate(saved: unknown): Project[] {
  if (!saved || typeof saved !== "object") return [];
  const document = saved as Record<string, unknown>;
  const projects = Array.isArray(document.projects) ? document.projects : [];

  return projects.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const project = entry as Record<string, unknown>;
    if (typeof project.path !== "string" || typeof project.id !== "string") {
      return [];
    }

    const deck = emptyDeck("Deck 1");
    // v2 kept `tree` and `panes` on the project itself.
    if (project.tree && typeof project.panes === "object" && project.panes) {
      deck.tree = project.tree as Deck["tree"];
      deck.panes = project.panes as Deck["panes"];
    }

    return [
      {
        id: project.id,
        name:
          typeof project.name === "string"
            ? project.name
            : basename(project.path),
        path: project.path,
        decks: [deck],
        activeDeckId: deck.id,
        collapsed: false,
      } satisfies Project,
    ];
  });
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export const useKeel = create<KeelState>((set, get) => {
  const saves = new PersistQueue(backend.saveState);
  let vpnConnecting = false;
  let vpnRevision = 0;
  let vpnOp = 0;

  /** Debounced write-through. Every mutation calls this; disk sees one write. */
  function persist(immediate = false) {
    if (!get().ready) return Promise.resolve();
    // A failed restore must not write the empty in-memory document over keel.json.
    if (get().restoreStatus === "failed") return Promise.resolve();
    if (saveTimer) clearTimeout(saveTimer);
    const write = () => {
      saveTimer = null;
      if (!get().ready) return Promise.resolve();
      if (get().restoreStatus === "failed") return Promise.resolve();
      const {
        projects,
        workspaces,
        sidebar,
        activeProjectId,
        accounts,
        vpn,
        keybindings,
        settings,
        screens,
        mainBounds,
        arrangements,
        board,
        closed,
      } = get();
      const changedSettings = settingsToSave(settings);
      const projectIds = new Set(projects.map((project) => project.id));
      const cleaned = normalizeWorkspaces(workspaces, projectIds);
      const document: PersistedState = {
        version: 5,
        projects,
        workspaces: cleaned,
        sidebar: repairSidebar(projects, cleaned, sidebar),
        activeProjectId,
        accounts,
        vpn: {
          autoConnect: vpn.autoConnect,
          connectOnLaunch: vpn.autoConnect,
          profileId: persistedProfileId(vpn.profileId),
        },
        keybindings,
        ...(changedSettings ? { settings: changedSettings } : {}),
        screens,
        mainBounds,
        arrangements,
        board,
        ...(closed.length > 0 ? { closed } : {}),
      };
      const saving = saves.enqueue(document).then(
        () => { set({ persistError: null }); },
        (error: unknown) => {
          set({ persistError: String(error) });
          throw error;
        },
      );
      // Routine mutations remain non-blocking; flushPersist observes failures.
      void saving.catch(() => {});
      return saving;
    };
    if (immediate) return write();
    saveTimer = setTimeout(write, 400);
    return Promise.resolve();
  }

  /** Saved order, with missing rows filled in so tests and old documents still work. */
  function layoutOf(state = get()): Layout {
    const projectIds = new Set(state.projects.map((project) => project.id));
    const workspaces = normalizeWorkspaces(state.workspaces, projectIds);
    return {
      workspaces,
      sidebar: repairSidebar(state.projects, workspaces, state.sidebar),
    };
  }

  function patchLayout(change: (layout: Layout) => Layout) {
    const next = change(layoutOf());
    set({ workspaces: next.workspaces, sidebar: next.sidebar });
    persist();
  }

  function findPane(paneId: string): Pane | null {
    for (const project of get().projects) {
      const pane = deckOfPane(project, paneId)?.panes[paneId];
      if (pane) return pane;
    }
    return null;
  }

  /** Edit whichever deck holds `paneId`, searching every project. */
  function patchPane(
    paneId: string,
    change: (pane: Pane) => Pane,
    immediate = false,
  ) {
    const state = get();
    for (const project of state.projects) {
      const deck = deckOfPane(project, paneId);
      if (!deck || !deck.panes[paneId]) continue;
      updateDeck(project.id, deck.id, (current) => {
        const pane = current.panes[paneId];
        if (!pane) return current;
        return {
          ...current,
          panes: {
            ...current.panes,
            [paneId]: change(pane),
          },
        };
      });
      if (immediate) persist(true);
      return;
    }
  }

  function updateProject(
    projectId: string,
    change: (project: Project) => Project,
  ) {
    set((state) => ({
      projects: state.projects.map((project) =>
        project.id === projectId ? change(project) : project,
      ),
    }));
    persist();
  }

  /** Edit one deck in place, leaving the rest of the project alone. */
  function updateDeck(
    projectId: string,
    deckId: string,
    change: (deck: Deck) => Deck,
  ) {
    updateProject(projectId, (project) => ({
      ...project,
      decks: project.decks.map((deck) =>
        deck.id === deckId ? change(deck) : deck,
      ),
    }));
  }

  /** Edit whichever deck holds `paneId`. Most pane actions go through here. */
  function updateDeckOfPane(
    projectId: string,
    paneId: string,
    change: (deck: Deck) => Deck,
  ) {
    const project = get().projects.find((item) => item.id === projectId);
    const deck = project ? deckOfPane(project, paneId) : null;
    if (!deck) return;
    updateDeck(projectId, deck.id, change);
  }

  /**
   * Drop a screen from the list; its deck goes back to the main window. A
   * popped-out pane's terminals go back to the deck they came from, and the
   * deck made for the window goes. Returns where the terminals now are, or
   * `null` if there was no such screen.
   */
  function forgetScreen(screenId: string): string | null {
    const screen = get().screens.find((item) => item.id === screenId);
    if (!screen) return null;
    const homeId = poppedOutHome(get().screens, get().projects, screen.deckId);
    set((state) => ({ screens: state.screens.filter((item) => item.id !== screenId) }));
    persist();
    const project = get().projects.find((item) => item.id === screen.projectId);
    const made = project?.decks.find((deck) => deck.id === screen.deckId);
    const home = project?.decks.find((deck) => deck.id === homeId);
    if (!project || !made || !home) return screen.deckId;
    for (const paneId of listPanes(made.tree)) {
      get().movePaneToDeck(project.id, paneId, home.id);
    }
    // Empty now, so closing it ends no terminal.
    if (listPanes(get().projects.find((item) => item.id === project.id)?.decks
      .find((deck) => deck.id === made.id)?.tree ?? null).length === 0) {
      get().removeDeck(project.id, made.id);
    }
    return home.id;
  }

  /**
   * Show `deckId` on screen `screenId`, taking it out of the window of its
   * own it is in, if any. That window closes without sending anything home —
   * the deck is moving, not going back — so a popped-out pane stays on its
   * deck, which still goes home when the window it moved to closes. What the
   * screen showed before goes back to the main window.
   */
  function moveDeckToScreen(screenId: string, deckId: string) {
    const state = get();
    const own = screenOfDeck(state.screens, deckId);
    // In the main window: the screen shows it, and the main window moves on.
    if (!own) {
      get().showOnScreen(screenId, deckId);
      return;
    }
    const project = state.projects.find((item) => item.decks.some((deck) => deck.id === deckId));
    if (!project || isParked(project) || own.id === screenId || !state.screens.some((item) => item.id === screenId)) {
      return;
    }
    set({
      screens: state.screens.flatMap((item) => {
        if (item.id === own.id) return [];
        if (item.id !== screenId) return [item];
        const { returnTo: _returnTo, ...rest } = item;
        return [{ ...rest, projectId: project.id, deckId, ...(own.returnTo ? { returnTo: own.returnTo } : {}) }];
      }),
    });
    persist();
    // Already off the list, so its window closing sends nothing home.
    void closeScreenWindow(own.id).catch(() => {});
  }

  /**
   * Put a deck on monitor `target`: onto the screen there, home to the main
   * window if that is there, or into a window of its own filling it.
   */
  async function deckToDisplay(
    deckId: string,
    target: Display,
    monitors: Display[],
    places: Map<string, WindowBounds>,
  ) {
    const state = get();
    const project = state.projects.find((item) => item.decks.some((deck) => deck.id === deckId));
    if (!project) return;
    const there = [...places].filter(([, bounds]) => sameDisplay(displayAt(monitors, bounds), target));
    const screenThere = there
      .map(([label]) => state.screens.find((screen) => screenLabel(screen.id) === label))
      .find((screen) => screen !== undefined);
    const own = screenOfDeck(state.screens, deckId);
    // A parked deck has nothing running for a screen to show: at most the
    // main window shows it, asleep.
    const parked = isParked(project);
    if (screenThere && !parked) {
      if (own?.id === screenThere.id) return;
      moveDeckToScreen(screenThere.id, deckId);
      await focusWindow(screenLabel(screenThere.id));
      return;
    }
    if (there.some(([label]) => label === MAIN_WINDOW)) {
      if (own) get().bringDeckHome(deckId);
      else {
        get().selectProject(project.id);
        get().selectDeck(project.id, deckId);
      }
      return;
    }
    if (parked) return;
    // Nothing of Keel's on that monitor yet: the deck's window goes there.
    if (own) await openScreenWindow(own.id, { monitor: target.name });
    else get().openScreen(project.id, deckId, { monitor: target.name });
  }

  /** Add an empty deck at the end of a project, leaving which one is shown alone. */
  function createDeck(projectId: string, name: string): string {
    const deck = emptyDeck(name);
    updateProject(projectId, (current) => ({ ...current, decks: [...current.decks, deck] }));
    return deck.id;
  }

  /** `deckId` if the project has it, else the deck the main window shows. */
  function targetDeck(project: Project | undefined, deckId?: string): Deck | null {
    if (!project) return null;
    if (deckId) return project.decks.find((deck) => deck.id === deckId) ?? null;
    return mainDeckOf(project, get().screens) ?? activeDeck(project);
  }

  /**
   * Looking at a finished agent — focusing it, typing into it — clears "done",
   * and "failed" the same way.
   */
  function acknowledge(paneId: string) {
    activity.get(paneId)?.acknowledge();
    const current = get().status[paneId];
    if (current !== "done" && current !== "failed") return;
    set((state) => {
      const doneAt = { ...state.doneAt };
      delete doneAt[paneId];
      return { status: { ...state.status, [paneId]: "idle" }, doneAt };
    });
  }

  /**
   * Grok's and Codex's hooks cannot run on Windows without flashing a
   * console, so ask which chat this pane's process has open: Grok's own
   * registry says, and a Codex rollout is matched to the Enter at
   * `enteredAt` by folder and time. That also follows `/new`. `last` is the
   * final look after that Enter.
   */
  async function captureSession(paneId: string, enteredAt: number, last: boolean) {
    const pane = findPane(paneId);
    if (!pane?.agentId || !pane.resumeAgent) return;
    const agent = get().agents.find((entry) => entry.id === pane.agentId);
    const store = agent?.session?.store;
    const peers = store === "codex" ? codexPeers(get().projects, paneId, get().closed) : null;
    if (!agent || (store !== "grok" && !peers)) return;
    if (peers) {
      const rivals = peers.rivals.map((id) => ({
        paneId: id,
        submits: submits.since(id, enteredAt - SUBMITS_KEPT_MS),
      }));
      const capture = await backend
        .codexPaneSession(paneId, pane.accountId, { ...peers, rivals }, enteredAt)
        .catch(() => null);
      const now = findPane(paneId);
      if (!capture || now?.agentId !== agent.id) return;
      if (capture.kind === "bind") {
        get().bindSession(paneId, capture.id);
      } else if (last && now.sessionReady && now.sessionId === peers.linked) {
        // Its conversation is no longer the one it is in, and which one it
        // is in can't be told: the next launch starts fresh rather than
        // resume the wrong one, and no trail or hand-off reads the old one.
        patchPane(paneId, (current) => ({ ...current, sessionReady: false }), true);
      }
      return;
    }
    const sessionId = await backend.grokPaneSession(paneId, pane.accountId).catch(() => null);
    if (sessionId && findPane(paneId)?.agentId === agent.id) {
      get().bindSession(paneId, sessionId);
    }
  }

  function armActivity(paneId: string) {
    if (!activity.has(paneId)) activity.set(paneId, new AgentRuntime());
    set((state) => {
      const doneAt = { ...state.doneAt };
      delete doneAt[paneId];
      return { status: { ...state.status, [paneId]: "idle" }, doneAt };
    });
  }

  function finishRunningAgent(paneId: string, pane: Pane) {
    const state = get();
    const live = Boolean(pane.agentId && pane.resumeAgent);
    if (
      live &&
      !(paneId in state.closing) &&
      !(paneId in state.exited) &&
      !state.hostLost
    ) {
      const project = state.projects.find((item) => deckOfPane(item, paneId));
      notifyAgent(
        paneAlert(pane, project?.name ?? "", "exited", state.restoreStatus === "restoring"),
      );
    }
    if (!live && !pane.agentHome) return;

    acknowledge(paneId);
    set((current) => ({ status: { ...current.status, [paneId]: "idle" } }));

    if (!pane.agentHome) {
      patchPane(paneId, (current) => ({ ...current, resumeAgent: false }), true);
      return;
    }
    const home = pane.agentHome;
    const running = state.agents.find((entry) => entry.id === pane.agentId) ?? null;
    const title =
      pane.titleLocked || !isGenericLabel(pane.title, running) ? pane.title : home.title;
    const sessionId = home.sessionId && isSessionId(home.sessionId) ? home.sessionId : null;
    patchPane(
      paneId,
      (current) => {
        const { agentHome: _home, ...rest } = current;
        return {
          ...rest,
          agentId: home.agentId,
          accountId: home.accountId,
          resumeAgent: false,
          sessionId,
          sessionReady: sessionId !== null && home.sessionReady,
          title,
        };
      },
      true,
    );
  }

  return {
    ready: false,
    persistError: null,
    agents: [],
    accounts: [],
    projects: [],
    workspaces: [],
    sidebar: [],
    activeProjectId: null,
    status: {},
    exited: {},
    closing: {},
    generations: {},
    agentSettings: { open: false, agentId: null },
    launcher: false,
    doneAt: {},
    turnStart: {},
    quietSince: {},
    followUps: {},
    trail: {},
    keybindings: {},
    settings: DEFAULT_SETTINGS,
    switcher: false,
    menubar: "",
    islandNudge: 0,
    renaming: null,
    restoreStatus: "idle",
    restoreLeft: 0,
    restorePanes: {},
    hostLost: false,
    vpn: emptyVpn(DEFAULT_VPN),
    screens: [],
    mainBounds: undefined,
    arrangements: {},
    windowFocus: null,
    spawned: {},
    board: null,
    closed: [],
    launchParked: [],
    ...agentLogSlice(set),

    async flushPersist() {
      await persist(true);
      await saves.drain();
    },

    async init() {
      restoreSettled.clear();
      activity.clear();
      // A debounce from the previous session must not land during this load.
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      vpnOp += 1;
      vpnConnecting = false;
      vpnRevision += 1;
      const existing = countPanes(get().projects);
      set({
        restoreStatus: existing > 0 ? "restoring" : "idle",
        restoreLeft: 0,
        ready: false,
        hostLost: false,
        status: {},
        doneAt: {},
        turnStart: {},
        quietSince: {},
      });

      let agents: Agent[] = [];
      let saved: PersistedState | null = null;
      try {
        agents = await backend.detectAgents().catch(() => [] as Agent[]);
        saved = await backend.loadState();
      } catch {
        set({
          agents,
          accounts: [],
          projects: [],
          workspaces: [],
          sidebar: [],
          activeProjectId: null,
          vpn: { ...emptyVpn(DEFAULT_VPN), spawnAllowed: true, phase: "idle" },
          ready: true,
          restoreStatus: "failed",
          restoreLeft: 0,
          restorePanes: {},
          status: {},
          exited: {},
        });
        return;
      }

      const document = saved as unknown as Record<string, unknown> | null;
      const loaded = normalizeProjects(
        document && isDocumentVersion(document.version)
          ? ((document.projects as Project[]) ?? [])
          : migrate(document),
      );
      const projectIds = new Set(loaded.map((project) => project.id));
      const workspaces = normalizeWorkspaces(document?.workspaces, projectIds);
      const sidebar = repairSidebar(loaded, workspaces, document?.sidebar);
      const accounts = readAccounts(document);
      const vpnSettings = readVpn(document);
      // Before anything renders a label or a key reaches a terminal.
      const keybindings = readKeybindingOverrides(document?.keybindings);
      setKeybindingOverrides(keybindings);

      const wanted = document?.activeProjectId as string | null | undefined;
      const activeProjectId =
        wanted && loaded.some((project) => project.id === wanted)
          ? wanted
          : (loaded[0]?.id ?? null);
      // A project nobody has opened for two weeks is left asleep rather than
      // resumed blindly. One on screen when Keel quit never is.
      const launch = atLaunch(loaded, {
        now: Date.now(),
        activeProjectId,
        onScreen: new Set(readScreens(document?.screens, loaded).map((screen) => screen.projectId)),
      });
      const projects = launch.projects;

      const restorePanes = paneIdsOf(projects);
      const paneCount = Object.keys(restorePanes).length;
      // Screens open once the main window knows which monitors are attached;
      // see `startScreenHost`. A parked project's decks stay home.
      const screens = readScreens(document?.screens, awakeProjects(projects));
      set({
        agents,
        accounts,
        projects,
        workspaces,
        sidebar,
        activeProjectId,
        screens,
        mainBounds: readBounds(document?.mainBounds),
        board: readBoard(document?.board),
        arrangements: readArrangements(document?.arrangements, projects),
        closed: readClosed(document?.closed, projectIds),
        ready: true,
        restoreStatus: paneCount > 0 ? "restoring" : "idle",
        restoreLeft: paneCount,
        restorePanes,
        status: {},
        exited: {},
        vpn: emptyVpn(vpnSettings),
        keybindings,
        launchParked: launch.parked,
        settings: resolveSettings(document?.settings),
      });
      persist(true);
      if (vpnSettings.autoConnect) {
        void get().connectVpn(vpnSettings.profileId);
      } else {
        void get().refreshVpn();
      }

      // Each pane settles after its actual spawn attempt. VPN startup can take
      // longer than eight seconds; a timer must not report those panes restored.
    },

    async retryRestore() {
      await get().init();
    },

    resetLayout() {
      const { projects } = get();
      for (const project of projects) {
        for (const deck of project.decks) {
          for (const paneId of Object.keys(deck.panes)) {
            void killPty(paneId).catch(() => {});
            activity.delete(paneId);
            shellSpawn.delete(paneId);
          }
        }
      }
      set({
        projects: [],
        workspaces: [],
        sidebar: [],
        activeProjectId: null,
        status: {},
        exited: {},
        restoreStatus: "idle",
        doneAt: {},
        turnStart: {},
        quietSince: {},
        restoreLeft: 0,
        restorePanes: {},
        closed: [],
        ready: true,
      });
      persist();
    },

    settleRestore(paneId, ok) {
      if (!ok) get().notePaneExit(paneId);

      const state = get();
      if (state.restoreStatus !== "restoring") return;
      // A pane opened after startup is a new chat, not part of power-up restore.
      if (!(paneId in state.restorePanes)) return;
      if (restoreSettled.has(paneId)) return;
      restoreSettled.add(paneId);

      const left = Math.max(0, state.restoreLeft - 1);
      const anyDead = !ok || Object.keys(get().exited).length > 0;

      set({
        restoreLeft: left,
        restoreStatus: left === 0 ? (anyDead ? "partial" : "idle") : "restoring",
      });
    },

    noteSpawnFail(paneId) {
      get().settleRestore(paneId, false);
    },

    noteSpawned(paneId, record) {
      set((state) => ({ spawned: { ...state.spawned, [paneId]: record } }));
    },

    noteHostLost() {
      if (get().hostLost) return;
      for (const entry of activity.values()) entry.resize();
      set({ hostLost: true });
    },

    clearHostLost() {
      set({ hostLost: false });
    },

    async refreshAgents() {
      set({ agents: await backend.detectAgents().catch(() => []) });
    },

    addAccount(agentId, name) {
      const clean = name.trim();
      if (!clean) return null;
      const existing = get().accounts.find(
        (account) =>
          account.agentId === agentId &&
          account.name.toLocaleLowerCase() === clean.toLocaleLowerCase(),
      );
      if (existing) return existing.id;

      const id = makeId("acct");
      set((state) => ({
        accounts: [...state.accounts, { id, agentId, name: clean }],
      }));
      persist();
      return id;
    },

    setPaneAccount(projectId, paneId, accountId) {
      const project = get().projects.find((item) => item.id === projectId);
      const deck = project ? deckOfPane(project, paneId) : null;
      const pane = deck?.panes[paneId];
      if (!project || !deck || !pane) return;
      if (accountId) {
        const account = get().accounts.find((item) => item.id === accountId);
        if (!account || account.agentId !== pane.agentId) return;
      }
      updateDeck(projectId, deck.id, (current) => {
        const currentPane = current.panes[paneId];
        if (!currentPane) return current;
        return {
          ...current,
          panes: {
            ...current.panes,
            [paneId]: {
              ...currentPane,
              accountId,
              // A different login has its own session store.
              ...unboundSession(),
            },
          },
        };
      });
    },

    renameAccount(accountId, name) {
      const clean = name.trim();
      if (!clean) return;
      set((state) => ({
        accounts: state.accounts.map((account) =>
          account.id === accountId ? { ...account, name: clean } : account,
        ),
      }));
      persist();
    },

    setDefaultAccount(agentId, accountId) {
      set((state) => ({
        accounts: state.accounts.map((account) => {
          if (account.agentId !== agentId) return account;
          const { isDefault: _previous, ...rest } = account;
          return account.id === accountId ? { ...rest, isDefault: true } : rest;
        }),
      }));
      persist();
    },

    removeAccount(accountId) {
      const affected: string[] = [];
      set((state) => ({
        accounts: state.accounts.filter((account) => account.id !== accountId),
        projects: state.projects.map((project) => ({
          ...project,
          decks: project.decks.map((deck) => {
            let touched = false;
            const panes = Object.fromEntries(
              Object.entries(deck.panes).map(([id, pane]) => {
                if (pane.accountId !== accountId) return [id, pane];
                touched = true;
                affected.push(id);
                return [
                  id,
                  {
                    ...pane,
                    accountId: null,
                    ...unboundSession(),
                  },
                ];
              }),
            );
            return touched ? { ...deck, panes } : deck;
          }),
        })),
      }));
      persist();
      // Those agents are still signed in with a profile that no longer exists;
      // start them again on the default login so the header tells the truth.
      for (const paneId of affected) get().restartPane(paneId);
    },

    async saveAgents(agents) {
      const detected = await backend.saveAgentCatalogue(agents);
      const known = new Set(detected.map((agent) => agent.id));
      const state = get();
      const accounts = state.accounts.filter((account) =>
        known.has(account.agentId),
      );
      let projectsTouched = false;
      const projects = state.projects.map((project) => {
        let projectTouched = false;
        const decks = project.decks.map((deck) => {
          let touched = false;
          const panes = Object.fromEntries(
            Object.entries(deck.panes).map(([id, pane]) => {
              if (!pane.agentId || known.has(pane.agentId)) return [id, pane];
              touched = true;
              const { agentHome: _home, ...rest } = pane;
              return [
                id,
                {
                  ...rest,
                  agentId: null,
                  accountId: null,
                  resumeAgent: false,
                  ...unboundSession(),
                },
              ];
            }),
          );
          if (touched) projectTouched = true;
          return touched ? { ...deck, panes } : deck;
        });
        if (projectTouched) projectsTouched = true;
        return projectTouched ? { ...project, decks } : project;
      });
      const accountsTouched = accounts.length !== state.accounts.length;
      set({
        agents: detected,
        ...(accountsTouched ? { accounts } : {}),
        ...(projectsTouched ? { projects } : {}),
      });
      if (accountsTouched || projectsTouched) persist();
    },

    restartPane(paneId) {
      const pane = findPane(paneId);
      if (!pane || pane.editor) return;
      activity.delete(paneId);
      acknowledge(paneId);
      set((state) => ({ status: { ...state.status, [paneId]: "idle" } }));
      if (pane?.agentId && !pane.resumeAgent) {
        patchPane(paneId, (current) => ({ ...current, resumeAgent: true }), true);
      }
      set((state) => ({
        generations: {
          ...state.generations,
          [paneId]: (state.generations[paneId] ?? 0) + 1,
        },
      }));
    },

    setPaneMuted(paneId, muted) {
      patchPane(paneId, (pane) => {
        if (muted) return pane.muted === true ? pane : { ...pane, muted: true };
        if (pane.muted !== true) return pane;
        const { muted: _drop, ...rest } = pane;
        return rest;
      });
    },

    notePaneCwd(paneId, dir) {
      const pane = findPane(paneId);
      if (!pane || pane.editor) return;
      const project = get().projects.find((item) => deckOfPane(item, paneId));
      if (!project || !pathWithin(dir, project.path)) return;
      // Prompts redraw constantly; a folder that did not change is not news.
      if (pane.cwd === dir) return;
      patchPane(paneId, (current) => ({ ...current, cwd: dir }));
    },

    releaseAgent(paneId, generation, processId) {
      get().noteRunningAgent(paneId, generation, null, processId);
    },

    noteRunningAgent(paneId, generation, agentId, processId) {
      if (generation !== undefined && (get().generations[paneId] ?? 0) !== generation) return;
      const pane = findPane(paneId);
      if (!pane || pane.editor || paneId in get().exited || paneId in get().closing) return;
      const nextId = agentId?.trim() ? agentId.trim() : null;
      let runtime = activity.get(paneId);
      if (!runtime) {
        runtime = new AgentRuntime();
        activity.set(paneId, runtime);
      }
      if (!nextId) {
        if (!runtime.endProcess(processId)) return;
        finishRunningAgent(paneId, pane);
        return;
      }
      const hadOwner = runtime.hasOwner;
      const revision = runtime.processRevision;
      if (!runtime.observeProcess(nextId, processId)) return;
      // Already this live CLI. Keep the detector and conversation underneath
      // a running turn; its hook will supply any new conversation identity.
      if (pane.agentId === nextId && pane.resumeAgent) {
        if (hadOwner && revision !== runtime.processRevision) {
          patchPane(paneId, (current) => ({ ...current, ...unboundSession() }), true);
          armActivity(paneId);
        }
        return;
      }

      const agents = get().agents;
      const currentAgent = agents.find((entry) => entry.id === pane.agentId) ?? null;
      const nextAgent = agents.find((entry) => entry.id === nextId) ?? null;
      // A shell, or a different agent that had already exited, is what we return to.
      // The same agent typed again keeps its own identity and just starts a new chat.
      const home = pane.agentHome ?? (pane.agentId !== nextId ? atRestHome(pane) : undefined);
      const spawned = shellSpawn.get(paneId);
      const spawnedAccount =
        spawned?.agentId === nextId ? (spawned.accountId ?? null) : null;
      const inherited =
        spawnedAccount &&
        get().accounts.some(
          (account) => account.id === spawnedAccount && account.agentId === nextId,
        )
          ? spawnedAccount
          : null;
      const sameAgent = pane.agentId === nextId;
      const title =
        pane.titleLocked || sameAgent || !isGenericLabel(pane.title, currentAgent)
          ? pane.title
          : (nextAgent?.name ?? pane.title);

      patchPane(
        paneId,
        (current) => ({
          ...current,
          agentId: nextId,
          // Same CLI keeps the profile already on the pane. A different CLI
          // inherits a profile only when this shell was spawned with that
          // agent's own variable; otherwise it is the default login.
          accountId: sameAgent ? current.accountId : inherited,
          resumeAgent: true,
          ...unboundSession(),
          title,
          ...(home ? { agentHome: home } : {}),
        }),
        true,
      );
      armActivity(paneId);
    },

    noteShellSpawn(paneId, agentId, accountId) {
      shellSpawn.set(paneId, { agentId, accountId });
    },

    noteTrail(paneId, trail) {
      if (trail === null) {
        if (!(paneId in get().trail)) return;
        set((state) => {
          const next = { ...state.trail };
          delete next[paneId];
          return { trail: next };
        });
        return;
      }
      set((state) => ({ trail: { ...state.trail, [paneId]: trail } }));
    },

    bindSession(paneId, sessionId) {
      if (!isSessionId(sessionId)) return;
      const pane = findPane(paneId);
      if (!pane) return;
      if (pane.sessionId === sessionId && pane.sessionReady) return;
      patchPane(
        paneId,
        (current) => ({ ...current, sessionId, sessionReady: true }),
        true,
      );
    },

    openAgentSettings(agentId = null) {
      set({ agentSettings: { open: true, agentId } });
    },

    closeAgentSettings() {
      set((state) => ({
        agentSettings: { ...state.agentSettings, open: false },
      }));
    },

    openVpnSettings() {
      set((state) => ({ vpn: { ...state.vpn, dialogOpen: true } }));
      void get().refreshVpn();
    },

    closeVpnSettings() {
      set((state) => ({ vpn: { ...state.vpn, dialogOpen: false } }));
    },

    async refreshVpn() {
      const revision = vpnRevision;
      try {
        const snapshot = await backend.vpnSnapshot();
        if (revision !== vpnRevision) return;
        set((state) => ({
          vpn: {
            ...vpnFromSnapshot(state.vpn, snapshot, state.vpn.spawnAllowed),
            // Discovery may finish before the connection command starts.
            ...(vpnConnecting ? { phase: "connecting" as const, error: null } : {}),
          },
        }));
      } catch {
        /* Discovery failing must not brick the session. */
      }
    },

    async connectVpn(profileId) {
      if (vpnConnecting) return;
      vpnConnecting = true;
      const op = ++vpnOp;
      vpnRevision += 1;
      const chosen = persistedProfileId(profileId ?? get().vpn.profileId);
      set((state) => ({
        vpn: {
          ...state.vpn,
          profileId: chosen ?? state.vpn.profileId,
          phase: "connecting",
          spawnAllowed: false,
          error: null,
        },
      }));
      persist();
      try {
        const snapshot = await backend.vpnConnect(chosen);
        if (op !== vpnOp) return;
        set((state) => {
          const vpn = vpnFromSnapshot(
            {
              ...state.vpn,
              profileId: chosen ?? state.vpn.profileId,
            },
            snapshot,
            true,
          );
          return {
            vpn: {
              ...vpn,
              spawnAllowed: spawnAllowedAfter(vpn.phase),
            },
          };
        });
        persist();
      } catch (error) {
        if (op !== vpnOp) return;
        set((state) => ({
          vpn: {
            ...state.vpn,
            phase: "error",
            spawnAllowed: spawnAllowedAfter("error"),
            error: String(error),
          },
        }));
      } finally {
        if (op === vpnOp) vpnConnecting = false;
        vpnRevision += 1;
      }
    },

    async disconnectVpn() {
      if (vpnConnecting) return;
      const op = ++vpnOp;
      vpnRevision += 1;
      try {
        const snapshot = await backend.vpnDisconnect();
        if (op !== vpnOp) return;
        set((state) => ({
          vpn: vpnFromSnapshot(state.vpn, snapshot, true),
        }));
      } catch (error) {
        if (op !== vpnOp) return;
        set((state) => ({
          vpn: {
            ...state.vpn,
            phase: "error",
            spawnAllowed: true,
            error: String(error),
          },
        }));
      } finally {
        vpnRevision += 1;
      }
    },

    setVpnAutoConnect(autoConnect) {
      set((state) => ({
        vpn: {
          ...state.vpn,
          autoConnect,
          spawnAllowed: spawnAllowedAfter(state.vpn.phase),
        },
      }));
      persist();
      if (autoConnect && get().vpn.phase !== "connected") {
        void get().connectVpn();
      }
    },

    setVpnProfile(profileId) {
      set((state) => ({
        vpn: { ...state.vpn, profileId: persistedProfileId(profileId) },
      }));
      persist();
    },

    setLauncher(open) {
      set({ launcher: open });
    },

    setSwitcher(open) {
      set({ switcher: open });
    },

    setMenubar(value) {
      set({ menubar: value });
    },

    setKeybinding(id, binding, displace = []) {
      let keybindings = withOverride(get().keybindings, id, binding);
      for (const other of displace) {
        if (other !== id) keybindings = withOverride(keybindings, other, null);
      }
      setKeybindingOverrides(keybindings);
      set({ keybindings });
      persist();
    },

    resetKeybinding(id) {
      const keybindings = withoutOverride(get().keybindings, id);
      setKeybindingOverrides(keybindings);
      set({ keybindings });
      persist();
    },

    resetKeybindings() {
      setKeybindingOverrides({});
      set({ keybindings: {} });
      persist();
    },

    changeSettings(patch) {
      const settings = mergeSettings(get().settings, patch);
      if (settings === get().settings) return;
      set({ settings });
      persist();
    },

    jumpToPane(paneId) {
      const project = get().projects.find((item) => deckOfPane(item, paneId));
      const deck = project ? deckOfPane(project, paneId) : null;
      if (!project || !deck) return false;
      acknowledge(paneId);
      const screen = screenOfDeck(get().screens, deck.id);
      if (screen) {
        // It is in a window of its own: go there, and leave the main window be.
        updateDeck(project.id, deck.id, (current) => ({
          ...current,
          focused: paneId,
          zoomed: current.zoomed === paneId ? current.zoomed : null,
        }));
        const label = screenLabel(screen.id);
        void focusWindow(label).catch(() => {});
        void focusPaneIn(label, paneId).catch(() => {});
        return true;
      }
      if (typeof document !== "undefined" && !document.hasFocus()) {
        // Asked from another window — the board, a screen: come forward.
        void focusWindow(MAIN_WINDOW).catch(() => {});
        void focusPaneIn(MAIN_WINDOW, paneId).catch(() => {});
      }
      set({ activeProjectId: project.id });
      updateProject(project.id, (current) => ({
        ...current,
        // Open in the sidebar too, so the row you just went to is on screen.
        collapsed: false,
        activeDeckId: deck.id,
        decks: current.decks.map((item) =>
          item.id === deck.id
            ? {
                ...item,
                focused: paneId,
                // A different pane filling the deck would hide the one you asked for.
                zoomed: item.zoomed === paneId ? item.zoomed : null,
              }
            : item,
        ),
      }));
      return true;
    },

    jumpToNextWaiting() {
      const state = get();
      const next = waitingPanes(
        state.projects,
        state.status,
        state.doneAt,
        lookingAt(state.projects, state.activeProjectId),
      )[0];
      if (!next) {
        set({ islandNudge: state.islandNudge + 1 });
        return null;
      }
      get().jumpToPane(next.paneId);
      return next.paneId;
    },

    startRename(target) {
      set({ renaming: target });
    },

    stopRename() {
      set({ renaming: null });
    },

    renameProject(projectId, name) {
      const clean = name.trim();
      if (!clean) return;
      updateProject(projectId, (project) => ({ ...project, name: clean }));
    },

    renameWorkspace(workspaceId, name) {
      const clean = name.trim();
      if (!clean) return;
      set((state) => ({
        workspaces: renameWorkspaceList(state.workspaces, workspaceId, clean),
      }));
      persist();
    },

    renamePane(projectId, paneId, title) {
      const clean = title.trim();
      if (!clean) return;
      updateDeckOfPane(projectId, paneId, (deck) => {
        const pane = deck.panes[paneId];
        if (!pane) return deck;
        return {
          ...deck,
          panes: {
            ...deck.panes,
            [paneId]: {
              ...pane,
              title: clean,
              titleLocked: true,
            },
          },
        };
      });
    },

    autoTitlePane(paneId, raw, source) {
      const state = get();
      for (const project of state.projects) {
        const deck = deckOfPane(project, paneId);
        const pane = deck?.panes[paneId];
        if (!pane) continue;
        if (pane.titleLocked || !pane.agentId) return;

        const agent =
          state.agents.find((entry) => entry.id === pane.agentId) ?? null;
        const brief =
          source === "prompt"
            ? briefFromPrompt(raw)
            : briefFromOsc(raw, agent);
        if (!brief) return;
        // OSC is often the program name or a path. A prompt is the work; once
        // we have one, later OSC updates would only make the title noisier.
        if (source === "osc" && !isGenericLabel(pane.title, agent)) return;
        if (pane.title === brief) return;

        patchPane(paneId, (current) => ({ ...current, title: brief }));
        return;
      }
    },

    moveProject(projectId, delta) {
      const { workspaces, sidebar } = layoutOf();
      const group = workspaceOf(workspaces, projectId);
      if (group) {
        set({ workspaces: shiftMember(workspaces, group.id, projectId, delta) });
      } else {
        set({
          sidebar: shiftRoot(sidebar, { kind: "project", id: projectId }, delta),
        });
      }
      persist();
    },

    moveWorkspace(workspaceId, delta) {
      const { sidebar } = layoutOf();
      set({
        sidebar: shiftRoot(sidebar, { kind: "workspace", id: workspaceId }, delta),
      });
      persist();
    },

    moveDeck(projectId, deckId, delta) {
      updateProject(projectId, (project) => ({
        ...project,
        decks: shift(project.decks, (deck) => deck.id === deckId, delta),
      }));
    },

    reorderProject(projectId, index) {
      get().placeProjectIn(projectId, { kind: "root", index });
    },

    reorderWorkspace(workspaceId, index) {
      const { sidebar } = layoutOf();
      set({
        sidebar: reorderRoot(sidebar, { kind: "workspace", id: workspaceId }, index),
      });
      persist();
    },

    placeProjectIn(projectId, dest) {
      if (!get().projects.some((project) => project.id === projectId)) return;
      if (dest.kind === "member") {
        const { workspaces } = layoutOf();
        if (!workspaces.some((item) => item.id === dest.workspaceId)) return;
      }
      patchLayout((layout) =>
        placeProject(layout.workspaces, layout.sidebar, projectId, dest),
      );
    },

    reorderDeck(projectId, deckId, index) {
      updateProject(projectId, (project) => ({
        ...project,
        decks: moveTo(project.decks, (deck) => deck.id === deckId, index),
      }));
    },

    placePane(projectId, paneId, deckId, index) {
      const project = get().projects.find((item) => item.id === projectId);
      const from = project ? deckOfPane(project, paneId) : null;
      if (!project || !from) return;
      if (!project.decks.some((deck) => deck.id === deckId)) return;

      if (from.id !== deckId) get().movePaneToDeck(projectId, paneId, deckId);
      updateDeck(projectId, deckId, (deck) => {
        if (!deck.tree) return deck;
        const order = listPanes(deck.tree).filter((id) => id !== paneId);
        order.splice(Math.max(0, Math.min(index, order.length)), 0, paneId);
        return { ...deck, tree: relabelPanes(deck.tree, order) };
      });
    },

    setAllCollapsed(collapsed) {
      set((state) => ({
        projects: state.projects.map((project) => ({ ...project, collapsed })),
        workspaces: state.workspaces.map((workspace) => ({
          ...workspace,
          collapsed,
        })),
      }));
      persist();
    },

    addProject(path, name, workspaceId) {
      const existing = get().projects.find((project) => project.path === path);
      if (existing) {
        if (workspaceId) {
          const { workspaces } = layoutOf();
          const workspace = workspaces.find((item) => item.id === workspaceId);
          if (workspace) {
            get().placeProjectIn(existing.id, {
              kind: "member",
              workspaceId,
              index: workspace.projectIds.length,
            });
          }
        }
        get().selectProject(existing.id);
        return existing;
      }

      const deck = emptyDeck("Deck 1");
      const project: Project = {
        id: makeId("prj"),
        name: name?.trim() || basename(path),
        path,
        decks: [deck],
        activeDeckId: deck.id,
        collapsed: false,
      };
      const { workspaces, sidebar } = layoutOf();
      const dest = workspaceId
        ? workspaces.find((item) => item.id === workspaceId)
        : null;
      const placed = dest
        ? placeProject(workspaces, sidebar, project.id, {
            kind: "member",
            workspaceId: dest.id,
            index: dest.projectIds.length,
          })
        : {
            workspaces,
            sidebar: [...sidebar, { kind: "project" as const, id: project.id }],
          };
      set({
        projects: [...get().projects, project],
        workspaces: dest
          ? rememberWorkspaceProject(placed.workspaces, dest.id, project.id)
          : placed.workspaces,
        sidebar: placed.sidebar,
        activeProjectId: project.id,
      });
      persist();
      return project;
    },

    removeProject(projectId) {
      const project = get().projects.find((item) => item.id === projectId);
      for (const screen of get().screens) {
        if (screen.projectId === projectId) get().closeScreen(screen.id);
      }
      // The terminals only existed inside this project; take them with it.
      for (const deck of project?.decks ?? []) {
        for (const paneId of Object.keys(deck.panes)) {
          get().settleRestore(paneId, true);
          void killPty(paneId).catch(() => {});
          activity.delete(paneId);
          shellSpawn.delete(paneId);
        }
      }
      const { workspaces, sidebar } = layoutOf();
      const group = workspaceOf(workspaces, projectId);
      const neighbour =
        group?.projectIds.find((id) => id !== projectId) ?? null;
      const forgotten = forgetProject(workspaces, sidebar, projectId);
      const projects = get().projects.filter((item) => item.id !== projectId);
      const nextActive =
        get().activeProjectId === projectId
          ? (neighbour && projects.some((item) => item.id === neighbour)
              ? neighbour
              : (projects[0]?.id ?? null))
          : get().activeProjectId;
      set({
        projects,
        workspaces: forgotten.workspaces,
        sidebar: forgotten.sidebar,
        activeProjectId: nextActive,
        // Nothing of it can reopen without the project to reopen into.
        closed: keepProjects(get().closed, new Set(projects.map((item) => item.id))),
      });
      persist();
    },

    selectProject(projectId) {
      // Deliberately one-way: picking a project never unpicks the current one.
      if (!get().projects.some((project) => project.id === projectId)) return;
      const { workspaces } = layoutOf();
      const group = workspaceOf(workspaces, projectId);
      set({
        activeProjectId: projectId,
        workspaces: group
          ? rememberWorkspaceProject(workspaces, group.id, projectId)
          : workspaces,
      });
      persist();
    },

    addWorkspace(projectId) {
      const { workspaces, sidebar } = layoutOf();
      const workspace = emptyWorkspace(
        makeId("wks"),
        nextWorkspaceName(workspaces),
      );
      const after = projectId
        ? rootIndexOfProject(workspaces, sidebar, projectId)
        : get().activeProjectId
          ? rootIndexOfProject(workspaces, sidebar, get().activeProjectId!)
          : sidebar.length - 1;
      const index = after >= 0 ? after + 1 : sidebar.length;
      let next = insertWorkspace(workspaces, sidebar, workspace, index);
      if (projectId && get().projects.some((item) => item.id === projectId)) {
        next = placeProject(next.workspaces, next.sidebar, projectId, {
          kind: "member",
          workspaceId: workspace.id,
          index: 0,
        });
      }
      set({
        workspaces: next.workspaces,
        sidebar: next.sidebar,
      });
      persist();
      get().startRename({
        kind: "workspace",
        id: workspace.id,
        where: "sidebar",
      });
      return workspace.id;
    },

    dissolveWorkspace(workspaceId) {
      patchLayout((layout) =>
        dissolveWorkspaceLayout(layout.workspaces, layout.sidebar, workspaceId),
      );
    },

    selectWorkspace(workspaceId) {
      const { workspaces } = layoutOf();
      const workspace = workspaces.find((item) => item.id === workspaceId);
      if (!workspace) return;
      if (workspace.collapsed) {
        set({
          workspaces: setWorkspaceCollapsed(workspaces, workspaceId, false),
        });
      }
      const member =
        (workspace.activeProjectId &&
        workspace.projectIds.includes(workspace.activeProjectId)
          ? workspace.activeProjectId
          : workspace.projectIds[0]) ?? null;
      if (member) get().selectProject(member);
      else persist();
    },

    toggleWorkspaceCollapsed(workspaceId) {
      const { workspaces } = layoutOf();
      const workspace = workspaces.find((item) => item.id === workspaceId);
      if (!workspace) return;
      set({
        workspaces: setWorkspaceCollapsed(
          workspaces,
          workspaceId,
          !workspace.collapsed,
        ),
      });
      persist();
    },

    toggleCollapsed(projectId) {
      updateProject(projectId, (project) => ({
        ...project,
        collapsed: !project.collapsed,
      }));
    },

    parkProject(projectId) {
      const project = get().projects.find((item) => item.id === projectId);
      if (!project || isParked(project)) return;
      // Its windows of their own come home the way closing them by hand
      // does: a popped-out pane goes back to the deck it came from.
      for (const screen of get().screens) {
        if (screen.projectId === projectId) get().closeScreen(screen.id);
      }
      const ids = terminalIds(get().projects.find((item) => item.id === projectId) ?? project);
      for (const paneId of ids) {
        // A pane still starting at launch no longer holds the restore up.
        get().settleRestore(paneId, true);
        void killPty(paneId).catch(() => {});
        activity.delete(paneId);
        shellSpawn.delete(paneId);
      }
      const gone = new Set(ids);
      const without = <T>(record: Record<string, T>) =>
        Object.fromEntries(Object.entries(record).filter(([id]) => !gone.has(id)));
      set((state) => {
        // What the stopped process still reports belongs to a generation that
        // is over, so it can neither mark the pane exited nor release its
        // agent: the pane wakes as the agent it was.
        const generations = { ...state.generations };
        for (const paneId of ids) generations[paneId] = (generations[paneId] ?? 0) + 1;
        return {
          generations,
          status: without(state.status),
          exited: without(state.exited),
          doneAt: without(state.doneAt),
          turnStart: without(state.turnStart),
          quietSince: without(state.quietSince),
          spawned: without(state.spawned),
          // Out of "restoring N of M" altogether, not counted as restored.
          restorePanes: without(state.restorePanes),
          projects: state.projects.map((item) =>
            item.id === projectId ? { ...item, parked: { at: Date.now() } } : item,
          ),
        };
      });
      persist();
    },

    wakeProject(projectId) {
      const project = get().projects.find((item) => item.id === projectId);
      if (!project || !isParked(project)) return;
      // The supervisor starts every terminal again, each agent on the
      // conversation it had, the way a launch does.
      updateProject(projectId, (current) => {
        const { parked: _parked, ...rest } = current;
        return { ...rest, openedAt: Date.now() };
      });
    },

    noteProjectOpened(projectId, at = Date.now()) {
      const project = get().projects.find((item) => item.id === projectId);
      if (!project) return;
      const last = project.openedAt;
      if (last !== undefined && at >= last && at - last < OPENED_RESOLUTION_MS) return;
      updateProject(projectId, (current) => ({ ...current, openedAt: at }));
    },

    addDeck(projectId, name) {
      const project = get().projects.find((item) => item.id === projectId);
      if (!project) return null;
      const deckId = createDeck(projectId, name?.trim() || `Deck ${project.decks.length + 1}`);
      updateProject(projectId, (current) => ({ ...current, activeDeckId: deckId }));
      return deckId;
    },

    removeDeck(projectId, deckId) {
      if (!get().projects.find((item) => item.id === projectId)?.decks.some((item) => item.id === deckId)) {
        return;
      }
      // Its window closes first, the way closing that window by hand does: a
      // popped-out pane goes back to the deck it came from, still running, and
      // the deck made for the window goes with it. Only what is left is closed,
      // so the deck is read after — a copy from before would close, and list
      // as closed, a terminal that has just gone home.
      const screen = screenOfDeck(get().screens, deckId);
      if (screen) get().closeScreen(screen.id);
      const project = get().projects.find((item) => item.id === projectId);
      const deck = project?.decks.find((item) => item.id === deckId);
      if (!project || !deck) return;

      const kept: Record<string, ClosedPane> = {};
      for (const paneId of listPanes(deck.tree)) {
        const pane = deck.panes[paneId];
        const closed = pane ? closedPaneOf(pane) : null;
        if (closed) kept[paneId] = closed;
      }
      if (Object.keys(kept).length > 0) {
        const tree = listPanes(deck.tree).every((paneId) => paneId in kept)
          ? deck.tree
          : gridOf(Object.keys(kept));
        set((state) => ({
          closed: pushClosed(state.closed, {
            kind: "deck",
            id: `deck:${deckId}`,
            projectId,
            deckId,
            deckName: deck.name,
            closedAt: Date.now(),
            panes: kept,
            tree,
          }),
        }));
      }

      for (const paneId of Object.keys(deck.panes)) {
        get().settleRestore(paneId, true);
        void killPty(paneId).catch(() => {});
        activity.delete(paneId);
        shellSpawn.delete(paneId);
      }

      updateProject(projectId, (current) => {
        // A project always has at least one deck to put terminals on.
        const remaining = current.decks.filter((item) => item.id !== deckId);
        const decks = remaining.length > 0 ? remaining : [emptyDeck("Deck 1")];
        const away = new Set(get().screens.map((item) => item.deckId));
        return {
          ...current,
          decks,
          activeDeckId:
            current.activeDeckId === deckId
              ? ((decks.find((item) => !away.has(item.id)) ?? decks[0])?.id ??
                current.activeDeckId)
              : current.activeDeckId,
        };
      });
    },

    renameDeck(projectId, deckId, name) {
      updateDeck(projectId, deckId, (deck) => ({
        ...deck,
        name: name.trim() || deck.name,
      }));
    },

    selectDeck(projectId, deckId) {
      // A deck in a window of its own is gone to, not pulled into this one.
      const screen = screenOfDeck(get().screens, deckId);
      if (screen) {
        void focusWindow(screenLabel(screen.id)).catch(() => {});
        return;
      }
      updateProject(projectId, (project) =>
        project.decks.some((deck) => deck.id === deckId)
          ? { ...project, activeDeckId: deckId }
          : project,
      );
    },

    movePaneToDeck(projectId, paneId, deckId) {
      const project = get().projects.find((item) => item.id === projectId);
      const from = project ? deckOfPane(project, paneId) : null;
      if (!project || !from || from.id === deckId) return;
      const pane = from.panes[paneId];
      if (!pane) return;

      updateProject(projectId, (current) => ({
        ...current,
        decks: current.decks.map((deck) => {
          if (deck.id === from.id) {
            const panes = { ...deck.panes };
            delete panes[paneId];
            const tree = closeInTree(deck.tree, paneId);
            return {
              ...deck,
              tree,
              panes,
              focused:
                deck.focused === paneId
                  ? (listPanes(tree)[0] ?? null)
                  : deck.focused,
              zoomed: deck.zoomed === paneId ? null : deck.zoomed,
            };
          }
          if (deck.id === deckId) {
            return {
              ...deck,
              // The terminal keeps running; only its rectangle moves.
              tree: gridOf([...listPanes(deck.tree), paneId]),
              panes: { ...deck.panes, [paneId]: pane },
              focused: paneId,
              zoomed: null,
            };
          }
          return deck;
        }),
      }));
    },

    addPane(projectId, spec, placement = {}) {
      const project = get().projects.find((item) => item.id === projectId);
      const deck = targetDeck(project, placement.deck);
      if (!project || !deck) return null;
      // Asking for a terminal in a parked project is asking to work there.
      if (isParked(project)) get().wakeProject(projectId);

      const paneId = makeId("pane");
      const agents = get().agents;
      updateDeck(projectId, deck.id, (current) => {
        const pane: Pane = {
          id: paneId,
          agentId: spec.agentId,
          accountId: accountFor(spec, get().accounts),
          resumeAgent: spec.agentId !== null,
          ...unboundSession(),
          title: spec.title ?? defaultTitle(agents, spec.agentId),
          cwd: spec.cwd ?? null,
        };
        const beside =
          placement.beside ??
          (placement.direction ? current.focused : null);
        const tree = !current.tree
          ? paneLeaf(paneId)
          : beside && listPanes(current.tree).includes(beside)
            ? splitPane(current.tree, beside, placement.direction ?? "row", paneId)
            : gridOf([...listPanes(current.tree), paneId]);
        return {
          ...current,
          tree,
          panes: { ...current.panes, [paneId]: pane },
          focused: paneId,
          zoomed: null,
        };
      });
      return paneId;
    },

    addPanes(projectId, specs, deckId) {
      if (specs.length === 0) return;
      const project = get().projects.find((item) => item.id === projectId);
      const deck = targetDeck(project, deckId);
      if (!project || !deck) return;
      if (isParked(project)) get().wakeProject(projectId);

      const agents = get().agents;
      updateDeck(projectId, deck.id, (current) => {
        const panes = { ...current.panes };
        const ids: string[] = [];
        for (const spec of specs) {
          const paneId = makeId("pane");
          ids.push(paneId);
          panes[paneId] = {
            id: paneId,
            agentId: spec.agentId,
            accountId: accountFor(spec, get().accounts),
            resumeAgent: spec.agentId !== null,
            ...unboundSession(),
            title: spec.title ?? defaultTitle(agents, spec.agentId),
            cwd: spec.cwd ?? null,
          };
        }
        return {
          ...current,
          tree: gridOf([...listPanes(current.tree), ...ids]),
          panes,
          focused: ids[0] ?? current.focused,
          zoomed: null,
        };
      });
    },

    duplicatePane(projectId, paneId, direction) {
      const project = get().projects.find((item) => item.id === projectId);
      const deck = project ? deckOfPane(project, paneId) : null;
      const source = deck?.panes[paneId];
      if (!project || !deck || !source) return;

      // Splitting always lands on the deck the original is on, and the main
      // window follows it there unless that deck is in a window of its own.
      if (project.activeDeckId !== deck.id && !screenOfDeck(get().screens, deck.id)) {
        get().selectDeck(projectId, deck.id);
      }

      // Splitting an editor opens what it is showing a second time beside it.
      if (source.editor) {
        const editor = source.editor;
        const shown =
          editor.tabs.find((tab) => editorRefId(tab) === editor.active) ??
          editor.tabs[0];
        if (!shown) return;
        const copy = makeId("pane");
        updateDeck(projectId, deck.id, (current) => ({
          ...current,
          tree: current.tree
            ? splitPane(current.tree, paneId, direction, copy)
            : paneLeaf(copy),
          panes: {
            ...current.panes,
            [copy]: showTab(blankEditorPane(copy), [shown], editorRefId(shown)),
          },
          focused: copy,
          zoomed: null,
        }));
        return;
      }

      // A terminal split opens the default shell in the folder the pane is in,
      // rather than a second copy of whatever runs there.
      get().addPane(
        projectId,
        { agentId: null, cwd: source.cwd },
        { beside: paneId, direction, deck: deck.id },
      );
    },

    closePane(projectId, paneId) {
      const owner = get().projects.find((item) => item.id === projectId);
      const from = owner ? deckOfPane(owner, paneId) : null;
      const kept = from?.panes[paneId] ? closedPaneOf(from.panes[paneId]) : null;
      if (from && kept) {
        const beside = besideOf(from.tree, paneId);
        set((state) => ({
          closed: pushClosed(state.closed, {
            kind: "pane",
            id: `pane:${paneId}`,
            projectId,
            deckId: from.id,
            deckName: from.name,
            closedAt: Date.now(),
            pane: kept,
            ...(beside ? { beside } : {}),
          }),
        }));
      }
      // Closing a waiting pane cancels its restore obligation.
      get().settleRestore(paneId, true);
      void killPty(paneId).catch(() => {});
      activity.delete(paneId);
      shellSpawn.delete(paneId);
      updateDeckOfPane(projectId, paneId, (deck) => {
        const tree = closeInTree(deck.tree, paneId);
        const panes = { ...deck.panes };
        delete panes[paneId];
        const remaining = listPanes(tree);
        return {
          ...deck,
          tree,
          panes,
          focused:
            deck.focused === paneId ? (remaining[0] ?? null) : deck.focused,
          zoomed: deck.zoomed === paneId ? null : deck.zoomed,
        };
      });
      set((state) => {
        const status = { ...state.status };
        delete status[paneId];
        const exited = { ...state.exited };
        delete exited[paneId];
        return { status, exited };
      });
    },

    dismissPane(projectId, paneId) {
      if (paneId in get().closing) return;
      const project = get().projects.find((item) => item.id === projectId);
      const deck = project ? deckOfPane(project, paneId) : null;
      const shown =
        project !== undefined &&
        deck !== null &&
        (screenOfDeck(get().screens, deck.id) !== null ||
          (get().activeProjectId === projectId && project.activeDeckId === deck.id));
      const onScreen =
        shown && deck !== null && (deck.zoomed === null || deck.zoomed === paneId);
      if (!onScreen) {
        get().closePane(projectId, paneId);
        return;
      }
      set((state) => ({ closing: { ...state.closing, [paneId]: true } }));
      setTimeout(() => {
        set((state) => {
          const closing = { ...state.closing };
          delete closing[paneId];
          return { closing };
        });
        get().closePane(projectId, paneId);
      }, PANE_EXIT_MS);
    },

    reopenClosed(entryId) {
      const state = get();
      const entry = entryId
        ? state.closed.find((item) => item.id === entryId)
        : state.closed[0];
      if (!entry) return null;
      set({ closed: state.closed.filter((item) => item !== entry) });
      persist();
      const target = restoreTarget(entry, state.projects);
      const project = state.projects.find((item) => item.id === target?.projectId);
      if (!target || !project) return null;
      const accountIds = new Set(state.accounts.map((account) => account.id));

      if (entry.kind === "pane") {
        const deck = targetDeck(project, target.deckId ?? undefined);
        if (!deck) return null;
        const paneId = makeId("pane");
        updateDeck(project.id, deck.id, (current) => ({
          ...current,
          tree: placeReopened(current.tree, paneId, entry.beside),
          panes: { ...current.panes, [paneId]: paneFromClosed(entry.pane, paneId, accountIds) },
          focused: paneId,
          zoomed: null,
        }));
        get().jumpToPane(paneId);
        return { projectId: project.id, deckId: deck.id, paneIds: [paneId], fresh: freshAgents(entry) };
      }

      // A deck comes back whole, as a new deck with its old name and layout.
      const ids = new Map(Object.keys(entry.panes).map((old) => [old, makeId("pane")]));
      const panes: Record<string, Pane> = {};
      for (const [old, closed] of Object.entries(entry.panes)) {
        const paneId = ids.get(old)!;
        panes[paneId] = paneFromClosed(closed, paneId, accountIds);
      }
      const tree = renameLeaves(entry.tree, ids) ?? gridOf([...ids.values()]);
      const paneIds = listPanes(tree);
      const deckId = createDeck(project.id, entry.deckName);
      updateDeck(project.id, deckId, (current) => ({
        ...current,
        tree,
        panes,
        focused: paneIds[0] ?? null,
      }));
      if (paneIds[0]) get().jumpToPane(paneIds[0]);
      return { projectId: project.id, deckId, paneIds, fresh: freshAgents(entry) };
    },

    openInEditor(projectId, ref) {
      const project = get().projects.find((item) => item.id === projectId);
      const deck = activeDeck(project);
      if (!project || !deck) return;
      const id = editorRefId(ref);
      const editors = listPanes(deck.tree).filter(
        (paneId) => deck.panes[paneId]?.editor,
      );
      const holding = editors.find((paneId) =>
        deck.panes[paneId]?.editor?.tabs.some((tab) => editorRefId(tab) === id),
      );
      const focusedEditor =
        deck.focused && editors.includes(deck.focused) ? deck.focused : null;
      const target = holding ?? focusedEditor ?? editors[0] ?? null;

      if (target) {
        updateDeck(projectId, deck.id, (current) => {
          const pane = current.panes[target];
          if (!pane) return current;
          const tabs = pane.editor?.tabs ?? [];
          const next = tabs.some((tab) => editorRefId(tab) === id)
            ? tabs
            : [...tabs, ref];
          return {
            ...current,
            panes: { ...current.panes, [target]: showTab(pane, next, id) },
            focused: target,
            // Another pane filling the deck would hide the file you asked for.
            zoomed: current.zoomed === target ? target : null,
          };
        });
        return;
      }

      const paneId = makeId("pane");
      updateDeck(projectId, deck.id, (current) => ({
        ...current,
        tree: dockAtEdge(current.tree, paneId),
        panes: {
          ...current.panes,
          [paneId]: showTab(blankEditorPane(paneId), [ref], id),
        },
        focused: paneId,
        zoomed: null,
      }));
    },

    selectEditorTab(projectId, paneId, tabId) {
      updateDeckOfPane(projectId, paneId, (deck) => {
        const pane = deck.panes[paneId];
        if (!pane?.editor) return deck;
        return {
          ...deck,
          panes: {
            ...deck.panes,
            [paneId]: showTab(pane, pane.editor.tabs, tabId),
          },
          focused: paneId,
        };
      });
    },

    closeEditorTab(projectId, paneId, tabId) {
      const project = get().projects.find((item) => item.id === projectId);
      const pane = project ? deckOfPane(project, paneId)?.panes[paneId] : null;
      const editor = pane?.editor;
      if (!editor) return;
      const index = editor.tabs.findIndex((tab) => editorRefId(tab) === tabId);
      if (index < 0) return;
      const rest = editor.tabs.filter((_, at) => at !== index);
      if (rest.length === 0) {
        get().dismissPane(projectId, paneId);
        return;
      }
      // Closing the tab you are on shows its neighbour, the way browsers do.
      const neighbour = rest[Math.min(index, rest.length - 1)] ?? rest[0];
      if (!neighbour) {
        get().dismissPane(projectId, paneId);
        return;
      }
      const active =
        editor.active === tabId ? editorRefId(neighbour) : editor.active;
      updateDeckOfPane(projectId, paneId, (deck) => {
        const currentPane = deck.panes[paneId];
        if (!currentPane) return deck;
        return {
          ...deck,
          panes: {
            ...deck.panes,
            [paneId]: showTab(currentPane, rest, active),
          },
        };
      });
    },

    rewriteEditorTabs(projectPath, change) {
      const emptied: { projectId: string; paneId: string }[] = [];
      let touched = false;
      const projects = get().projects.map((project) => {
        if (project.path !== projectPath) return project;
        let projectTouched = false;
        const decks = project.decks.map((deck) => {
          let panes: Record<string, Pane> | null = null;
          for (const [paneId, pane] of Object.entries(deck.panes)) {
            if (!pane.editor) continue;
            const renamed = new Map<string, string>();
            let changed = false;
            const tabs = pane.editor.tabs.flatMap((tab) => {
              const next = change(tab);
              if (next === tab) return [tab];
              changed = true;
              if (!next) return [];
              renamed.set(editorRefId(tab), editorRefId(next));
              return [next];
            });
            if (!changed) continue;
            // Two tabs that now name the same file are one tab.
            const unique = tabs.filter(
              (tab, at) =>
                tabs.findIndex((other) => editorRefId(other) === editorRefId(tab)) === at,
            );
            const active = pane.editor.active
              ? (renamed.get(pane.editor.active) ?? pane.editor.active)
              : null;
            panes ??= { ...deck.panes };
            panes[paneId] = showTab(pane, unique, active);
            if (unique.length === 0) emptied.push({ projectId: project.id, paneId });
          }
          if (!panes) return deck;
          projectTouched = true;
          return { ...deck, panes };
        });
        if (!projectTouched) return project;
        touched = true;
        return { ...project, decks };
      });
      if (!touched) return;
      set({ projects });
      persist();
      for (const { projectId, paneId } of emptied) {
        get().dismissPane(projectId, paneId);
      }
    },

    focusPane(projectId, paneId) {
      const project = get().projects.find((item) => item.id === projectId);
      const deck = project ? deckOfPane(project, paneId) : null;
      if (!project || !deck) return;
      acknowledge(paneId);
      // As in `jumpToPane`: a different pane filling the deck would hide the
      // one now taking the keys, so fullscreen ends.
      const hidden = deck.zoomed !== null && deck.zoomed !== paneId;
      if (screenOfDeck(get().screens, deck.id)) {
        // Its own window shows it already; the main window stays where it is.
        if (deck.focused !== paneId || hidden) {
          updateDeck(projectId, deck.id, (current) => ({
            ...current,
            focused: paneId,
            zoomed: hidden ? null : current.zoomed,
          }));
        }
        return;
      }
      if (deck.focused === paneId && project.activeDeckId === deck.id && !hidden) return;

      // Reaching for a terminal brings its deck forward with it.
      updateProject(projectId, (current) => ({
        ...current,
        activeDeckId: deck.id,
        decks: current.decks.map((item) =>
          item.id === deck.id
            ? { ...item, focused: paneId, zoomed: hidden ? null : item.zoomed }
            : item,
        ),
      }));
    },

    cyclePane(projectId, step, deckId) {
      const project = get().projects.find((item) => item.id === projectId);
      const saved = targetDeck(project, deckId);
      // Over the panes on screen: a parked deck's editors alone.
      const deck = project && saved ? drawnDeck(project, saved) : null;
      if (!project || !deck?.focused) return;
      const next = neighbourPane(deck.tree, deck.focused, step);
      if (!next) return;
      // Fullscreen moves with the focus. Focusing a pane hidden behind the
      // fullscreen one left keys going to the pane you could see while
      // Ctrl+W closed the one you could not.
      if (deck.zoomed) {
        updateDeck(projectId, deck.id, (current) => ({ ...current, zoomed: next }));
      }
      get().focusPane(projectId, next);
    },

    focusPaneToward(projectId, direction, deckId) {
      const project = get().projects.find((item) => item.id === projectId);
      const saved = targetDeck(project, deckId);
      // By where panes sit on screen: a parked deck's editors among themselves.
      const deck = project && saved ? drawnDeck(project, saved) : null;
      if (!project || !deck?.focused) return;
      const next = paneToward(deck.tree, deck.focused, direction);
      if (!next) return;
      if (deck.zoomed) {
        // One pane fills the deck: the pane that way fills it instead.
        acknowledge(next);
        updateDeck(projectId, deck.id, (current) => ({ ...current, focused: next, zoomed: next }));
        return;
      }
      get().focusPane(projectId, next);
    },

    movePane(projectId, paneId, direction) {
      updateDeckOfPane(projectId, paneId, (deck) =>
        deck.tree
          ? { ...deck, tree: moveInTree(deck.tree, paneId, direction) }
          : deck,
      );
    },

    dropPane(projectId, paneId, targetId, zone) {
      updateDeckOfPane(projectId, paneId, (deck) => {
        if (!deck.tree) return deck;
        const tree =
          zone === "center"
            ? swapPanes(deck.tree, paneId, targetId)
            : dockPane(deck.tree, paneId, targetId, zone);
        return { ...deck, tree, focused: paneId, zoomed: null };
      });
    },

    resizeSplit(projectId, deckId, splitId, seam, delta) {
      updateDeck(projectId, deckId, (deck) =>
        deck.tree
          ? { ...deck, tree: resizeSplit(deck.tree, splitId, seam, delta) }
          : deck,
      );
    },

    balanceLayout(projectId, deckId) {
      const project = get().projects.find((item) => item.id === projectId);
      const deck = targetDeck(project, deckId);
      if (!deck) return;
      // A parked deck draws its editors alone: even those out, and leave the
      // hidden terminals' layout as it will come back on waking.
      const parked = isParked(project);
      updateDeck(projectId, deck.id, (current) =>
        !current.tree
          ? current
          : {
              ...current,
              tree: parked
                ? balanceKept(current.tree, (paneId) => Boolean(current.panes[paneId]?.editor))
                : balance(current.tree),
            },
      );
    },

    toggleZoom(projectId, paneId) {
      updateDeckOfPane(projectId, paneId, (deck) => ({
        ...deck,
        zoomed: deck.zoomed === paneId ? null : paneId,
        focused: paneId,
      }));
    },

    openScreen(projectId, deckId, placement = {}, returnTo) {
      const state = get();
      const existing = screenOfDeck(state.screens, deckId);
      if (existing) {
        void openScreenWindow(existing.id, placement).catch(() => {});
        return;
      }
      const project = state.projects.find((item) => item.id === projectId);
      // A parked deck has nothing running to show in a window of its own.
      if (!project?.decks.some((deck) => deck.id === deckId) || isParked(project)) return;
      const screen: Screen = {
        id: makeId("scr"),
        projectId,
        deckId,
        bounds: placement.bounds,
        ...(placement.onTop ? { onTop: true } : {}),
        ...(returnTo ? { returnTo } : {}),
      };
      const home = deckAfterLeaving(project, state.screens, deckId);
      set({ screens: [...state.screens, screen] });
      if (home && home !== project.activeDeckId) {
        updateProject(projectId, (current) => ({ ...current, activeDeckId: home }));
      } else {
        persist();
      }
      void openScreenWindow(screen.id, placement).catch(() => {
        get().noteScreenClosed(screen.id);
      });
    },

    closeScreen(screenId) {
      if (forgetScreen(screenId) === null) return;
      void closeScreenWindow(screenId).catch(() => {});
    },

    noteScreenClosed(screenId) {
      forgetScreen(screenId);
    },

    showOnScreen(screenId, deckId) {
      const state = get();
      const screen = state.screens.find((item) => item.id === screenId);
      const project = state.projects.find((item) => item.decks.some((deck) => deck.id === deckId));
      // As in `openScreen`: a parked deck has nothing running to show there.
      if (!screen || !project || screen.deckId === deckId || isParked(project)) return;
      const elsewhere = screenOfDeck(state.screens, deckId);
      if (elsewhere) {
        void focusWindow(screenLabel(elsewhere.id)).catch(() => {});
        return;
      }
      const others = state.screens.filter((item) => item.id !== screenId);
      const home = deckAfterLeaving(project, others, deckId);
      set({
        screens: state.screens.map((item) => {
          if (item.id !== screenId) return item;
          // Showing another deck, it is a window like any other now: the deck
          // it was popped out on stays a deck.
          const { returnTo: _returnTo, ...rest } = item;
          return { ...rest, projectId: project.id, deckId };
        }),
      });
      if (home && home !== project.activeDeckId) {
        updateProject(project.id, (current) => ({ ...current, activeDeckId: home }));
      } else {
        persist();
      }
    },

    bringDeckHome(deckId) {
      const screen = screenOfDeck(get().screens, deckId);
      if (!screen) return;
      const landed = forgetScreen(screen.id) ?? deckId;
      void closeScreenWindow(screen.id).catch(() => {});
      const project = get().projects.find((item) => item.id === screen.projectId);
      if (!project?.decks.some((deck) => deck.id === landed)) return;
      set({ activeProjectId: project.id });
      updateProject(project.id, (current) => ({ ...current, activeDeckId: landed }));
      void focusWindow(MAIN_WINDOW).catch(() => {});
    },

    arrangeScreens(arrangement) {
      const listed = new Set(
        readScreens(arrangement.screens, get().projects).map((screen) => screen.id),
      );
      for (const screen of get().screens) {
        if (listed.has(screen.id)) continue;
        // Gone the way closing it by hand goes: a popped-out pane back to the
        // deck it came from, rather than left on a deck made for a window.
        forgetScreen(screen.id);
        void closeScreenWindow(screen.id).catch(() => {});
      }
      // Read again: sending panes home may have removed a deck it named. A
      // parked project's decks stay home.
      const wanted = readScreens(arrangement.screens, awakeProjects(get().projects));
      set({ screens: wanted });
      for (const project of get().projects) {
        const home = mainDeckOf(project, wanted);
        if (home && home.id !== project.activeDeckId) {
          updateProject(project.id, (current) => ({ ...current, activeDeckId: home.id }));
        }
      }
      persist();
      for (const screen of wanted) {
        void openScreenWindow(screen.id, { bounds: screen.bounds, onTop: screen.onTop ?? false }).catch(() => {
          get().noteScreenClosed(screen.id);
        });
      }
    },

    rememberArrangements(arrangements) {
      set({ arrangements });
      persist();
    },

    noteWindowBounds(label, bounds) {
      if (label === MAIN_WINDOW) {
        set({ mainBounds: bounds });
        persist();
        return;
      }
      if (label === BOARD_WINDOW) {
        const board = get().board;
        if (!board) return;
        set({ board: { ...board, bounds } });
        persist();
        return;
      }
      const screenId = screenIdOf(label);
      if (!screenId || !get().screens.some((screen) => screen.id === screenId)) return;
      set((state) => ({
        screens: state.screens.map((screen) =>
          screen.id === screenId ? { ...screen, bounds } : screen,
        ),
      }));
      persist();
    },

    noteWindowFocus(label, focused, paneId) {
      const current = get().windowFocus;
      if (focused) {
        if (current?.label === label && current.paneId === paneId) return;
        set({ windowFocus: { label, paneId } });
      } else if (current?.label === label) {
        set({ windowFocus: null });
      }
    },

    focusToward(fromLabel, direction) {
      void (async () => {
        const places = await windowBounds();
        const from = places.get(fromLabel);
        if (!from) return;
        const others = [...places]
          .filter(([label]) => label !== fromLabel)
          .map(([label, bounds]) => ({ label, ...bounds }));
        const next = nearestToward(others, from, direction);
        if (next) await focusWindow(next.label);
      })().catch(() => {});
    },

    sendDeckToward(fromLabel, deckId, direction) {
      void (async () => {
        const [monitors, places] = await Promise.all([displays(), windowBounds()]);
        const fromBounds = places.get(fromLabel);
        const from = fromBounds ? displayAt(monitors, fromBounds) : null;
        const target = from ? displayToward(monitors, from, direction) : null;
        if (target) await deckToDisplay(deckId, target, monitors, places);
      })().catch(() => {});
    },

    showDeckOn(deckId, monitor) {
      if (monitor === null) {
        if (screenOfDeck(get().screens, deckId)) {
          get().bringDeckHome(deckId);
        } else {
          const project = get().projects.find((item) => item.decks.some((deck) => deck.id === deckId));
          if (project) {
            get().selectProject(project.id);
            get().selectDeck(project.id, deckId);
          }
        }
        return;
      }
      void (async () => {
        const [monitors, places] = await Promise.all([displays(), windowBounds()]);
        const target = monitors.find((item) => item.name === monitor);
        if (target) await deckToDisplay(deckId, target, monitors, places);
      })().catch(() => {});
    },

    movePaneToNewDeck(projectId, paneId) {
      const project = get().projects.find((item) => item.id === projectId);
      const pane = project ? deckOfPane(project, paneId)?.panes[paneId] : undefined;
      if (!project || !pane) return;
      const deckId = createDeck(projectId, `Deck ${project.decks.length + 1}`);
      get().movePaneToDeck(projectId, paneId, deckId);
      if (!screenOfDeck(get().screens, deckId)) get().selectDeck(projectId, deckId);
    },

    popOutPane(projectId, paneId) {
      const project = get().projects.find((item) => item.id === projectId);
      const pane = project ? deckOfPane(project, paneId)?.panes[paneId] : undefined;
      // A parked pane has nothing running to keep an eye on.
      if (!project || !pane || isParked(project)) return;
      const origin = deckOfPane(project, paneId)!.id;
      const deckId = createDeck(projectId, pane.title || "Popped out");
      get().movePaneToDeck(projectId, paneId, deckId);
      // A small window in the far corner of the window it came from, or of
      // the main monitor's free space when that window is not on screen.
      const width = 760;
      const height = 480;
      const corner = (area: { x: number; y: number; width: number; height: number }) => ({
        x: area.x + Math.max(0, area.width - width - 24),
        y: area.y + Math.max(0, area.height - height - 24),
        width,
        height,
      });
      void Promise.all([windowBounds(), displays()])
        .then(([places, monitors]) => {
          const from = places.get(MAIN_WINDOW);
          const primary = monitors.find((item) => item.primary) ?? monitors[0];
          const area = from && displayAt(monitors, from)
            ? from
            : primary
              ? { x: primary.workX, y: primary.workY, width: primary.workWidth, height: primary.workHeight }
              : null;
          get().openScreen(
            projectId,
            deckId,
            { bounds: area ? corner(area) : undefined, onTop: true },
            origin,
          );
        })
        .catch(() => get().openScreen(projectId, deckId, { onTop: true }, origin));
    },

    setScreenOnTop(screenId, onTop) {
      if (!get().screens.some((screen) => screen.id === screenId)) return;
      set((state) => ({
        screens: state.screens.map((screen) => {
          if (screen.id !== screenId) return screen;
          const { onTop: _was, ...rest } = screen;
          return onTop ? { ...rest, onTop: true } : rest;
        }),
      }));
      persist();
      void setWindowOnTop(screenLabel(screenId), onTop).catch(() => {});
    },

    addTerminalsTo(projectId, deckId) {
      const screen = screenOfDeck(get().screens, deckId);
      if (screen) {
        const label = screenLabel(screen.id);
        void focusWindow(label).catch(() => {});
        void askToAddTerminals(label).catch(() => {});
        return;
      }
      get().selectProject(projectId);
      get().selectDeck(projectId, deckId);
      get().setLauncher(true);
    },

    openBoard() {
      const board = get().board ?? {};
      set({ board });
      persist();
      void openBoardWindow({ bounds: board.bounds, onTop: board.onTop ?? false }).catch(() => {
        get().noteBoardClosed();
      });
    },

    closeBoard() {
      if (!get().board) return;
      set({ board: null });
      persist();
      void closeBoardWindow().catch(() => {});
    },

    noteBoardClosed() {
      if (!get().board) return;
      set({ board: null });
      persist();
    },

    setBoardOnTop(onTop) {
      const board = get().board;
      if (!board) return;
      const { onTop: _was, ...rest } = board;
      set({ board: onTop ? { ...rest, onTop: true } : rest });
      persist();
      void setWindowOnTop(BOARD_WINDOW, onTop).catch(() => {});
    },

    createPaneAccount(projectId, paneId, agentId, name) {
      const accountId = get().addAccount(agentId, name);
      if (!accountId) return;
      get().setPaneAccount(projectId, paneId, accountId);
      get().restartPane(paneId);
    },

    noteAgentEvent(paneId, generation, event) {
      if ((get().generations[paneId] ?? 0) !== generation) return;
      const pane = findPane(paneId);
      if (!pane || pane.editor || paneId in get().exited || paneId in get().closing) return;
      const entry = activity.get(paneId);
      if (!entry) return;
      if (!entry.event(event)) return;
      // A real hook can beat the process watcher. Adopt that CLI once, then keep
      // its detector so a late process-start event cannot erase a fast turn.
      if (pane.agentId !== event.agentId || !pane.resumeAgent) {
        get().noteRunningAgent(paneId, generation, event.agentId);
      }
      get().bindSession(paneId, event.sessionId);
      const identityChanged = pane.agentId !== event.agentId || pane.sessionId !== event.sessionId;
      // A turn that failed is news for you, like a finished one. Neither the
      // failure itself nor tool teardown after it may acknowledge it.
      if ((identityChanged || ["working", "progress", "waiting", "cancelled", "failed", "ended"].includes(event.kind)) &&
        !entry.stoppedOnError) {
        acknowledge(paneId);
      }
    },

    needsAgentScreen(paneId, generation) {
      return (get().generations[paneId] ?? 0) === generation &&
        ((activity.get(paneId)?.needsScreen ?? true) || claudeHttpCheck.wantsScreen(paneId));
    },

    noteOutput(paneId) {
      activity.get(paneId)?.output(performance.now());
    },

    noteScreen(paneId, generation, screen) {
      if ((get().generations[paneId] ?? 0) !== generation) return;
      const pane = findPane(paneId);
      if (!pane?.agentId || !pane.resumeAgent || pane.editor) return;
      const signal = agentSignal(pane.agentId, screen);
      const now = performance.now();
      activity.get(paneId)?.screen(signal, now, screen.lines.join("\n"));
      claudeHttpCheck.screen(paneId, generation, pane.agentId, signal, now);
    },

    noteActivity(paneId, kind, data) {
      if (kind === "spawn") {
        if (!findPane(paneId)) return;
        activity.set(paneId, new AgentRuntime());
        // A fresh process starts with a clean slate: not dead, not done.
        set((state) => {
          const exited = { ...state.exited };
          delete exited[paneId];
          const status = { ...state.status };
          delete status[paneId];
          const doneAt = { ...state.doneAt };
          delete doneAt[paneId];
          return { exited, status, doneAt };
        });
        return;
      }

      if (kind === "resize") {
        activity.get(paneId)?.resize();
        return;
      }

      // Text Keel pastes and then submits itself is not a draft of yours.
      const scripted = typingFor(paneId)?.submit === true;
      const signal = activity.get(paneId)?.input(data ?? "", performance.now(), scripted);
      if (data === "\r" || data === "\r\n") {
        claudeHttpCheck.submit(paneId, performance.now());
        // Grok registers a chat, and Codex writes its rollout, once the first
        // message is sent.
        const enteredAt = Date.now();
        submits.note(paneId, enteredAt);
        for (const delay of [2_000, 10_000]) {
          setTimeout(() => void captureSession(paneId, enteredAt, delay === 10_000), delay);
        }
      }
      if (signal === "report") return;
      acknowledge(paneId);
    },

    notePaneExit(paneId, generation) {
      const pane = findPane(paneId);
      if (!pane || (generation !== undefined &&
        (get().generations[paneId] ?? 0) !== generation) || paneId in get().exited) return;
      const project = get().projects.find((item) => deckOfPane(item, paneId));
      activity.delete(paneId);
      shellSpawn.delete(paneId);
      acknowledge(paneId);
      set((state) => ({
        exited: { ...state.exited, [paneId]: true },
        status: { ...state.status, [paneId]: "idle" },
      }));
      // Process death is not `done`. Tell you only if this was an agent's shell.
      if (pane.agentId && pane.resumeAgent && !pane.editor &&
        !(paneId in get().closing) && !get().hostLost) {
        notifyAgent(
          paneAlert(
            pane,
            project?.name ?? "",
            "exited",
            get().restoreStatus === "restoring",
          ),
        );
      }
    },
  };
});

/** A selected pane behind a dialog or editor does not have terminal focus. */
function watchedTerminal(state: KeelState): string | null {
  if (typeof document === "undefined") return null;
  if (!document.hasFocus()) {
    // Another Keel window may have the keyboard, with one of its terminals.
    const elsewhere = state.windowFocus;
    return elsewhere && elsewhere.label !== MAIN_WINDOW ? elsewhere.paneId : null;
  }
  const paneId = document.activeElement?.closest("[data-terminal-pane]")
    ?.getAttribute("data-terminal-pane");
  return paneId && paneId === lookingAt(state.projects, state.activeProjectId) ? paneId : null;
}

/** Some Keel window has the keyboard: this one, or a screen. */
export function keelFocused(state: KeelState = useKeel.getState()): boolean {
  if (typeof document !== "undefined" && document.hasFocus()) return true;
  return state.windowFocus !== null;
}

/** A number per runtime, so a replacement is never taken for the one before. */
const runtimeNumbers = new WeakMap<AgentRuntime, number>();
let runtimeCount = 0;

/**
 * The agent process in a pane, as a key that changes whenever it is replaced
 * — a restart, a new generation, the CLI exiting and another starting — or
 * `null` when no agent is running there. Queued follow-ups keep it, so they
 * never reach a conversation they were not written for.
 *
 * Running means seen (`agentSeen`), not just saved as an agent pane: a CLI
 * missing from PATH, or one that quit before the process watcher looked,
 * leaves a pane that looks like an idle agent and is a shell, which would run
 * a message line by line.
 */
export function agentOwner(paneId: string): string | null {
  const state = useKeel.getState();
  for (const project of state.projects) {
    const pane = deckOfPane(project, paneId)?.panes[paneId];
    if (!pane) continue;
    const runtime = activity.get(paneId);
    // A parked pane runs nothing, whatever a spawn that landed late set up.
    if (!runtime?.hasOwner || isParked(project) || !runsAgent(pane, paneId in state.exited)) return null;
    let number = runtimeNumbers.get(runtime);
    if (number === undefined) {
      number = ++runtimeCount;
      runtimeNumbers.set(runtime, number);
    }
    return `${state.generations[paneId] ?? 0}:${number}:${runtime.processRevision}:${pane.agentId}`;
  }
  return null;
}

/** How the agent's last turn in a pane ended (`AgentRuntime.lastTurn`). */
export function lastTurnEnd(paneId: string): TurnEnd | null {
  return activity.get(paneId)?.lastTurn ?? null;
}

/**
 * The agent CLI itself has been seen in the pane — its process, or a hook
 * from it — not just the shell it is typed into.
 */
export function agentSeen(paneId: string): boolean {
  return activity.get(paneId)?.hasOwner ?? false;
}

/**
 * When you began the message you have typed into the pane's prompt and not
 * sent, or null with none (`AgentRuntime.draftSince`). Anything Keel types
 * there would be sent along with it.
 */
export function draftSince(paneId: string): number | null {
  return activity.get(paneId)?.draftSince ?? null;
}

/** You said to type anyway: the pane's draft is no longer held for. */
export function forgetDraft(paneId: string): void {
  activity.get(paneId)?.forgetDraft();
}

function paneAlert(
  pane: Pane,
  projectName: string,
  kind: AgentAlertKind,
  restoring: boolean,
): AgentAlert {
  return {
    kind,
    paneId: pane.id,
    title: pane.title,
    projectName,
    muted: pane.muted === true,
    windowFocused: keelFocused(),
    paneFocused: watchedTerminal(useKeel.getState()) === pane.id,
    restoring,
    silentPane: Boolean(pane.editor) || !pane.agentId,
  };
}

function sameTimes(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * Agent status tracking. One timer for the whole app derives every pane's status
 * from live turn evidence, and only writes when something changed. Neither
 * silence nor restored output is a completion event. A rising edge to `done`
 * or `failed`, or a wait that has held, while you are elsewhere also sounds
 * and raises an OS toast (see `agentNotify`).
 */
export function startAttentionTracking(): () => void {
  const waits = new WaitAlerts();
  const timer = setInterval(() => {
    const state = useKeel.getState();
    const next: Record<string, PaneStatus> = {};
    const nextDoneAt: Record<string, number> = {};
    const nextTurn: Record<string, number> = {};
    const nextQuiet: Record<string, number> = {};
    let changed = false;

    const now = Date.now();
    const clock = performance.now();
    // Only actual focus inside this terminal suppresses its completion.
    const watching = watchedTerminal(state);

    // A parked project runs nothing: none of its panes has a status at all.
    for (const project of awakeProjects(state.projects)) {
      for (const deck of project.decks) {
        for (const [paneId, pane] of Object.entries(deck.panes)) {
          const previous = state.status[paneId] ?? "idle";
          const entry = activity.get(paneId);
          let current: PaneStatus = "idle";

          if (
            pane.agentId !== null &&
            pane.resumeAgent &&
            !pane.editor &&
            !state.hostLost &&
            !(paneId in state.closing) &&
            entry &&
            !(paneId in state.exited)
          ) {
            current = entry.status(previous, clock, paneId === watching);
          }

          next[paneId] = current;
          if (current === "done" || current === "waiting" || current === "failed") {
            nextDoneAt[paneId] =
              previous === current ? (state.doneAt[paneId] ?? now) : now;
          }
          const restoring = state.restoreStatus === "restoring";
          if (previous !== "done" && current === "done") {
            notifyAgent(paneAlert(pane, project.name, "done", restoring));
          }
          if (previous !== "failed" && current === "failed") {
            notifyAgent(paneAlert(pane, project.name, "failed", restoring));
          }
          if (waits.observe(paneId, current === "waiting", now, !entry?.usesProtocol)) {
            notifyAgent(paneAlert(pane, project.name, "waiting", restoring));
          }
          const start = nextTurnStart(previous, current, state.turnStart[paneId], now);
          if (start !== undefined) {
            nextTurn[paneId] = start;
            const printed = entry && Number.isFinite(entry.lastOutput)
              ? now - (clock - entry.lastOutput)
              : undefined;
            // Keep the first reading: re-deriving it from two clocks every
            // tick would jitter, and every change is a store write.
            const quiet = quietSince(current, start, printed, now);
            if (quiet !== null) nextQuiet[paneId] = state.quietSince[paneId] ?? quiet;
          }
          if (current !== state.status[paneId]) changed = true;
        }
      }
    }

    for (const paneId of activity.keys()) {
      if (!(paneId in next)) activity.delete(paneId);
    }
    for (const paneId of shellSpawn.keys()) {
      if (!(paneId in next)) shellSpawn.delete(paneId);
    }
    waits.retain(new Set(Object.keys(next)));

    if (
      changed ||
      Object.keys(next).length !== Object.keys(state.status).length ||
      Object.keys(nextDoneAt).length !== Object.keys(state.doneAt).length
    ) {
      useKeel.setState({ status: next, doneAt: nextDoneAt });
    }
    // Written only when a turn starts, ends or goes quiet: never once a tick.
    const turnChanged = !sameTimes(nextTurn, state.turnStart);
    const quietChanged = !sameTimes(nextQuiet, state.quietSince);
    if (turnChanged || quietChanged) {
      useKeel.setState({
        ...(turnChanged ? { turnStart: nextTurn } : {}),
        ...(quietChanged ? { quietSince: nextQuiet } : {}),
      });
    }
  }, 350);

  return () => clearInterval(timer);
}
