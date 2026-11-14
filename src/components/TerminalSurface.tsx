/**
 * One xterm instance bound to one PTY.
 *
 * Three rules this file exists to enforce:
 *
 *  1. The terminal is created once and never torn down while its pane exists.
 *     Hidden decks stay mounted — unmounting would drop scrollback.
 *  2. Bytes from Rust go straight into `write()`. No decoding, no line
 *     splitting. Activity reads parsed cells after writes have drained.
 *  3. The grid is resized in exactly one place, `refit`, and everything that can
 *     change a cell's size — layout, a renderer swap, a font from the
 *     preferences — goes through it. A grid
 *     that disagrees with the PTY by a single column is what garbles agent TUIs.
 */

import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITheme, type IWindowsPty } from "@xterm/xterm";

import { TerminalDrop } from "@/components/TerminalDrop";
import { TerminalSearch } from "@/components/TerminalSearch";
import {
  backgroundBeat,
  pacePainting,
  type PacedPainting,
  type RowRefresher,
} from "@/lib/paintPace";
import { createPromptDraft, type TitleSource } from "@/lib/paneTitle";
import { armPassKey, wasPassedOn } from "@/lib/passKey";
import { capPaste, PASTE_MAX_CHARS } from "@/lib/pasteLimits";
import {
  attachPty,
  clearPty,
  detachPty,
  onPtySpawned,
  ptyPaste,
  ptyQuiet,
  ptyText,
  resizePty,
  writePty,
  type OutputChannel,
} from "@/lib/pty";
import { filesOf, pasteFiles } from "@/lib/terminalFiles";
import { readClipboardPaste } from "@/lib/clipboardPaste";
import {
  terminalFindAction,
  TERMINAL_SEARCH_DECORATIONS,
} from "@/lib/terminalFind";
import { AGENT_NEWLINE, runsAgent, terminalKeyAction } from "@/lib/terminalKeys";
import { attachTerminalLinks } from "@/lib/terminalLinkProvider";
import { withTypingLock } from "@/lib/typingLock";
import type { PaneActivity } from "@/lib/types";
import { terminalLook, watchTerminalLook } from "@/state/settings";
import { deckOfPane, useKeel } from "@/state/store";
import { agentMissing } from "@/state/typing";

/**
 * Every PTY resize makes ConPTY repaint the whole screen, and an agent TUI
 * redraws on top of that. Dragging a seam should cost one of those, not sixty.
 */
const PTY_RESIZE_DELAY_MS = 60;

/** What a terminal takes of `text` in one paste, saying so when that is not all of it. */
function pasteable(text: string): string {
  const capped = capPaste(text);
  if (capped.cut) {
    toast.warning("Paste cut short", {
      description: `Only the first ${capped.text.length.toLocaleString()} of ${capped.total.toLocaleString()} characters went to the terminal.`,
    });
  }
  return capped.text;
}

/** Copy what is selected, then let the selection go, as Windows Terminal does. */
function copySelection(term: Terminal) {
  if (!term.hasSelection()) return;
  void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
  term.clearSelection();
}

/** An agent CLI is running in this pane, not just its shell. */
function paneRunsAgent(paneId: string): boolean {
  const state = useKeel.getState();
  for (const project of state.projects) {
    const pane = deckOfPane(project, paneId)?.panes[paneId];
    if (pane) return runsAgent(pane, paneId in state.exited);
  }
  return false;
}

/**
 * How long after the layout stops moving before we recell the grid.
 *
 * Recelling the WebGL canvas blanks a frame. During a live drag we CSS-scale
 * the existing glyphs instead, and only recell once the size has settled — or
 * sooner, if the stretch would get ugly.
 */
const FIT_SETTLE_MS = 80;
const STRETCH_LIMIT = 0.15;

/**
 * Cells that fit in the host, using the whole area.
 *
 * FitAddon always subtracts a 14px scrollbar gutter. Agent TUIs (Claude, Codex,
 * Grok, …) paint every column of the PTY, so that gutter would be a dead strip
 * beside their own chrome. The scrollbar is an overlay; it does not get a
 * reserved column. The pane's inset sits outside `host`, so it is not counted.
 */
function proposeGrid(term: Terminal, host: HTMLElement) {
  const width = host.clientWidth;
  const height = host.clientHeight;
  if (width <= 0 || height <= 0) return null;
  const cell = (
    term as unknown as {
      _core: {
        _renderService: {
          dimensions: { css: { cell: { width: number; height: number } } };
        };
      };
    }
  )._core._renderService.dimensions.css.cell;
  if (!cell.width || !cell.height) return null;
  return {
    cols: Math.max(2, Math.floor(width / cell.width)),
    rows: Math.max(1, Math.floor(height / cell.height)),
  };
}

/**
 * Turn a terminal's painting on and off by hand.
 *
 * xterm stops painting only when an IntersectionObserver says its screen has
 * left the viewport. A hidden pane stays where it is under `visibility:
 * hidden`, so that never happens, and every agent on every hidden deck was
 * repainted on every write. Keel knows which panes are on screen, so it says
 * so instead, and xterm's own observer is switched off so it cannot overrule
 * that. A paused terminal still parses output into its buffer and repaints in
 * full when shown. Private API: if a release renames it, this returns null and
 * xterm keeps its own behaviour.
 */
function paintSwitch(term: Terminal): ((on: boolean) => void) | null {
  const service = (
    term as unknown as {
      _core: {
        _renderService?: {
          _handleIntersectionChange?: (entry: {
            isIntersecting: boolean;
            intersectionRatio: number;
          }) => void;
          _observerDisposable?: { clear?: () => void };
        };
      };
    }
  )._core._renderService;
  const handle = service?._handleIntersectionChange;
  if (typeof handle !== "function") return null;
  service!._observerDisposable?.clear?.();
  return (on) =>
    handle.call(service, { isIntersecting: on, intersectionRatio: on ? 1 : 0 });
}

/**
 * Put a terminal's repaints on the shared background beat while you are not
 * using it (see `paintPace`). Private API, like `paintSwitch`: if a release
 * renames the debouncer this returns null, and every repaint goes out on the
 * next frame as before.
 */
function pacedPainting(term: Terminal): PacedPainting | null {
  const debouncer = (
    term as unknown as {
      _core: { _renderService?: { _renderDebouncer?: RowRefresher } };
    }
  )._core._renderService?._renderDebouncer;
  if (typeof debouncer?.refresh !== "function") return null;
  return pacePainting(debouncer, backgroundBeat);
}

const isWindows = /Windows/i.test(navigator.userAgent);

/**
 * Which ConPTY xterm is talking to. xterm only reflows wrapped lines from build
 * 21376 on, and guesses at wrapping below it. WebView2 reports the OS major
 * version (13 and up is Windows 11) but not the build, which is precise enough
 * for that one threshold — the two numbers below stand for "either side of it".
 */
const windowsPtyInfo: Promise<IWindowsPty | undefined> = (async () => {
  if (!isWindows) return undefined;
  const agentData = (
    navigator as Navigator & {
      userAgentData?: {
        getHighEntropyValues(hints: string[]): Promise<{ platformVersion?: string }>;
      };
    }
  ).userAgentData;
  try {
    const values = await agentData?.getHighEntropyValues(["platformVersion"]);
    const major = Number.parseInt(values?.platformVersion ?? "", 10);
    return { backend: "conpty", buildNumber: major >= 13 ? 22000 : 19045 };
  } catch {
    return { backend: "conpty" };
  }
})();

/**
 * WebGL contexts, shared out across every terminal in the app.
 *
 * Every deck of every project stays mounted, and a browser hands out only about
 * sixteen WebGL contexts before it starts destroying the oldest. Giving a
 * context back the moment a pane left the screen, and taking a new one when it
 * returned, meant every deck switch rebuilt the glyph atlas, painted a frame
 * through the DOM renderer, and could re-measure the grid a column off — which
 * made the agent redraw its whole screen. That was the flicker.
 *
 * So a pane keeps its context after it is hidden. Contexts are reclaimed only
 * when the pool is full, from whichever hidden pane was on screen longest ago,
 * and flipping between decks never touches the renderer at all.
 */
const MAX_GPU_TERMINALS = 12;

interface GpuSlot {
  attached: boolean;
  visible: boolean;
  attach: () => void;
  detach: () => void;
}

let webglUnsupported = false;

interface TerminalFindApi {
  open: () => void;
  close: () => void;
  findNext: (term?: string) => boolean;
  findPrevious: (term?: string) => boolean;
}

interface TerminalSlot {
  term: Terminal;
  search: SearchAddon;
  find: { current: TerminalFindApi };
}

/** Live terminals by pane id, for the things a menu can ask one to do. */
const terminals = new Map<string, TerminalSlot>();

function searchOptions(incremental: boolean, caseSensitive: boolean) {
  return {
    incremental,
    caseSensitive,
    decorations: TERMINAL_SEARCH_DECORATIONS,
  };
}

/**
 * The bottom of a pane's screen as plain text, trailing blank rows dropped.
 * `null` when the pane has no terminal. This is what the main agent reads.
 * It comes from Rust's copy, so a pane in another window — or in none — reads
 * the same as one drawn here.
 */
export async function terminalText(paneId: string, lines: number): Promise<string | null> {
  return ptyText(paneId, lines).catch(() => null);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A pane this window is not drawing is typed into through Rust; the main
 * window still has to hear the keystrokes, the way `onData` would tell it. */
function noteRemoteInput(paneId: string, data: string) {
  useKeel.getState().noteActivity(paneId, "input", data);
}

/**
 * Type into a pane as a paste followed by Enter — the same path a person's
 * paste takes, so bracketed paste and turn tracking both see it. The Enter
 * goes separately, late enough that a TUI reads it as a submit rather than a
 * newline inside the paste.
 *
 * Nothing is typed into an agent pane whose agent has not been seen running
 * (`agentMissing`): it would go to the shell. Callers say why first.
 *
 * One typer holds a pane from its paste to its Enter (`withTypingLock`);
 * another waits its turn rather than paste into the middle.
 */
export async function terminalType(
  paneId: string,
  text: string,
  submit: boolean,
): Promise<boolean> {
  return withTypingLock(paneId, { submit }, () => typeHolding(paneId, text, submit));
}

/** `terminalType`, once this typer holds the pane. */
async function typeHolding(
  paneId: string,
  text: string,
  submit: boolean,
): Promise<boolean> {
  if (agentMissing(paneId)) return false;
  const term = terminals.get(paneId)?.term;
  if (term) {
    if (text) term.paste(pasteable(text));
  } else if (text) {
    const sent = await ptyPaste(paneId, pasteable(text)).catch(() => null);
    if (sent === null) return false;
    noteRemoteInput(paneId, sent);
  } else if ((await ptyQuiet(paneId).catch(() => null)) === null) {
    return false;
  }
  if (submit) {
    await pause(text ? 350 : 0);
    await terminalPress(paneId, "\r");
    // A pane drawn here is titled from what its terminal sent, the paste
    // included. One drawn in no window, or another, never had it go through
    // a terminal here, so it is titled from the prompt directly.
    if (!term && text) useKeel.getState().autoTitlePane(paneId, text, "prompt");
  }
  return true;
}

/**
 * Send raw key bytes to a pane, as if pressed: Esc, Ctrl+C, arrows. They go
 * through `input`, not `paste`, so a TUI sees keys rather than text.
 */
export async function terminalPress(paneId: string, data: string): Promise<boolean> {
  const term = terminals.get(paneId)?.term;
  if (term) {
    term.input(data);
    return true;
  }
  if ((await ptyQuiet(paneId).catch(() => null)) === null) return false;
  await writePty(paneId, data);
  noteRemoteInput(paneId, data);
  return true;
}

/**
 * Resolve once a pane has a terminal and its output has gone quiet: a freshly
 * started agent has drawn its prompt and is waiting. False if it never did.
 */
export async function terminalSettled(
  paneId: string,
  { minMs = 2500, quietMs = 1200, maxMs = 30_000 } = {},
): Promise<boolean> {
  const started = Date.now();
  for (;;) {
    const now = Date.now();
    if (now - started > maxMs) return false;
    const quiet = await ptyQuiet(paneId).catch(() => null);
    // It has printed since we started waiting (a pane that never printed
    // reports an enormous number), and has been quiet long enough since.
    const printed = quiet !== null && quiet < now - started;
    if (printed && now - started >= minMs && quiet >= quietMs) return true;
    await pause(quiet === null ? 100 : 150);
  }
}

/**
 * Resolve once a pane's output has paused for `quietMs`, or after `maxMs`
 * whatever it is doing. Agents repaint by rewriting only the cells that
 * changed, so a screen read mid-repaint mixes two frames (letters of the new
 * one over the old: "errlr" for "error"), and one read the instant a turn
 * ends still shows the spinner of the hook that reported it. Read after the
 * pause instead.
 */
export async function terminalQuiet(
  paneId: string,
  { quietMs, maxMs }: { quietMs: number; maxMs: number },
): Promise<void> {
  const started = Date.now();
  for (;;) {
    const quiet = await ptyQuiet(paneId).catch(() => null);
    if (quiet === null || quiet >= quietMs || Date.now() - started >= maxMs) return;
    await pause(Math.min(50, quietMs));
  }
}

/** Clipboard, buffer and scrollback-find commands for one pane's terminal. */
export function terminalCommands(paneId: string) {
  const slot = () => terminals.get(paneId);
  const term = () => slot()?.term;
  const api = () => slot()?.find.current;
  return {
    hasSelection: () => term()?.hasSelection() ?? false,
    selection: () => term()?.getSelection() ?? "",
    copy: () => {
      const current = term();
      if (current?.hasSelection()) {
        void navigator.clipboard.writeText(current.getSelection()).catch(() => {});
      }
      current?.focus();
    },
    paste: () => {
      // What Ctrl+V does: the text, or a screenshot saved and its path pasted
      // (see `readClipboardPaste`). `paste` goes through the same path as
      // typing, bracketed when the program asked for that.
      void readClipboardPaste(navigator.clipboard)
        .then((got) => {
          if (!got) return;
          if ("text" in got) term()?.paste(pasteable(got.text));
          else void pasteFiles(paneId, got.files, (text) => term()?.paste(text));
        })
        .catch(() => {});
      term()?.focus();
    },
    selectAll: () => {
      term()?.selectAll();
      term()?.focus();
    },
    clear: () => {
      term()?.clear();
      // Rust's copy as well, or the history comes back the next time the
      // pane is drawn, and the main agent goes on reading it.
      void clearPty(paneId).catch(() => {});
      term()?.focus();
    },
    /** Arm "send the next key to the terminal" for this pane (see `passKey`). */
    passNextKey: () => {
      // Once the menu has closed and handed focus back, so nothing pulls
      // focus out of the pane again, which would disarm it.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const current = term();
          if (!current) return;
          current.focus();
          armPassKey(paneId);
        }),
      );
    },
    find: () => {
      api()?.open();
    },
    findNext: (query?: string) => api()?.findNext(query) ?? false,
    findPrevious: (query?: string) => api()?.findPrevious(query) ?? false,
    closeFind: () => {
      api()?.close();
    },
  };
}

const gpu = (() => {
  // Map order doubles as recency: the most recently shown pane is last.
  const slots = new Map<string, GpuSlot>();

  function evict() {
    let attached = 0;
    for (const slot of slots.values()) if (slot.attached) attached += 1;
    for (const slot of slots.values()) {
      if (attached <= MAX_GPU_TERMINALS) return;
      if (slot.attached && !slot.visible) {
        slot.detach();
        attached -= 1;
      }
    }
  }

  return {
    register(paneId: string, slot: GpuSlot) {
      slots.set(paneId, slot);
    },
    unregister(paneId: string) {
      slots.delete(paneId);
    },
    setVisible(paneId: string, visible: boolean) {
      const slot = slots.get(paneId);
      if (!slot) return;
      slot.visible = visible;
      if (!visible) return;
      slots.delete(paneId);
      slots.set(paneId, slot);
      if (!slot.attached) slot.attach();
      evict();
    },
  };
})();

/**
 * Read the locked `--keel-term-*` / `--keel-ansi-*` palette out of CSS.
 *
 * The background is the pane's own solid colour, not transparent. WebGL can
 * only rasterise glyphs cleanly onto an opaque ground; over a transparent one
 * text loses its antialiasing and turns thin and ragged.
 */
function keelTerminalTheme(): ITheme {
  const s = getComputedStyle(document.documentElement);
  const v = (name: string) => s.getPropertyValue(name).trim();
  return {
    background: v("--keel-term-solid"),
    foreground: v("--keel-term-fg"),
    cursor: v("--keel-term-cursor"),
    cursorAccent: v("--keel-term-solid"),
    selectionBackground: v("--keel-term-selection"),
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.10)",
    scrollbarSliderHoverBackground: "rgba(255, 255, 255, 0.18)",
    scrollbarSliderActiveBackground: "rgba(255, 255, 255, 0.24)",
    black: v("--keel-ansi-black"),
    red: v("--keel-ansi-red"),
    green: v("--keel-ansi-green"),
    yellow: v("--keel-ansi-yellow"),
    blue: v("--keel-ansi-blue"),
    magenta: v("--keel-ansi-magenta"),
    cyan: v("--keel-ansi-cyan"),
    white: v("--keel-ansi-white"),
    brightBlack: v("--keel-ansi-bright-black"),
    brightRed: v("--keel-ansi-bright-red"),
    brightGreen: v("--keel-ansi-bright-green"),
    brightYellow: v("--keel-ansi-bright-yellow"),
    brightBlue: v("--keel-ansi-bright-blue"),
    brightMagenta: v("--keel-ansi-bright-magenta"),
    brightCyan: v("--keel-ansi-bright-cyan"),
    brightWhite: v("--keel-ansi-bright-white"),
  };
}

export interface TerminalSurfaceProps {
  paneId: string;
  /**
   * Which of the pane's processes to draw. The supervisor starts each one
   * (`src/lib/supervisor.ts`); this only attaches to it, and bumping it
   * attaches to the next, below what the last one left.
   */
  generation: number;
  /** On the active deck of the active project — i.e. actually on screen. */
  visible: boolean;
  focused: boolean;
  /** Keystrokes, resizes and (re)starts — the things output is a reply to. */
  onActivity?: ((paneId: string, kind: PaneActivity, data?: string) => void) | undefined;
  onFocus: (paneId: string) => void;
  /**
   * A prompt was submitted. Titles and folders the shell reports come from
   * Rust to the main window directly, whichever window is drawing the pane.
   */
  onTitle?: ((paneId: string, title: string, source: TitleSource) => void) | undefined;
}

/**
 * Memoised so the pane around it can re-render freely — hovering, opening a
 * menu — without dragging React through the terminal every time.
 */
export const TerminalSurface = memo(function TerminalSurface({
  paneId,
  generation,
  visible,
  focused,
  onActivity,
  onFocus,
  onTitle,
}: TerminalSurfaceProps) {
  const spawnAllowed = useKeel((state) => state.vpn.spawnAllowed);
  const autoConnect = useKeel((state) => state.vpn.autoConnect);
  const vpnPhase = useKeel((state) => state.vpn.phase);
  const vpnError = useKeel((state) => state.vpn.error);
  const proxyPort = useKeel((state) => state.vpn.proxyPort);
  const record = useKeel((state) => {
    const spawned = state.spawned[paneId];
    return spawned?.generation === generation ? spawned : null;
  });
  // Connect-on-launch holds new shells only while the tunnel is still being
  // attempted. An error or idle phase must never block terminals from loading.
  const launchHold = autoConnect && vpnPhase === "connecting";
  const restoring = useKeel((state) =>
    state.restoreStatus === "restoring" && paneId in state.restorePanes,
  );
  const [attachedGeneration, setAttachedGeneration] = useState<number | null>(null);
  const starting = attachedGeneration !== generation;
  const vpnWait = starting && !record && (!spawnAllowed || launchHold);
  const spawnError = starting ? (record?.error ?? null) : null;
  const needsVpnRestart =
    !starting && vpnPhase === "connected" &&
    proxyPort !== null && (record?.proxyPort ?? null) !== proxyPort;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchResults, setSearchResults] = useState({
    resultIndex: -1,
    resultCount: 0,
  });
  const searchOpenRef = useRef(false);
  const searchTermRef = useRef("");
  const searchCaseRef = useRef(false);
  const pendingFindFocus = useRef(false);
  searchOpenRef.current = searchOpen;
  searchTermRef.current = searchTerm;
  searchCaseRef.current = searchCaseSensitive;
  const findApi = useRef<TerminalFindApi>({
    open: () => {},
    close: () => {},
    findNext: () => false,
    findPrevious: () => false,
  });
  /** Wired up by the setup effect; the later effects only ever call these. */
  const actions = useRef({
    refit: () => {},
    syncPty: () => {},
    show: (_visible: boolean) => {},
    flushPaint: () => {},
  });
  /** The size the PTY was last told about, and whether there is a PTY to tell. */
  const pty = useRef({ ready: false, cols: 0, rows: 0 });
  /** The channel this window's output arrives on, so leaving can let it go. */
  const output = useRef<OutputChannel | null>(null);
  const promptDraft = useRef(createPromptDraft());
  // Latest callbacks without re-running the setup effect.
  const handlers = useRef({
    onActivity,
    onFocus,
    onTitle,
  });
  handlers.current = { onActivity, onFocus, onTitle };

  const runFind = (
    direction: "next" | "previous",
    query: string | undefined,
    incremental: boolean,
  ): boolean => {
    const addon = searchAddonRef.current;
    if (!addon) return false;
    const needle = query ?? searchTermRef.current;
    if (query !== undefined) {
      searchTermRef.current = query;
      setSearchTerm(query);
    }
    if (!needle) {
      findApi.current.open();
      return false;
    }
    const options = searchOptions(incremental, searchCaseRef.current);
    return direction === "next"
      ? addon.findNext(needle, options)
      : addon.findPrevious(needle, options);
  };

  findApi.current = {
    open: () => {
      pendingFindFocus.current = true;
      searchOpenRef.current = true;
      setSearchOpen(true);
      if (searchInputRef.current) {
        pendingFindFocus.current = false;
        searchInputRef.current.focus();
        searchInputRef.current.select();
      }
      const needle = searchTermRef.current;
      if (needle) {
        searchAddonRef.current?.findNext(
          needle,
          searchOptions(true, searchCaseRef.current),
        );
      }
    },
    close: () => {
      pendingFindFocus.current = false;
      searchOpenRef.current = false;
      setSearchOpen(false);
      searchAddonRef.current?.clearDecorations();
      setSearchResults({ resultIndex: -1, resultCount: 0 });
      termRef.current?.focus();
    },
    findNext: (query?: string) => {
      const needle = query ?? searchTermRef.current;
      if (needle && !searchOpenRef.current) {
        searchOpenRef.current = true;
        setSearchOpen(true);
      }
      return runFind("next", query, false);
    },
    findPrevious: (query?: string) => {
      const needle = query ?? searchTermRef.current;
      if (needle && !searchOpenRef.current) {
        searchOpenRef.current = true;
        setSearchOpen(true);
      }
      return runFind("previous", query, false);
    },
  };

  useLayoutEffect(() => {
    if (!searchOpen || !pendingFindFocus.current) return;
    pendingFindFocus.current = false;
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [searchOpen]);

  // 1. Create the terminal and everything that lives exactly as long as it does.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;

    // Font, size, line height and cursor come from the preferences (their
    // defaults, and why — 15px, a line height of exactly 1 — are in
    // `lib/settings.ts`); `watchTerminalLook` below keeps them current.
    const look = terminalLook();
    const term = new Terminal({
      allowProposedApi: true,
      fontFamily: look.fontFamily,
      fontSize: look.fontSize,
      lineHeight: look.lineHeight,
      letterSpacing: 0,
      cursorBlink: look.cursorBlink,
      cursorStyle: look.cursorStyle,
      cursorWidth: 2,
      cursorInactiveStyle: "outline",
      // Nerd Font icons are wider than a cell. Squeeze them into it rather than
      // let them paint over the next character.
      rescaleOverlappingGlyphs: true,
      scrollback: 20_000,
      // Left at 1: the palette is locked so agents' colours read true, and
      // contrast correction would quietly shift them.
      minimumContrastRatio: 1,
      // Known up front so the scrollback heuristics apply from the first byte;
      // the build number is filled in below once the webview reports it.
      ...(isWindows ? { windowsPty: { backend: "conpty" as const } } : {}),
      theme: keelTerminalTheme(),
    });

    const links = attachTerminalLinks(term, paneId);
    const search = new SearchAddon();
    term.loadAddon(search);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";

    term.open(host);
    const paint = paintSwitch(term);

    // In use — the keyboard is in this pane, or the pointer is over it — it
    // repaints every frame. Otherwise on the background beat.
    const paced = pacedPainting(term);
    const pane = host.closest<HTMLElement>("[data-terminal-pane]") ?? host;
    let pointed = false;
    const syncUse = () =>
      paced?.setUsed(
        pointed || (document.hasFocus() && pane.contains(document.activeElement)),
      );
    const pointIn = () => {
      pointed = true;
      syncUse();
    };
    const pointOut = () => {
      pointed = false;
      syncUse();
    };
    pane.addEventListener("pointerenter", pointIn);
    pane.addEventListener("pointerleave", pointOut);
    pane.addEventListener("focusin", syncUse);
    pane.addEventListener("focusout", syncUse);
    window.addEventListener("focus", syncUse);
    window.addEventListener("blur", syncUse);
    syncUse();
    // A resize blanks the canvas before it repaints; do not leave it blank
    // until the next beat. (Registered after xterm's own resize handling.)
    const resized = term.onResize(() => paced?.flush());
    termRef.current = term;
    searchAddonRef.current = search;
    terminals.set(paneId, { term, search, find: findApi });
    const results = search.onDidChangeResults((event) => {
      setSearchResults({
        resultIndex: event.resultIndex,
        resultCount: event.resultCount,
      });
    });

    void windowsPtyInfo.then((info) => {
      if (!disposed && info) term.options.windowsPty = info;
    });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    // CSS size of the host the last time the grid was recelled. Used to scale
    // the existing canvas during a live resize instead of blanking it.
    let lastFit = { w: 0, h: 0 };
    // On screen. Effect 2 keeps this current; until it runs, assume not.
    let shown = false;

    const syncPty = () => {
      const current = pty.current;
      if (!current.ready) return;
      if (term.cols === current.cols && term.rows === current.rows) return;
      current.cols = term.cols;
      current.rows = term.rows;
      void resizePty(paneId, term.cols, term.rows).catch(() => {});
    };

    const clearPreviewScale = () => {
      const el = term.element;
      if (!el) return;
      el.style.transform = "";
      el.style.transformOrigin = "";
    };

    const commitFit = () => {
      if (disposed) return;
      // A hidden pane measures zero; fitting then would collapse the grid to 1x1.
      if (host.clientWidth === 0 || host.clientHeight === 0) return;
      clearPreviewScale();
      const size = proposeGrid(term, host);
      if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) {
        return;
      }
      // Resize in place — FitAddon.fit() calls renderService.clear() first,
      // which is the blank frame you see on every recell.
      if (size.cols !== term.cols || size.rows !== term.rows) {
        handlers.current.onActivity?.(paneId, "resize");
        term.resize(size.cols, size.rows);
      }
      lastFit = { w: host.clientWidth, h: host.clientHeight };
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(syncPty, PTY_RESIZE_DELAY_MS);
    };

    const refit = (mode: "live" | "commit" = "commit") => {
      if (disposed) return;
      if (host.clientWidth === 0 || host.clientHeight === 0) return;
      // A hidden pane keeps the grid it has until it is shown again (effect 2
      // refits then). Grid and PTY still agree, so nothing garbles, and a
      // window resize no longer reflows the scrollback of every terminal in
      // the app and makes every agent behind it repaint. The very first fit
      // still happens, so a pane restored on a hidden deck starts the right size.
      if (!shown && lastFit.w > 0) return;

      if (mode === "live" && lastFit.w > 0 && lastFit.h > 0) {
        const sx = host.clientWidth / lastFit.w;
        const sy = host.clientHeight / lastFit.h;
        const stretched =
          !Number.isFinite(sx) ||
          !Number.isFinite(sy) ||
          Math.abs(sx - 1) > STRETCH_LIMIT ||
          Math.abs(sy - 1) > STRETCH_LIMIT;
        if (!stretched) {
          const el = term.element;
          if (el) {
            el.style.transform = `scale(${sx}, ${sy})`;
            el.style.transformOrigin = "0 0";
          }
          clearTimeout(fitTimer);
          fitTimer = setTimeout(commitFit, FIT_SETTLE_MS);
          return;
        }
      }

      clearTimeout(fitTimer);
      commitFit();
    };

    actions.current = {
      refit: () => refit("commit"),
      syncPty,
      show: (visible) => {
        shown = visible;
        paint?.(visible);
      },
      flushPaint: () => paced?.flush(),
    };

    let webgl: WebglAddon | null = null;
    const slot: GpuSlot = {
      attached: false,
      visible: false,
      attach() {
        if (webglUnsupported || disposed) return;
        try {
          const addon = new WebglAddon();
          addon.onContextLoss(() => {
            if (webgl === addon) slot.detach();
          });
          term.loadAddon(addon);
          webgl = addon;
          slot.attached = true;
        } catch {
          // No WebGL here; the DOM renderer carries on, and nobody retries.
          webglUnsupported = true;
        }
        // The renderers measure cells slightly differently, so every swap is
        // followed by a refit. Skipping that is how the grid ends up a column off.
        refit();
        // The new renderer starts blank.
        paced?.flush();
      },
      detach() {
        const addon = webgl;
        webgl = null;
        slot.attached = false;
        addon?.dispose();
        refit();
        paced?.flush();
      },
    };
    gpu.register(paneId, slot);

    const layout = new ResizeObserver(() => refit("live"));
    layout.observe(host);
    refit("commit");

    let writes: Promise<void> = Promise.resolve();
    const typed = term.onData((data) => {
      if (pty.current.ready) {
        handlers.current.onActivity?.(paneId, "input", data);
        const brief = promptDraft.current.push(data);
        if (brief) handlers.current.onTitle?.(paneId, brief, "prompt");
      }
      // Startup cursor/device queries also arrive here, sometimes before the
      // spawn promise settles. The shell still needs those replies.
      writes = writes.catch(() => {}).then(() => writePty(paneId, data));
      void writes;
    });

    const textarea = term.textarea;
    const noteFocus = () => handlers.current.onFocus(paneId);
    textarea?.addEventListener("focus", noteFocus);

    // Paste. Left alone, xterm turns Ctrl+V into a raw ^V byte and cancels the
    // browser's paste, so text only ever arrived in shells that read the
    // clipboard themselves (PSReadLine) and never in an agent. Handing the chord
    // back to the browser fires a real paste event, which xterm sends on as
    // text — bracketed, when the program asked for that. Ctrl+Shift+V and
    // Shift+Insert go the same way.
    //
    // Copy, and Shift+Enter in an agent, are claimed here too (see
    // `terminalKeys`). Each calls preventDefault: a keydown xterm is told to
    // skip still produces the browser's keypress, and for Enter xterm would
    // send that on as CR after all.
    //
    // Find is the same idea: Ctrl+F (and, while the bar is open, Ctrl+G / F3)
    // must not become ^F / ^G or an escape sequence. They only run while this
    // textarea is focused, so they cannot steal Ctrl+F from CodeMirror.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      // "Send the next key to the terminal" let this one through: the program
      // gets it exactly as xterm encodes it, whatever Keel would make of it.
      if (wasPassedOn(event)) return true;
      const own = terminalKeyAction(event, {
        selection: term.hasSelection(),
        agent: event.key === "Enter" && paneRunsAgent(paneId),
      });
      if (own === "paste") return false;
      if (own === "copy") {
        event.preventDefault();
        copySelection(term);
        return false;
      }
      if (own === "newline") {
        event.preventDefault();
        term.input(AGENT_NEWLINE);
        return false;
      }
      const action = terminalFindAction(event, searchOpenRef.current);
      if (!action) return true;
      event.preventDefault();
      if (action === "open") findApi.current.open();
      else if (action === "next") findApi.current.findNext();
      else findApi.current.findPrevious();
      return false;
    });

    // A clipboard holding only an image — a screenshot — has no text for xterm
    // to paste. It is saved as a file and its path pasted instead: every agent
    // CLI reads an image from a path, and few take one off the clipboard.
    const pasteImage = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (!data || data.getData("text/plain")) return;
      const files = filesOf(data);
      if (files.length === 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void pasteFiles(paneId, files, (text) => term.paste(text));
    };
    const pasteCap = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (!data) return;
      const text = data.getData("text/plain");
      if (!text || text.length <= PASTE_MAX_CHARS) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      term.paste(pasteable(text));
    };
    textarea?.addEventListener("paste", pasteCap, true);
    textarea?.addEventListener("paste", pasteImage, true);

    // Theme / class changes update the palette in place — never remount xterm.
    const palette = new MutationObserver(() => {
      term.options.theme = keelTerminalTheme();
    });
    palette.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    // A new look from the preferences (or reduced motion stilling the cursor)
    // reaches every terminal in the same tick, once the settings hold still.
    // A new cell size goes through `refit` like any other resize: one grid
    // change here, one PTY resize after it. A hidden pane catches up when shown.
    const stopLookWatch = watchTerminalLook((next, cellChanged) => {
      term.options.fontFamily = next.fontFamily;
      term.options.fontSize = next.fontSize;
      term.options.lineHeight = next.lineHeight;
      term.options.cursorStyle = next.cursorStyle;
      term.options.cursorBlink = next.cursorBlink;
      if (cellChanged) refit("commit");
    });

    return () => {
      disposed = true;
      // The process carries on; Rust keeps its screen until a window — this
      // one later, or another — attaches again.
      const leaving = output.current;
      output.current = null;
      if (leaving) void detachPty(paneId, leaving).catch(() => {});
      gpu.unregister(paneId);
      terminals.delete(paneId);
      searchAddonRef.current = null;
      results.dispose();
      clearTimeout(resizeTimer);
      clearTimeout(fitTimer);
      clearPreviewScale();
      layout.disconnect();
      palette.disconnect();
      stopLookWatch();
      pane.removeEventListener("pointerenter", pointIn);
      pane.removeEventListener("pointerleave", pointOut);
      pane.removeEventListener("focusin", syncUse);
      pane.removeEventListener("focusout", syncUse);
      window.removeEventListener("focus", syncUse);
      window.removeEventListener("blur", syncUse);
      resized.dispose();
      paced?.dispose();
      textarea?.removeEventListener("focus", noteFocus);
      textarea?.removeEventListener("paste", pasteCap, true);
      textarea?.removeEventListener("paste", pasteImage, true);
      links.dispose();
      typed.dispose();
      term.dispose();
      termRef.current = null;
      actions.current = {
        refit: () => {},
        syncPty: () => {},
        show: () => {},
        flushPaint: () => {},
      };
    };
  }, [paneId]);

  // 2. Painting and GPU rendering follow visibility; the `gpu` pool above
  //    decides when a context is taken and when it is reclaimed. Painting is
  //    switched on first, so the renderer a returning pane attaches draws.
  //    Coming back on screen, force a redraw so a compositor that discarded the
  //    hidden canvas does not show one blank frame, and catch the grid up with
  //    any resize it sat out.
  useEffect(() => {
    actions.current.show(visible);
    gpu.setVisible(paneId, visible);
    if (!visible) return;
    const term = termRef.current;
    if (term) term.refresh(0, term.rows - 1);
    actions.current.refit();
    actions.current.flushPaint();
  }, [paneId, visible]);

  // 3. Draw the pane's process. The supervisor starts it; this attaches, as
  // soon as it exists, and is sent a replay of its screen and scrollback before
  // anything new. A restart bumps the generation and attaches to the next
  // process, whose terminal is the same one: the replay has the old output
  // above the new, so the xterm starts over from it rather than doubling it.
  //
  // Re-runs only when the generation changes. A second run for the same one
  // would replay the screen twice.
  useEffect(() => {
    let cancelled = false;
    let attaching = false;
    const term = termRef.current;
    if (!term) return;
    promptDraft.current.reset();

    const isCurrent = () => !cancelled &&
      (useKeel.getState().generations[paneId] ?? 0) === generation;
    const write = (bytes: Uint8Array) => {
      if (!isCurrent()) return;
      try {
        term.write(bytes);
      } catch {
        // xterm throws once its ~50 MB write buffer is full. Drop the chunk.
      }
    };

    const attach = async () => {
      if (attaching || !isCurrent()) return;
      attaching = true;
      const attachment = await attachPty(paneId, generation, write).catch(() => null);
      attaching = false;
      if (!attachment) return;
      if (!isCurrent()) {
        void detachPty(paneId, attachment.channel).catch(() => {});
        return;
      }
      stopWaiting();
      const leaving = output.current;
      output.current = attachment.channel;
      if (leaving) void detachPty(paneId, leaving).catch(() => {});
      pty.current.ready = false;
      const { cols, rows } = attachment.attached;
      // The replay is drawn at the size Rust's grid is; only once it has been
      // parsed does this window fit it, and that resize has the program repaint.
      term.reset();
      if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
      attachment.release();
      term.write("", () => {
        if (!isCurrent()) return;
        pty.current = { ready: true, cols, rows };
        actions.current.refit();
        actions.current.syncPty();
      });
      setAttachedGeneration(generation);
    };

    // Not started yet: the supervisor says when it is.
    const spawned = onPtySpawned((id, started) => {
      if (id === paneId && started === generation) void attach();
    });
    // And in case that was missed, look again now and then until attached —
    // unless it failed to start, which is final for this generation: "Try
    // again" restarts the pane, a new generation and a new run of this effect.
    const failed = () => {
      const record = useKeel.getState().spawned[paneId];
      return record?.generation === generation && record.error !== undefined;
    };
    const retry = setInterval(() => {
      if (failed()) stopWaiting();
      else void attach();
    }, 1_000);
    const stopWaiting = () => {
      clearInterval(retry);
      void spawned.then((stop) => stop());
    };
    void attach();

    return () => {
      cancelled = true;
      stopWaiting();
    };
  }, [paneId, generation]);

  // 4. Focus follows the layout, so keystrokes land where the border says.
  // Leave the caret in the find field if that is what just received the click.
  useEffect(() => {
    if (!focused) return;
    const bar = searchInputRef.current?.closest("[role='search']");
    if (bar?.contains(document.activeElement)) return;
    termRef.current?.focus();
  }, [focused]);

  return (
    // `isolate` keeps xterm's z-indexed layers from stacking over the header.
    <div
      className="relative isolate flex h-full w-full flex-col overflow-hidden"
      data-terminal-pane={paneId}
      onMouseDown={() => onFocus(paneId)}
    >
      {needsVpnRestart ? (
        <div role="status" className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-[color:var(--keel-term-solid)] px-3 py-2 text-body text-dim">
          <span>Restart this terminal to use the connected VPN.</span>
          <button
            type="button"
            className="k-tag shrink-0"
            onClick={() => useKeel.getState().restartPane(paneId)}
          >
            Restart terminal
          </button>
        </div>
      ) : null}
      {/* Alacritty's 10px inset, so text never touches the pane's edge. It is
          painted by the pane, which is the terminal's own colour. */}
      <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden p-[10px]">
        {searchOpen ? (
          <TerminalSearch
            value={searchTerm}
            onValueChange={(value) => {
              searchTermRef.current = value;
              setSearchTerm(value);
              const addon = searchAddonRef.current;
              if (!addon) return;
              if (!value) {
                addon.clearDecorations();
                setSearchResults({ resultIndex: -1, resultCount: 0 });
                return;
              }
              addon.findNext(value, searchOptions(true, searchCaseRef.current));
            }}
            caseSensitive={searchCaseSensitive}
            onCaseSensitiveChange={(value) => {
              searchCaseRef.current = value;
              setSearchCaseSensitive(value);
              const needle = searchTermRef.current;
              if (!needle) return;
              searchAddonRef.current?.findNext(
                needle,
                searchOptions(true, value),
              );
            }}
            resultIndex={searchResults.resultIndex}
            resultCount={searchResults.resultCount}
            onNext={() => findApi.current.findNext()}
            onPrevious={() => findApi.current.findPrevious()}
            onClose={() => findApi.current.close()}
            inputRef={searchInputRef}
          />
        ) : null}
        <div ref={hostRef} className="min-h-0 w-full flex-1 overflow-hidden" />
      </div>
      <TerminalDrop
        paneId={paneId}
        onInsert={(text) => {
          termRef.current?.paste(text);
          termRef.current?.focus();
        }}
      />
      {starting ? (
        <div className="absolute inset-0 z-10 grid place-items-center bg-[color:var(--keel-term-solid)]">
          <div role="status" className="flex max-w-64 flex-col items-center gap-2 px-4 text-center">
            {spawnError || (vpnPhase === "error" && vpnWait) ? null : (
              <LoaderCircle aria-hidden className="size-5 text-faint motion-safe:animate-spin" />
            )}
            <p className="text-row font-medium text-dim">
              {spawnError
                ? "Couldn't start this terminal"
                : vpnWait
                  ? vpnPhase === "error"
                    ? "VPN didn't connect"
                    : "Waiting for VPN…"
                  : restoring
                    ? "Restoring terminal…"
                    : "Starting terminal…"}
            </p>
            <p className="max-h-28 overflow-y-auto text-body leading-relaxed break-words text-faint">
              {spawnError
                ? spawnError
                : vpnWait
                  ? vpnPhase === "error"
                    ? (vpnError ?? "The private tunnel did not come up.")
                    : autoConnect
                      ? "This terminal will start when the VPN is connected."
                      : "This terminal will start when the connection attempt finishes."
                  : "Opening the shell and preparing your session."}
            </p>
            {spawnError ? (
              <button
                type="button"
                className="k-tag mt-1"
                onClick={() => useKeel.getState().restartPane(paneId)}
              >
                Try again
              </button>
            ) : null}
            {vpnWait ? (
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                {vpnPhase === "error" ? (
                  <button
                    type="button"
                    className="k-tag"
                    onClick={() => void useKeel.getState().connectVpn()}
                  >
                    Try again
                  </button>
                ) : null}
                <button
                  type="button"
                  className="k-tag"
                  onClick={() => useKeel.getState().openVpnSettings()}
                >
                  VPN settings
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});
