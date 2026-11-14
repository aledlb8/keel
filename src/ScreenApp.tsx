/**
 * A screen: one deck in a window of its own, for a second monitor or a tenth.
 *
 * It holds no state of its own. The store here mirrors the main window's (see
 * `src/lib/mirror.ts`), and everything done here — typing aside, which goes
 * straight to the terminal — runs in the main window. What a screen draws is
 * the bare minimum to work in the deck: a slim bar with the deck's name and a
 * way to switch it, what is waiting on you, the way back to the main window,
 * and the terminals.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Popover } from "radix-ui";
import { Check, ChevronDown, Minus, PanelLeftClose, Pin, PinOff, Search, Square, X } from "lucide-react";

import { AskHost } from "@/components/AskHost";
import { Canvas } from "@/components/Canvas";
import { focusTerminal, Switcher } from "@/components/Island";
import { LaunchDialog } from "@/components/LaunchDialog";
import { StatusDot } from "@/components/StatusDot";
import {
  fromTerminal as keyFromTerminal,
  isPaneMenuKey,
  openPaneMenu,
  paneOfTarget,
  startPaneMenuKey,
} from "@/components/paneMenuKey";
import { SteerHost } from "@/components/steer/SteerHost";
import { KeelMark, WindowButton } from "@/components/Titlebar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Toaster } from "@/components/ui/sonner";
import { ZoomHint } from "@/components/ZoomHint";
import {
  chromeKeyGoesToTerminal,
  isBrowserChromeKey,
  isLocalKey,
  isShortcutChord,
  isTerminalTarget,
  nativeReloadGuard,
  zoomStep,
} from "@/lib/appShortcuts";
import { createHeldKeys, listenForShortcuts, swallowKey } from "@/lib/heldKeys";
import { armPassKey, takePassKey } from "@/lib/passKey";
import { waitingPanes, workingPanes } from "@/lib/island";
import {
  bindingFor,
  isEditableTarget,
  matchesBinding,
  matchShortcut,
  withShortcut,
} from "@/lib/keymap";
import { needsYouPhrase } from "@/lib/paneStatus";
import { asleepView } from "@/lib/parking";
import { screenLabel, screenOfDeck } from "@/lib/screens";
import { cn } from "@/lib/utils";
import { startWindowFocusTracking } from "@/lib/windowFocus";
import { onAddTerminalsRequest, onFocusPaneRequest } from "@/lib/windows";
import { onWorkspaceChanged } from "@/lib/workspaceWatch";
import { cycleEditorTab } from "@/lib/editorTabs";
import {
  goBack,
  goForward,
  jumpTo,
  jumpToNextWaiting,
  reopenClosed,
  startRecencyTracking,
} from "@/state/navigation";
import { openPreferencesInMain, stepTerminalFont, toggleQuiet } from "@/state/settings";
import { runsAgent } from "@/lib/terminalKeys";
import { useKeel } from "@/state/store";
import { openBroadcast, openFollowUp } from "@/state/steer";
import { useWorkspace } from "@/state/workspace";

/** The terminal that has the keyboard in this window, if one does. */
function focusedTerminal(): string | null {
  return (
    document.activeElement?.closest("[data-terminal-pane]")?.getAttribute("data-terminal-pane") ??
    null
  );
}

export default function ScreenApp({ screenId }: { screenId: string }) {
  const label = screenLabel(screenId);
  const screen = useKeel((state) => state.screens.find((item) => item.id === screenId) ?? null);
  const projects = useKeel((state) => state.projects);
  const launching = useKeel((state) => state.launcher);
  const setLaunching = useKeel((state) => state.setLauncher);
  // Menus and hints print the active chords.
  useKeel((state) => state.keybindings);

  const project = projects.find((item) => item.id === screen?.projectId) ?? null;
  const deck = project?.decks.find((item) => item.id === screen?.deckId) ?? null;

  // Which terminal has the keyboard here, for "is anyone watching it".
  useEffect(() => {
    const report = () =>
      useKeel.getState().noteWindowFocus(label, document.hasFocus(), focusedTerminal());
    report();
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    document.addEventListener("focusin", report);
    const stopFade = startWindowFocusTracking();
    const blockNativeMenu = (event: MouseEvent) => event.preventDefault();
    window.addEventListener("contextmenu", blockNativeMenu);
    const stopFocus = onFocusPaneRequest((paneId) => focusTerminal(paneId));
    const stopAdd = onAddTerminalsRequest(() => useKeel.getState().setLauncher(true));
    const stopPaneMenu = startPaneMenuKey();
    const stopRecency = startRecencyTracking();
    return () => {
      stopPaneMenu();
      stopRecency();
      void stopAdd.then((stop) => stop());
      window.removeEventListener("focus", report);
      window.removeEventListener("blur", report);
      document.removeEventListener("focusin", report);
      window.removeEventListener("contextmenu", blockNativeMenu);
      stopFade();
      void stopFocus.then((stop) => stop());
    };
  }, [label]);

  useEffect(() => {
    if (project && deck) getCurrentWindow().setTitle(`${deck.name} · ${project.name} — Keel`).catch(() => {});
  }, [project, deck]);

  // Editor panes read their files through the workspace of the folder they
  // belong to, which is this deck's project here.
  const projectPath = project?.path ?? null;
  useEffect(() => {
    useWorkspace.getState().setRoot(projectPath);
  }, [projectPath]);
  useEffect(() => {
    let stop: (() => void) | undefined;
    let alive = true;
    void onWorkspaceChanged((event) => {
      useWorkspace.getState().applyFsChange(event.root, event.rels, event.git);
    }).then((unlisten) => {
      if (alive) stop = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, []);

  useScreenShortcuts(label, screenId);

  const owns = useCallback((deckId: string) => deckId === screen?.deckId, [screen?.deckId]);
  // What the main window draws: a parked project's terminals have no process
  // to attach to. No screen opens for a parked deck, but this window must not
  // draw one in the moment before it closes either.
  const drawnProjects = useMemo(() => asleepView(projects), [projects]);

  return (
    <div className="flex h-full flex-col text-foreground">
      <ScreenBar screenId={screenId} />
      <main className="relative flex min-h-0 flex-1 p-[6px]">
        <div className="relative min-h-0 min-w-0 flex-1">
          <Canvas
            projects={drawnProjects}
            shown={project && deck ? { projectId: project.id, deckId: deck.id } : null}
            owns={owns}
            onAddTerminals={() => setLaunching(true)}
          />
        </div>
      </main>
      <LaunchDialog
        open={launching}
        onOpenChange={setLaunching}
        project={project}
        deckId={deck?.id}
      />
      <ZoomHint />
      <SteerHost />
      {/* Closing a busy pane, or an editor with unsaved changes, asks here. */}
      <AskHost />
      <Toaster />
    </div>
  );
}

function ScreenBar({ screenId }: { screenId: string }) {
  const screens = useKeel((state) => state.screens);
  const projects = useKeel((state) => state.projects);
  const status = useKeel((state) => state.status);
  const doneAt = useKeel((state) => state.doneAt);
  const [maximized, setMaximized] = useState(false);
  const appWindow = getCurrentWindow();

  useEffect(() => {
    let stop: (() => void) | undefined;
    void appWindow.isMaximized().then(setMaximized);
    void appWindow
      .onResized(() => void appWindow.isMaximized().then(setMaximized))
      .then((unlisten) => {
        stop = unlisten;
      });
    return () => stop?.();
  }, [appWindow]);

  const screen = screens.find((item) => item.id === screenId) ?? null;
  const project = projects.find((item) => item.id === screen?.projectId) ?? null;
  const deck = project?.decks.find((item) => item.id === screen?.deckId) ?? null;
  const waiting = useMemo(
    () => waitingPanes(projects, status, doneAt, deck?.focused ?? null),
    [projects, status, doneAt, deck?.focused],
  );

  const keel = useKeel.getState;
  const close = () => keel().closeScreen(screenId);

  return (
    <header
      data-tauri-drag-region
      className="k-glass relative z-30 grid h-[38px] shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-stretch border-b border-line"
    >
      <div data-tauri-drag-region className="relative z-10 flex min-w-0 items-center gap-2 pl-3.5">
        <span data-tauri-drag-region className="text-dim">
          <KeelMark />
        </span>
        {project && deck ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              className="flex min-w-0 items-center gap-1.5 rounded-control px-2 py-1 text-row hover:bg-veil-2"
              title="Show another deck in this window"
            >
              <span className="truncate font-medium text-foreground">{deck.name}</span>
              <span className="truncate text-dim">{project.name}</span>
              <ChevronDown className="size-3.5 shrink-0 text-faint" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-[260px]">
              {project.decks.map((item) => {
                const elsewhere = screenOfDeck(screens, item.id);
                const here = item.id === deck.id;
                return (
                  <DropdownMenuItem
                    key={item.id}
                    onSelect={() => !here && keel().showOnScreen(screenId, item.id)}
                  >
                    <span className="flex size-4 items-center justify-center">
                      {here ? <Check className="size-3.5" /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{item.name}</span>
                    {elsewhere && !here ? (
                      <span className="text-small text-faint">in another window</span>
                    ) : null}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => keel().bringDeckHome(deck.id)}>
                <PanelLeftClose className="size-4" />
                Back to the main window
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      <ScreenSwitcher screenId={screenId}>
        <div data-tauri-drag-region className="flex min-w-0 items-center justify-center gap-1.5 px-4">
          <button
            type="button"
            className="k-icon-btn size-6"
            title={withShortcut("Go to…", "goTo")}
            aria-label="Go to"
            onClick={() => keel().setSwitcher(!keel().switcher)}
          >
            <Search className="size-3.5" />
          </button>
          {waiting.length > 0 ? (
            <button
              type="button"
              className="k-tag flex items-center gap-1.5"
              title="Go to the next agent waiting on you"
              onClick={() => jumpTo(waiting[0]!.paneId)}
            >
              <StatusDot status={waiting[0]!.status} />
              {waiting.length === 1
                ? `${waiting[0]!.title} ${needsYouPhrase(waiting[0]!.status)}`
                : `${waiting.length} agents waiting`}
            </button>
          ) : null}
        </div>
      </ScreenSwitcher>

      <div data-tauri-drag-region className="relative z-10 flex min-w-0 items-stretch justify-end">
        {screen ? (
          <WindowButton
            label={screen.onTop ? "Stop keeping on top" : "Keep on top of other windows"}
            onClick={() => keel().setScreenOnTop(screenId, !screen.onTop)}
          >
            {screen.onTop ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
          </WindowButton>
        ) : null}
        {deck ? (
          <WindowButton label="Back to the main window" onClick={() => keel().bringDeckHome(deck.id)}>
            <PanelLeftClose className="size-3.5" />
          </WindowButton>
        ) : null}
        <WindowButton label="Minimize" onClick={() => void appWindow.minimize()}>
          <Minus className="size-3.5" />
        </WindowButton>
        <WindowButton
          label={maximized ? "Restore" : "Maximize"}
          onClick={() => void appWindow.toggleMaximize()}
        >
          <Square className="size-[11px]" />
        </WindowButton>
        <WindowButton label="Close" danger onClick={close}>
          <X className="size-4" />
        </WindowButton>
      </div>
    </header>
  );
}

const NATIVE_RELOAD_GUARD = nativeReloadGuard(navigator.userAgent);

/**
 * The switcher, under this window's bar. Its pane, deck and project actions
 * are this window's deck's; jumps go through the main window, which brings
 * whichever window holds the place forward. Files are left out: they open on
 * the main window's deck.
 */
function ScreenSwitcher({ screenId, children }: { screenId: string; children: ReactNode }) {
  const open = useKeel((state) => state.switcher);
  const setOpen = useKeel((state) => state.setSwitcher);
  const screen = useKeel((state) => state.screens.find((item) => item.id === screenId) ?? null);
  const projects = useKeel((state) => state.projects);
  const status = useKeel((state) => state.status);
  const doneAt = useKeel((state) => state.doneAt);
  const agents = useKeel((state) => state.agents);
  const deck =
    projects.find((item) => item.id === screen?.projectId)?.decks.find(
      (item) => item.id === screen?.deckId,
    ) ?? null;
  const focused = deck?.focused ?? null;
  const waiting = useMemo(
    () => waitingPanes(projects, status, doneAt, focused),
    [projects, status, doneAt, focused],
  );
  const working = useMemo(() => workingPanes(projects, status), [projects, status]);
  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const scope = useMemo(
    () => ({
      projectId: screen?.projectId ?? null,
      deckId: screen?.deckId ?? null,
      paneId: focused,
    }),
    [screen?.projectId, screen?.deckId, focused],
  );
  const close = useCallback(() => setOpen(false), [setOpen]);
  const jump = useCallback(
    (paneId: string) => {
      setOpen(false);
      jumpTo(paneId);
    },
    [setOpen],
  );
  const stay = useCallback(() => {}, []);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Anchor asChild>{children}</Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="center"
          sideOffset={8}
          collisionPadding={12}
          onCloseAutoFocus={(event) => {
            // Back to the terminal you were in, not to the bar.
            event.preventDefault();
            focusTerminal(focused);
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
            actions={null}
            scope={scope}
            searchFiles={false}
            activeProjectId={screen?.projectId ?? null}
            onJump={jump}
            onClose={close}
            onNavigate={stay}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The shortcuts that mean something in a window with one deck in it. */
function useScreenShortcuts(label: string, screenId: string) {
  useEffect(() => {
    const held = createHeldKeys();
    const onKeyDown = (event: KeyboardEvent) => {
      const focus = document.activeElement;
      if (focus instanceof HTMLElement && focus.closest("[data-shortcut-recorder]")) return;
      // The same order as the main window: an armed "send the next key"
      // first, then the reload guard, which Ctrl+R in a terminal passes.
      const passing = takePassKey(event);
      if (passing === "cancel") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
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
        // The terminal text size, as in the main window (see `zoomStep`).
        const zoom = zoomStep(event);
        if (zoom !== null) stepTerminalFont(zoom);
        return;
      }
      if (passing === "pass") return;
      // Holding a shortcut does not repeat it into the next pane (see `heldKeys`).
      const press = held.classify(event);
      if (press === "held" || (press === "unseen" && isShortcutChord(event, isPaneMenuKey(event)))) {
        swallowKey(event);
        return;
      }
      if (press !== "fresh") return;
      const state = useKeel.getState();
      if (state.launcher || document.querySelector("[role='dialog']")) return;
      // The diff view's Alt+↑/↓ and the like stay with the pane (see `isLocalKey`).
      if (isLocalKey(event, event.target)) return;

      const screen = state.screens.find((item) => item.id === screenId);
      const project = state.projects.find((item) => item.id === screen?.projectId);
      const deck = project?.decks.find((item) => item.id === screen?.deckId);
      if (!screen || !project || !deck) return;

      if (matchesBinding(event, bindingFor("rename"))) {
        const target = event.target as HTMLElement | null;
        const fromTerminal =
          !target || target === document.body || target.classList.contains("xterm-helper-textarea");
        if (fromTerminal && deck.focused) {
          event.preventDefault();
          event.stopPropagation();
          state.startRename({ kind: "pane", id: deck.focused, where: "pane" });
        }
        return;
      }
      if (isPaneMenuKey(event)) {
        const paneId = paneOfTarget(event.target) ?? deck.focused;
        if (keyFromTerminal(event.target) && paneId && openPaneMenu(paneId)) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
        }
        return;
      }
      if (isEditableTarget(event.target)) return;

      const matched = matchShortcut(event);
      if (!matched) return;
      const claim = () => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      };
      const focused = deck.focused;

      switch (matched.action) {
        case "addTerminals":
          claim();
          state.setLauncher(true);
          return;
        case "goTo":
          claim();
          state.setSwitcher(!state.switcher);
          return;
        case "nextWaiting":
          // In the main window, so the jump goes into the one history Back reads.
          claim();
          jumpToNextWaiting();
          return;
        case "goBack":
          claim();
          goBack();
          return;
        case "goForward":
          claim();
          goForward();
          return;
        case "reopenClosed":
          // Runs in the main window, which brings the pane forward wherever it lands.
          claim();
          reopenClosed();
          return;
        case "nextPane":
        case "prevPane":
          claim();
          state.cyclePane(project.id, matched.action === "nextPane" ? 1 : -1, deck.id);
          return;
        case "balance":
          claim();
          state.balanceLayout(project.id, deck.id);
          return;
        case "focusDirection":
          claim();
          state.focusPaneToward(project.id, matched.direction, deck.id);
          return;
        case "jumpDeck": {
          claim();
          const target = project.decks[matched.index];
          if (target) state.showOnScreen(screenId, target.id);
          return;
        }
        case "focusWindow":
          claim();
          state.focusToward(label, matched.direction);
          return;
        case "sendDeck":
          claim();
          state.sendDeckToward(label, deck.id, matched.direction);
          return;
        case "openPreferences":
          claim();
          openPreferencesInMain();
          return;
        case "quietMode":
          claim();
          toggleQuiet();
          return;
        case "sendToMany":
          claim();
          openBroadcast(project.id, deck.id);
          return;
        default:
          break;
      }

      if (!focused) return;
      switch (matched.action) {
        case "movePane":
          claim();
          state.movePane(project.id, focused, matched.direction);
          return;
        case "fullscreen":
          claim();
          state.toggleZoom(project.id, focused);
          return;
        case "splitRight":
        case "splitDown":
          claim();
          state.duplicatePane(project.id, focused, matched.action === "splitRight" ? "row" : "column");
          return;
        case "closePane":
          claim();
          useWorkspace.getState().closePaneSafely(project.id, focused);
          return;
        case "passKey":
          if (deck.panes[focused]?.editor) return;
          claim();
          armPassKey(focused);
          focusTerminal(focused);
          return;
        case "nextTab":
        case "prevTab": {
          const pane = deck.panes[focused];
          if (!pane?.editor) return;
          claim();
          cycleEditorTab(project.id, pane, matched.action === "nextTab" ? 1 : -1);
          return;
        }
        case "followUp":
          if (!runsAgent(deck.panes[focused], focused in state.exited)) return;
          claim();
          openFollowUp(focused);
          return;
        default:
          return;
      }
    };
    return listenForShortcuts(onKeyDown, held);
  }, [label, screenId]);
}
