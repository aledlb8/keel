/**
 * The app shell: titlebar, two docks, the canvas, status bar.
 *
 * Two bands and a floor. The titlebar and status bar are square, flush to the
 * window edges and separated by hairlines. Everything between them floats on
 * the ground as a rounded object — the projects dock on the left, the files and
 * git dock on the right, every terminal, and the editor when a file is open —
 * and every one of them sits half a gutter inside its slot, so the air between
 * any two neighbours is the same 12px whatever they are.
 *
 * Each dock's width is dragged at the seam in the gutter beside it, the same
 * gesture that resizes two panes against each other, and is remembered with
 * the window rather than with the projects.
 *
 * Every pane's process runs whether or not anything draws it: the supervisor
 * starts them all, and Rust keeps each one's screen and scrollback. The canvas
 * draws the deck on screen and keeps the few before it ready, which is what
 * lets you switch away from six running agents and come back to them still
 * running, scrollback intact.
 *
 * The chrome stays compact. Anything the app wants to *say* lives in a menu or
 * a dialog; the space next to a terminal belongs to the terminal.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { startChimeAudio } from "@/lib/chime";

import { AgentSettingsDialog } from "@/components/AgentSettingsDialog";
import { AssistantDialog } from "@/components/AssistantDialog";
import { Canvas } from "@/components/Canvas";
import { DecksAway } from "@/components/DecksAway";
import { DockSeam, useDockWidth } from "@/components/Dock";
import { focusTerminal, Island } from "@/components/Island";
import { LaunchDialog } from "@/components/LaunchDialog";
import { LoadDialog } from "@/components/LoadDialog";
import { Overview } from "@/components/Overview";
import {
  fromTerminal,
  isPaneMenuKey,
  openPaneMenu,
  paneOfTarget,
  startPaneMenuKey,
} from "@/components/paneMenuKey";
import { ProjectParked } from "@/components/ProjectParked";
import { PreferencesDialog } from "@/components/PreferencesDialog";
import { RestoreChrome } from "@/components/RestoreChrome";
import { ShortcutsDialog } from "@/components/ShortcutsDialog";
import { SteerHost } from "@/components/steer/SteerHost";
import { Inspector } from "@/components/inspector/Inspector";
import { scopedProjectIds, Sidebar } from "@/components/sidebar";
import { StatusBar } from "@/components/StatusBar";
import { TitleTips } from "@/components/TitleTips";
import { Titlebar, type TitlebarActions } from "@/components/Titlebar";
import { VpnDialog } from "@/components/VpnDialog";
import { ZoomHint } from "@/components/ZoomHint";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { AskHost } from "@/components/AskHost";
import {
  chromeKeyGoesToTerminal,
  isAppModalOpen,
  isBrowserChromeKey,
  isLocalKey,
  isShortcutChord,
  isTerminalTarget,
  nativeReloadGuard,
  pausedByOverview,
  radixDialogOpen,
  shouldIgnoreAppShortcut,
  zoomStep,
} from "@/lib/appShortcuts";
import { pickProjectFolder, statePath } from "@/lib/backend";
import { startCloseGuard } from "@/lib/closeGuard";
import { cycleEditorTab } from "@/lib/editorTabs";
import { inFrontOf } from "@/lib/inFront";
import { createHeldKeys, listenForShortcuts, swallowKey } from "@/lib/heldKeys";
import { onHostLost } from "@/lib/invoke";
import { lookingAt } from "@/lib/island";
import {
  bindingFor,
  isEditableTarget,
  matchesBinding,
  matchShortcut,
} from "@/lib/keymap";
import { runsInMain, startMirrorHost } from "@/lib/mirror";
import { startPaneEvents } from "@/lib/paneEvents";
import { asleepView, isParked } from "@/lib/parking";
import { startTrail } from "@/lib/trailFollow";
import { armPassKey, takePassKey } from "@/lib/passKey";
import { startScreenHost } from "@/lib/screenHost";
import { startSupervisor } from "@/lib/supervisor";
import { listPanes } from "@/lib/tree";
import { runsAgent } from "@/lib/terminalKeys";
import { onFocusPaneRequest } from "@/lib/windows";
import { mainDeckOf, MAIN_WINDOW } from "@/lib/screens";
import { pruneRecent } from "@/lib/recentFiles";
import { startWindowFocusTracking } from "@/lib/windowFocus";
import {
  isWatching,
  onWorkspaceChanged,
  reconcileWorkspaceWatches,
} from "@/lib/workspaceWatch";
import { startAgentLog } from "@/state/agentLog";
import { startAssistant, useAssistant } from "@/state/assistant";
import { OPEN_PREFERENCES, stepTerminalFont, toggleQuiet } from "@/state/settings";
import {
  goBack,
  goForward,
  goToDeck,
  goToProject,
  jumpToNextWaiting,
  reopenClosed,
  startRecencyTracking,
} from "@/state/navigation";
import { startPressureWatch } from "@/state/load";
import { startParking } from "@/state/parking";
import { startAgentPriority } from "@/state/priority";
import { startFollowUps } from "@/state/followUps";
import { openBroadcast, openFollowUp } from "@/state/steer";
import {
  deckOfPane,
  startAttentionTracking,
  useKeel,
} from "@/state/store";
import { startTurnCheckpoints } from "@/state/turns";
import { useWorkspace } from "@/state/workspace";

const SIDEBAR_KEY = "keel.sidebar";
const INSPECTOR_KEY = "keel.inspector";
const NATIVE_RELOAD_GUARD = nativeReloadGuard(navigator.userAgent);

/** The keydown came from inside the deck overview. */
function inOverview(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-overview]") !== null;
}

export default function App() {
  const launching = useKeel((state) => state.launcher);
  const setLaunching = useKeel((state) => state.setLauncher);
  const [shortcuts, setShortcuts] = useState(false);
  const shortcutsOpen = useRef(false);
  shortcutsOpen.current = shortcuts;
  const [preferences, setPreferences] = useState(false);
  // A screen's Ctrl+, opens them here, in the window that owns them.
  useEffect(() => runsInMain(OPEN_PREFERENCES, () => setPreferences(true)), []);
  const [overview, setOverview] = useState(false);
  const overviewOpen = useRef(false);
  overviewOpen.current = overview;
  // Expanded or folded to the rail. A view preference, so it lives with the
  // window rather than in the saved projects.
  const [sidebar, setSidebar] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_KEY) !== "collapsed";
    } catch {
      return true;
    }
  });
  // Files and git start folded: the terminals get the room until you ask.
  const [inspector, setInspector] = useState(() => {
    try {
      return localStorage.getItem(INSPECTOR_KEY) === "expanded";
    } catch {
      return false;
    }
  });
  const [sidebarWidth, resizeSidebar] = useDockWidth("left");
  const [inspectorWidth, resizeInspector] = useDockWidth("right");
  // A seam is being dragged, so the docks drop the transition they fold with
  // and follow the cursor in the same frame instead of easing along behind it.
  const [resizing, setResizing] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_KEY, sidebar ? "expanded" : "collapsed");
    } catch {
      // Storage unavailable: the choice just lasts for this session.
    }
  }, [sidebar]);

  useEffect(() => {
    try {
      localStorage.setItem(INSPECTOR_KEY, inspector ? "expanded" : "collapsed");
    } catch {
      // Storage unavailable: the choice just lasts for this session.
    }
  }, [inspector]);

  const ready = useKeel((state) => state.ready);
  const vpnConnected = useKeel((state) => state.vpn.phase === "connected");
  const projects = useKeel((state) => state.projects);
  const agents = useKeel((state) => state.agents);
  const activeProjectId = useKeel((state) => state.activeProjectId);
  const projectPaths = [...new Set(projects.map((item) => item.path))]
    .filter(Boolean)
    .sort()
    .join("\n");
  // Menus, tooltips and hints print the active chords. Re-render the shell when
  // they change so every label follows at once.
  useKeel((state) => state.keybindings);

  useEffect(() => {
    if (!vpnConnected) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      await useKeel.getState().refreshVpn();
      if (!cancelled) timer = setTimeout(refresh, 3_000);
    };
    // The native monitor can close a failed tunnel independently of the UI.
    // Schedule after each response so a slow host never accumulates polls.
    timer = setTimeout(refresh, 3_000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [vpnConnected]);

  useEffect(() => {
    const paths = projectPaths ? projectPaths.split("\n") : [];
    let cancelled = false;
    void reconcileWorkspaceWatches(paths).then(() => {
      if (!cancelled) {
        useWorkspace.getState().setFsWatch(isWatching(useWorkspace.getState().root));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [projectPaths]);

  useEffect(() => () => {
    void reconcileWorkspaceWatches([]);
  }, []);

  useEffect(() => {
    const project = useKeel
      .getState()
      .projects.find((item) => item.id === activeProjectId);
    useWorkspace.getState().setFsWatch(isWatching(project?.path ?? null));
  }, [activeProjectId, projectPaths]);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let alive = true;
    void onWorkspaceChanged((event) => {
      useWorkspace.getState().applyFsChange(event.root, event.rels, event.git);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    const expire = window.setInterval(() => {
      pruneRecent();
      useWorkspace.getState().bumpRecent();
    }, 30_000);
    return () => {
      alive = false;
      stop?.();
      window.clearInterval(expire);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let stopScreens: (() => void) | undefined;
    let stopSupervisor: (() => void) | undefined;
    // Both need the saved state first: which panes to start, which decks go
    // in windows of their own and where.
    void useKeel.getState().init().then(() => {
      if (!alive) return;
      stopSupervisor = startSupervisor();
      stopScreens = startScreenHost();
    });
    const stopMirror = startMirrorHost();
    const stopTracking = startAttentionTracking();
    const stopLog = startAgentLog();
    const stopTurns = startTurnCheckpoints(() => setInspector(true));
    const stopAudio = startChimeAudio();
    const stopFocus = startWindowFocusTracking();
    const stopAssistant = startAssistant();
    const stopFollowUps = startFollowUps();
    const stopPanes = startPaneEvents();
    const stopRecency = startRecencyTracking();
    const stopParking = startParking();
    const stopPriority = startAgentPriority();
    const stopPressure = startPressureWatch();
    const stopPaneMenu = startPaneMenuKey();
    const stopTrail = startTrail();
    // Another window went to one of this window's terminals.
    const stopFocusRequests = onFocusPaneRequest((paneId) => focusTerminal(paneId));
    const stopHost = onHostLost(() => useKeel.getState().noteHostLost());
    const stopClose = startCloseGuard();
    // No browser context menu anywhere: "Reload" and "Inspect" have no business
    // in a desktop app. Every surface with something to offer opens its own.
    const blockNativeMenu = (event: MouseEvent) => event.preventDefault();
    window.addEventListener("contextmenu", blockNativeMenu);
    return () => {
      alive = false;
      stopScreens?.();
      stopSupervisor?.();
      stopMirror();
      stopTracking();
      stopLog();
      stopTurns();
      stopAudio();
      stopFocus();
      stopAssistant();
      stopFollowUps();
      stopPanes();
      stopRecency();
      stopParking();
      stopPriority();
      stopPressure();
      stopPaneMenu();
      stopTrail();
      void stopFocusRequests.then((stop) => stop());
      stopHost();
      stopClose();
      window.removeEventListener("contextmenu", blockNativeMenu);
    };
  }, []);

  const pickFolder = useCallback(async () => {
    const picked = await pickProjectFolder();
    if (picked) useKeel.getState().addProject(picked);
  }, []);

  /**
   * Every shortcut, handled once, in the capture phase.
   *
   * xterm calls `stopPropagation()` on any chord it turns into an escape
   * sequence, so a bubble-phase listener never sees Ctrl+Shift+Arrow — the keys
   * simply vanished into the terminal. Capturing on `window` puts us ahead of
   * the terminal's own handler, and stopping the event here means the agent
   * never receives a keystroke that was meant for the window manager.
   */
  useEffect(() => {
    const held = createHeldKeys();
    const onKeyDown = (event: KeyboardEvent) => {
      // The shortcuts editor is listening for a new chord. Whatever you press
      // is the thing being recorded, not something for the app to do.
      const focus = document.activeElement;
      if (focus instanceof HTMLElement && focus.closest("[data-shortcut-recorder]")) {
        return;
      }

      // "Send the next key to the terminal": while it is armed, the next chord
      // in that pane's terminal skips every shortcut below. Esc only cancels.
      const passing = takePassKey(event);
      if (passing === "cancel") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      // WebView2 would otherwise reload (F5 / Ctrl+R) or zoom. Do this even
      // on repeat so holding F5 cannot slip through after the first press.
      // Ctrl+R in a terminal is history search, where it cannot reload.
      if (
        isBrowserChromeKey(event) &&
        !chromeKeyGoesToTerminal(event, {
          terminal: isTerminalTarget(event.target),
          nativeGuard: NATIVE_RELOAD_GUARD,
        })
      ) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        // The zoom chords size the terminal text instead (see `zoomStep`),
        // repeating while held; terminals follow once the key is let go.
        const zoom = zoomStep(event);
        if (zoom !== null) stepTerminalFont(zoom);
        return;
      }

      if (passing === "pass") return;
      // A shortcut acts once per press. Holding its chord must not repeat it
      // into whichever pane has the keyboard now, here or in the window it
      // brought forward (see `heldKeys`); any other key's repeats go on to
      // the terminal.
      const press = held.classify(event);
      if (press === "held" || (press === "unseen" && isShortcutChord(event, isPaneMenuKey(event)))) {
        swallowKey(event);
        return;
      }
      if (press !== "fresh") return;

      const keel = useKeel.getState();
      const modalOpen = isAppModalOpen({
        radixDialog: radixDialogOpen(document),
        agentSettings: keel.agentSettings.open,
        vpnDialog: keel.vpn.dialogOpen,
        launcher: keel.launcher,
        switcher: keel.switcher,
        restoreFailed: keel.ready && keel.restoreStatus === "failed",
        shortcuts: shortcutsOpen.current,
      });
      if (shouldIgnoreAppShortcut(event, { modalOpen })) return;

      // The overview hides the deck whose panes these chords act on, while the
      // keyboard stays in a pane under it: they do nothing. Its own rename
      // field keeps its keys.
      if (
        overviewOpen.current &&
        !(isEditableTarget(event.target) && inOverview(event.target)) &&
        pausedByOverview(event, isPaneMenuKey(event))
      ) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      // A chord the pane's content keeps for itself, like the diff view's
      // Alt+↑/↓, is left to it (see `isLocalKey`).
      if (isLocalKey(event, event.target)) return;

      // The focused pane's menu: the context-menu key, or its chord. Only from
      // a terminal — a sidebar row opens its own menu on the same keys.
      if (isPaneMenuKey(event)) {
        if (modalOpen || !fromTerminal(event.target)) return;
        const paneId = paneOfTarget(event.target) ?? inFrontOf(keel).focused;
        if (paneId && openPaneMenu(paneId)) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
        }
        return;
      }

      // Rename (F2 unless you changed it) renames the focused terminal — but
      // only when the keystroke comes from a terminal (or from nowhere in
      // particular). Sidebar rows and text fields handle their own.
      if (matchesBinding(event, bindingFor("rename"))) {
        const target = event.target as HTMLElement | null;
        const fromTerminal =
          !target ||
          target === document.body ||
          target.classList.contains("xterm-helper-textarea");
        const state = useKeel.getState();
        const project = state.projects.find(
          (item) => item.id === state.activeProjectId,
        );
        const focused = mainDeckOf(project, state.screens)?.focused;
        // A parked project's terminals are not on screen to rename in place.
        if (fromTerminal && focused && !isParked(project)) {
          event.preventDefault();
          event.stopPropagation();
          state.startRename({ kind: "pane", id: focused, where: "pane" });
        }
        return;
      }

      const editorNode =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      const editorPane = editorNode?.closest<HTMLElement>("[data-editor-pane]");

      // Typing in an editor, the close chord closes the tab rather than the pane.
      if (editorPane && matchesBinding(event, bindingFor("closePane"))) {
        const paneId = editorPane.dataset.editorPane ?? "";
        const state = useKeel.getState();
        const project = state.projects.find(
          (item) => item.id === state.activeProjectId,
        );
        const active = project
          ? deckOfPane(project, paneId)?.panes[paneId]?.editor?.active
          : null;
        if (project && active) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          useWorkspace.getState().closeTab(project.id, paneId, active);
        }
        return;
      }

      // Find in files is a window action even when the caret is in an editor
      // or a field. Ctrl+F stays with the editor; this chord is ours. So are
      // the preferences, as in every editor.
      if (
        isEditableTarget(event.target) &&
        !matchesBinding(event, bindingFor("findInFiles")) &&
        !matchesBinding(event, bindingFor("openPreferences"))
      ) {
        return;
      }

      const matched = matchShortcut(event);
      if (!matched) return;

      const state = useKeel.getState();
      const project = state.projects.find(
        (item) => item.id === state.activeProjectId,
      );

      const claim = () => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      };

      switch (matched.action) {
        case "addTerminals":
          claim();
          setLaunching(true);
          return;
        case "goTo":
          claim();
          state.setSwitcher(!state.switcher);
          return;
        case "nextWaiting": {
          claim();
          const paneId = jumpToNextWaiting();
          if (paneId) {
            setOverview(false);
            focusTerminal(paneId);
          }
          return;
        }
        case "goBack":
        case "goForward": {
          claim();
          const paneId = matched.action === "goBack" ? goBack() : goForward();
          const after = useKeel.getState();
          setOverview(false);
          focusTerminal(paneId ?? lookingAt(after.projects, after.activeProjectId));
          return;
        }
        case "toggleSidebar":
          claim();
          setSidebar((previous) => !previous);
          return;
        case "toggleInspector":
          claim();
          setInspector((previous) => !previous);
          return;
        case "filterSidebar":
          claim();
          setSidebar(true);
          requestAnimationFrame(() => {
            const field = document.querySelector<HTMLInputElement>(
              "[data-sidebar-filter]",
            );
            field?.focus();
            field?.select();
          });
          return;
        case "findInFiles":
          claim();
          setInspector(true);
          useWorkspace.getState().setTab("search");
          requestAnimationFrame(() => {
            document.querySelector<HTMLInputElement>("[data-grep-query]")?.focus();
          });
          return;
        case "menuBar":
          claim();
          state.setMenubar(state.menubar ? "" : "project");
          return;
        case "openPreferences":
          claim();
          setPreferences(true);
          return;
        case "quietMode":
          claim();
          toggleQuiet();
          return;
        case "focusWindow":
          claim();
          state.focusToward(MAIN_WINDOW, matched.direction);
          return;
        case "reopenClosed": {
          claim();
          const paneId = reopenClosed();
          if (paneId) {
            setOverview(false);
            focusTerminal(paneId);
          }
          return;
        }
        case "jumpProject": {
          claim();
          const projectId = scopedProjectIds()[matched.index];
          if (!projectId) return;
          goToProject(projectId);
          setOverview(false);
          const after = useKeel.getState();
          focusTerminal(lookingAt(after.projects, after.activeProjectId));
          return;
        }
        case "sendToMany":
          claim();
          openBroadcast();
          return;
        default:
          break;
      }

      if (!project) return;
      // The deck in front and its focused pane as drawn — what the menu bar
      // and the switcher act on too.
      const front = inFrontOf(state);
      const shown = front.deck;

      switch (matched.action) {
        case "overview":
          claim();
          setOverview((previous) => !previous);
          return;
        case "newDeck":
          claim();
          state.addDeck(project.id);
          return;
        case "deckToWindow":
          claim();
          if (shown) state.openScreen(project.id, shown.id);
          return;
        case "sendDeck":
          claim();
          if (shown) state.sendDeckToward(MAIN_WINDOW, shown.id, matched.direction);
          return;
        case "jumpDeck": {
          claim();
          const target = project.decks[matched.index];
          if (!target) return;
          goToDeck(project.id, target.id);
          // The overview is an opaque sheet over the canvas: changing the deck
          // under it would look like the key did nothing.
          setOverview(false);
          return;
        }
        case "balance":
          claim();
          state.balanceLayout(project.id);
          return;
        case "nextPane":
          claim();
          state.cyclePane(project.id, 1);
          return;
        case "prevPane":
          claim();
          state.cyclePane(project.id, -1);
          return;
        case "focusDirection":
          claim();
          state.focusPaneToward(project.id, matched.direction);
          return;
        default:
          break;
      }

      // A parked project's terminals are not on screen: keys aimed at the
      // focused pane must not close, split or move one you cannot see, so
      // there it is an editor the canvas draws, or nothing.
      const focused = front.focused;
      if (!focused) return;

      switch (matched.action) {
        case "movePane":
          claim();
          state.movePane(project.id, focused, matched.direction);
          break;
        case "fullscreen":
          claim();
          state.toggleZoom(project.id, focused);
          break;
        case "splitRight":
          claim();
          state.duplicatePane(project.id, focused, "row");
          break;
        case "splitDown":
          claim();
          state.duplicatePane(project.id, focused, "column");
          break;
        case "closePane":
          claim();
          useWorkspace.getState().closePaneSafely(project.id, focused);
          break;
        case "passKey":
          // Only a terminal has a next key to send.
          if (shown?.panes[focused]?.editor) break;
          claim();
          armPassKey(focused);
          focusTerminal(focused);
          break;
        case "nextTab":
        case "prevTab": {
          // Only an editor pane has files to step through; in a terminal the
          // chord is left alone for whatever is running in it.
          const pane = shown?.panes[focused];
          if (!pane?.editor) break;
          claim();
          cycleEditorTab(project.id, pane, matched.action === "nextTab" ? 1 : -1);
          break;
        }
        case "followUp":
          // Only an agent has a turn to finish.
          if (!runsAgent(shown?.panes[focused], focused in state.exited)) break;
          claim();
          openFollowUp(focused);
          break;
        default:
          break;
      }
    };

    return listenForShortcuts(onKeyDown, held);
  }, []);

  const screens = useKeel((state) => state.screens);
  const project = projects.find((item) => item.id === activeProjectId) ?? null;
  // Never a deck that is in a window of its own; `null` when they all are.
  const deck = mainDeckOf(project, screens);
  // A parked project's terminals have no process to draw; only its editors
  // stay on the canvas, and with none the canvas is the parked card alone.
  const drawnProjects = useMemo(() => asleepView(projects), [projects]);
  const parked = isParked(project);
  const parkedEditors =
    parked &&
    listPanes(
      drawnProjects
        .find((item) => item.id === project?.id)
        ?.decks.find((item) => item.id === deck?.id)?.tree ?? null,
    ).length > 0;
  const ownsDeck = useCallback(
    (deckId: string) => !screens.some((screen) => screen.deckId === deckId),
    [screens],
  );

  const focusedPane = deck?.focused ? (deck.panes[deck.focused] ?? null) : null;
  const statusCwd = focusedPane?.cwd ?? project?.path ?? null;

  const actions: TitlebarActions = {
    addFolder: () => void pickFolder(),
    addWorkspace: () => useKeel.getState().addWorkspace(),
    addTerminals: () => setLaunching(true),
    removeProject: () =>
      project && useWorkspace.getState().removeProjectSafely(project.id),
    newDeck: () => project && useKeel.getState().addDeck(project.id),
    showOverview: () => setOverview(true),
    deckToWindow: () => project && deck && useKeel.getState().openScreen(project.id, deck.id),
    fullscreenPane: () => {
      const { project: front, focused } = inFrontOf(useKeel.getState());
      if (front && focused) useKeel.getState().toggleZoom(front.id, focused);
    },
    balance: () => project && useKeel.getState().balanceLayout(project.id),
    nextPane: () => project && useKeel.getState().cyclePane(project.id, 1),
    prevPane: () => project && useKeel.getState().cyclePane(project.id, -1),
    toggleSidebar: () => setSidebar((previous) => !previous),
    filterSidebar: () => {
      setSidebar(true);
      requestAnimationFrame(() => {
        const field = document.querySelector<HTMLInputElement>(
          "[data-sidebar-filter]",
        );
        field?.focus();
        field?.select();
      });
    },
    toggleInspector: () => setInspector((previous) => !previous),
    showShortcuts: () => setShortcuts(true),
    openCatalogue: () => useKeel.getState().openAgentSettings(null),
    openVpn: () => useKeel.getState().openVpnSettings(),
    openTelegram: () => useAssistant.getState().openDialog(),
    // Reveal rather than open: the interesting thing is the folder it sits in.
    openConfig: () => void statePath().then(revealItemInDir),
    openPreferences: () => setPreferences(true),
    selectDeck: (deckId) => {
      if (!project) return;
      goToDeck(project.id, deckId);
      setOverview(false);
    },
    // The pane in front as drawn, read when chosen (`inFrontOf`): in a parked
    // project an editor, never a hidden terminal.
    splitRight: () => {
      const { project: front, focused } = inFrontOf(useKeel.getState());
      if (front && focused) useKeel.getState().duplicatePane(front.id, focused, "row");
    },
    splitDown: () => {
      const { project: front, focused } = inFrontOf(useKeel.getState());
      if (front && focused) useKeel.getState().duplicatePane(front.id, focused, "column");
    },
    closePane: () => {
      const { project: front, focused } = inFrontOf(useKeel.getState());
      if (front && focused) void useWorkspace.getState().closePaneSafely(front.id, focused);
    },
    reopenClosed: () => {
      const paneId = reopenClosed();
      if (!paneId) return;
      setOverview(false);
      focusTerminal(paneId);
    },
    goTo: () => useKeel.getState().setSwitcher(true),
    findInFiles: () => {
      setInspector(true);
      useWorkspace.getState().setTab("search");
      requestAnimationFrame(() => {
        document.querySelector<HTMLInputElement>("[data-grep-query]")?.focus();
      });
    },
    openBoard: () => useKeel.getState().openBoard(),
    jumpToWaiting: () => {
      const paneId = jumpToNextWaiting();
      if (!paneId) return;
      setOverview(false);
      focusTerminal(paneId);
    },
    goBack: () => {
      const paneId = goBack();
      const state = useKeel.getState();
      setOverview(false);
      focusTerminal(paneId ?? lookingAt(state.projects, state.activeProjectId));
    },
    goForward: () => {
      const paneId = goForward();
      const state = useKeel.getState();
      setOverview(false);
      focusTerminal(paneId ?? lookingAt(state.projects, state.activeProjectId));
    },
  };

  return (
    // No background of its own: the canvas wash lives on #root. Docked chrome
    // paints opaque over it; only floating overlays blur what sits behind them.
    <div className="flex h-full flex-col text-foreground">
      <Titlebar
        island={
          <Island
            actions={actions}
            view={{ sidebar, inspector }}
            onNavigate={() => setOverview(false)}
          />
        }
        sidebarVisible={sidebar}
        inspectorVisible={inspector}
        actions={actions}
      />

      {/* Half a gutter of padding here, and half again inside every dock,
          pane and the editor, so all the air in the middle is one gutter. */}
      <div
        data-dock-resizing={resizing ? "true" : undefined}
        className="flex min-h-0 flex-1 p-[6px]"
      >
        <Sidebar
          activeProjectId={activeProjectId}
          collapsed={!sidebar}
          width={sidebarWidth}
          onToggleCollapsed={() => setSidebar((previous) => !previous)}
          // Going somewhere from the sidebar has to lift the overview, which
          // is an opaque sheet over the canvas — otherwise the deck really
          // does change underneath and the click looks like it was ignored.
          onNavigate={() => setOverview(false)}
        />

        {/* Folded to the rail there is nothing to widen. */}
        {sidebar ? (
          <DockSeam
            side="left"
            what="the projects dock"
            width={sidebarWidth}
            onResize={resizeSidebar}
            onResizing={setResizing}
          />
        ) : null}

        {/* Terminals and editors alike are panes on the canvas. Opening a file
            adds an editor pane to the deck, and the layout reflows around it. */}
        <main className="relative flex min-h-0 min-w-0 flex-1">
          <div className="relative min-h-0 min-w-0 flex-1">
            <Canvas
              projects={drawnProjects}
              shown={
                project && deck && (!parked || parkedEditors)
                  ? { projectId: project.id, deckId: deck.id }
                  : null
              }
              owns={ownsDeck}
              onAddTerminals={() => setLaunching(true)}
            />

            {project && !deck && !parked ? <DecksAway project={project} /> : null}

            {project && parked ? (
              <ProjectParked project={project} compact={parkedEditors} />
            ) : null}

            <RestoreChrome />

            {ready && projects.length === 0 ? (
              <div className="absolute inset-0 grid place-items-center">
                {/* The first screen anyone sees. It names the one thing to do
                    and gives the reason in a line, rather than explaining. */}
                <div className="w-[340px] text-center">
                  <p className="text-display leading-snug text-foreground">
                    Point Keel at a folder
                  </p>
                  <p className="mx-auto mt-2 max-w-[280px] text-row leading-relaxed text-dim">
                    Every terminal you open belongs to a project, so Keel can
                    bring the whole arrangement back next time.
                  </p>
                  <Button className="mt-5" onClick={() => void pickFolder()}>
                    Add a folder
                  </Button>
                </div>
              </div>
            ) : null}

            {overview && project ? (
              <Overview
                project={project}
                agents={agents}
                onClose={() => setOverview(false)}
              />
            ) : null}
          </div>
        </main>

        {inspector ? (
          <DockSeam
            side="right"
            what="the files and git dock"
            width={inspectorWidth}
            onResize={resizeInspector}
            onResizing={setResizing}
          />
        ) : null}

        <Inspector
          collapsed={!inspector}
          width={inspectorWidth}
          onToggleCollapsed={() => setInspector((previous) => !previous)}
          projectPath={project?.path ?? null}
          projectName={project?.name ?? null}
        />
      </div>

      <TitleTips />

      <StatusBar
        project={project}
        cwd={statusCwd}
        // Same as the sidebar: the status bar stays clickable while the
        // overview covers the canvas, so anything that moves you has to lift it.
        onSelectDeck={(deckId) => {
          if (!project) return;
          goToDeck(project.id, deckId);
          setOverview(false);
        }}
        onAddDeck={() => {
          if (!project) return;
          useKeel.getState().addDeck(project.id);
          setOverview(false);
        }}
        onOverview={() => setOverview(true)}
      />

      <LaunchDialog
        open={launching}
        onOpenChange={setLaunching}
        project={project}
      />
      <ShortcutsDialog open={shortcuts} onOpenChange={setShortcuts} />
      <PreferencesDialog open={preferences} onOpenChange={setPreferences} actions={actions} />
      <ZoomHint />
      <AgentSettingsDialog />
      <VpnDialog />
      <LoadDialog />
      <AssistantDialog />
      <SteerHost />
      <AskHost />
      <Toaster />
    </div>
  );
}
