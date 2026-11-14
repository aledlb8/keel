/**
 * Preferences, applied.
 *
 * `lib/settings.ts` says what the settings are; this makes them true in the
 * window it runs in. Every window starts it (`main.tsx`) — the main one, each
 * screen, the board — because each has its own terminals, editors and fade,
 * and each reads the same settings: the main window's store owns them and the
 * mirror carries them to the rest, like any other state. Nothing here writes
 * the settings except quiet mode running out, and only the main window does
 * that.
 *
 * Terminals do not watch the store themselves: `watchTerminalLook` hands all
 * of them a new look at once, after the settings stop moving (see
 * `lib/terminalLook.ts` for why that matters).
 */

import { setAlertPreferences } from "../lib/agentNotify.ts";
import { remeasureEditors } from "../lib/editorViews.ts";
import { choiceInstalled } from "../lib/fontProbe.ts";
import { askMain } from "../lib/mirror.ts";
import { onReducedMotionChange, prefersReducedMotion } from "../lib/motion.ts";
import { setPaneFont } from "../lib/paneSize.ts";
import { MAIN_WINDOW } from "../lib/screens.ts";
import {
  DEFAULT_FONT,
  DEFAULT_SETTINGS,
  cursorBlinks,
  editorFontSize,
  fontChoice,
  fontStack,
  nextMorning,
  quietActive,
  zoomFontSize,
  type Settings,
} from "../lib/settings.ts";
import { setLinkClick } from "../lib/terminalLinkProvider.ts";
import { LookChannel, type LookListener, type TerminalLook } from "../lib/terminalLook.ts";
import { setAwayDelay } from "../lib/windowFocus.ts";
import { focusWindow } from "../lib/windows.ts";
import { useKeel } from "./store.ts";

// ---- The terminals' look -------------------------------------------------------

let defaultStack: string | null = null;

/** `--keel-font-term`, the stack terminals use when no font is chosen. */
export function defaultTerminalStack(): string {
  if (defaultStack) return defaultStack;
  if (typeof document === "undefined") return "monospace";
  defaultStack =
    getComputedStyle(document.documentElement).getPropertyValue("--keel-font-term").trim() ||
    "monospace";
  return defaultStack;
}

/**
 * The chosen font if this machine has it, else the default. A family saved on
 * another machine, or uninstalled since, falls back to the default rather than
 * to whatever the browser would pick.
 */
export function effectiveFont(id: string): string {
  const choice = fontChoice(id);
  return choice && choiceInstalled(choice) ? choice.id : DEFAULT_FONT;
}

/** How terminals should look under these settings, in this window, right now. */
export function terminalLook(settings: Settings = useKeel.getState().settings): TerminalLook {
  const terminal = settings.terminal;
  return {
    fontFamily: fontStack(effectiveFont(terminal.fontFamily), defaultTerminalStack()),
    fontSize: terminal.fontSize,
    lineHeight: terminal.lineHeight,
    cursorStyle: terminal.cursorStyle,
    // A blinking cursor is motion; with motion reduced it holds still.
    cursorBlink: cursorBlinks(terminal, prefersReducedMotion()),
  };
}

const looks = new LookChannel(
  () => terminalLook(),
  (look) => {
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    // The bundled face is a web font that loads on first use. Measured before
    // it arrives, every cell would be the fallback's size.
    return fonts && typeof fonts.load === "function"
      ? fonts.load(`${look.fontSize}px ${look.fontFamily}`)
      : null;
  },
);
let stopLookSources: (() => void) | null = null;

/**
 * Be handed every new look the terminals should take, all of them in the
 * same tick once the settings hold still, with whether the cell changed.
 * Returns the unsubscribe.
 */
export function watchTerminalLook(listener: LookListener): () => void {
  const stop = looks.listen(listener);
  if (!stopLookSources) {
    const stopStore = useKeel.subscribe((state, previous) => {
      if (state.settings.terminal !== previous.settings.terminal) looks.changed();
    });
    const stopMotion = onReducedMotionChange(() => looks.changed());
    stopLookSources = () => {
      stopStore();
      stopMotion();
    };
  }
  return () => {
    stop();
    if (looks.size === 0 && stopLookSources) {
      stopLookSources();
      stopLookSources = null;
    }
  };
}

// ---- Everything else -------------------------------------------------------------

function applyWindow(settings: Settings) {
  const body = typeof document !== "undefined" ? document.body : null;
  if (!body) return;
  const { idleFade, idleDelay, idleOpacity } = settings.window;
  setAwayDelay(idleDelay * 1000);
  // On the body, not the root: terminals watch the root's style for palette
  // changes, and this is not one. With the fade off, the window still pauses
  // its looping animations while away; only the fade goes.
  const opacity = idleFade ? idleOpacity : 1;
  if (opacity === DEFAULT_SETTINGS.window.idleOpacity) {
    body.style.removeProperty("--keel-idle-opacity");
  } else {
    body.style.setProperty("--keel-idle-opacity", String(opacity));
  }
}

let editorSize: number | null = null;

function applyEditor(settings: Settings) {
  const body = typeof document !== "undefined" ? document.body : null;
  if (!body) return;
  const size = editorFontSize(settings);
  if (size === editorSize) return;
  editorSize = size;
  body.style.setProperty("--keel-editor-size", `${size}px`);
  requestAnimationFrame(() => remeasureEditors());
}

function apply(settings: Settings) {
  setAlertPreferences(settings.alerts);
  setLinkClick(settings.terminal.linkClick);
  applyWindow(settings);
  applyEditor(settings);
  // Terminals about to start on a hidden deck are sized with this font.
  const look = terminalLook(settings);
  setPaneFont(look.fontFamily, look.fontSize, look.lineHeight);
}

/**
 * Apply the settings in this window now and whenever they change. The main
 * window (`owner`) also ends quiet mode when its time is up, so the mark in
 * the status bar goes and the file forgets it.
 */
export function startSettingsEffects(owner: boolean): () => void {
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  const watchQuiet = (settings: Settings) => {
    clearTimeout(quietTimer);
    quietTimer = undefined;
    const { quiet, quietUntil } = settings.alerts;
    if (!owner || !quiet || quietUntil === null) return;
    // Alerts already go by the clock (`quietActive`); this only tidies up.
    // Clamped to what a timer can hold, so a hand-edited file cannot make it
    // fire at once and loop.
    const wait = Math.min(Math.max(0, quietUntil - Date.now()), 2 ** 31 - 1);
    quietTimer = setTimeout(() => {
      const current = useKeel.getState().settings.alerts;
      if (current.quiet && !quietActive(current, Date.now())) {
        useKeel.getState().changeSettings({ alerts: { quiet: false } });
      }
    }, wait);
  };

  const initial = useKeel.getState().settings;
  apply(initial);
  watchQuiet(initial);
  const stop = useKeel.subscribe((state, previous) => {
    if (state.settings === previous.settings) return;
    apply(state.settings);
    if (state.settings.alerts !== previous.settings.alerts) watchQuiet(state.settings);
  });
  return () => {
    stop();
    clearTimeout(quietTimer);
  };
}

// ---- What the keyboard, the menus and the status bar share ----------------------

type ZoomListener = (fontSize: number) => void;
const zoomListeners = new Set<ZoomListener>();

/**
 * One press of a zoom key: a step up or down, or back to the default for 0.
 * Said to `onTerminalZoom` even at either end of the range, so a press that
 * cannot go further still answers.
 */
export function stepTerminalFont(step: -1 | 0 | 1): void {
  const state = useKeel.getState();
  const fontSize = zoomFontSize(state.settings.terminal.fontSize, step);
  if (fontSize !== state.settings.terminal.fontSize) {
    state.changeSettings({ terminal: { fontSize } });
  }
  for (const listener of zoomListeners) listener(fontSize);
}

/** Told on every zoom key pressed in this window, for the size hint. */
export function onTerminalZoom(listener: ZoomListener): () => void {
  zoomListeners.add(listener);
  return () => {
    zoomListeners.delete(listener);
  };
}

/** Quiet mode on — until `until`, or until turned off — or off. */
export function setQuiet(on: boolean, until: number | null = null): void {
  useKeel.getState().changeSettings({
    alerts: on ? { quiet: true, quietUntil: until } : { quiet: false, quietUntil: null },
  });
}

export function toggleQuiet(): void {
  setQuiet(!quietActive(useKeel.getState().settings.alerts, Date.now()));
}

export const QUIET_HOUR_MS = 60 * 60 * 1000;

export function quietForAnHour(): void {
  setQuiet(true, Date.now() + QUIET_HOUR_MS);
}

export function quietUntilMorning(): void {
  setQuiet(true, nextMorning(Date.now()));
}

/** "until 08:00", or "" while quiet lasts until turned off. */
export function quietUntilLabel(until: number | null): string {
  if (until === null) return "";
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(
    until,
  );
  return `until ${time}`;
}

/** The name the main window answers to for "open the preferences" (`runsInMain`). */
export const OPEN_PREFERENCES = "openPreferences";

/** From a screen: the preferences open in the main window, which comes forward. */
export function openPreferencesInMain(): void {
  void focusWindow(MAIN_WINDOW).catch(() => {});
  askMain(OPEN_PREFERENCES, []);
}
