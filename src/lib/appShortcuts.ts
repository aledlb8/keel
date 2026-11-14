/**
 * Global keydown policy that App's capture handler applies before any
 * window-management action. Kept free of React so the rules can be tested
 * without rendering the shell.
 *
 * Two hazards this exists to stop:
 *  - Holding Ctrl+W (or any bound close/split/jump chord) would auto-repeat
 *    and drain panes under a dialog.
 *  - WebView2 treats F5 / Ctrl+R / zoom as browser chrome and would reload
 *    the webview, killing every agent. Native accelerator keys are disabled
 *    separately on Windows; this is the JS layer, including macOS/Linux. The
 *    one exception is Ctrl+R in a terminal where the native guard holds
 *    (`chromeKeyGoesToTerminal`): there it is history search, not a reload.
 */

import {
  bindingFor,
  deckIndexOf,
  matchesBinding,
  matchShortcut,
  type Chord,
} from "./keymap.ts";

/** Enough of a keydown to recognise browser reload/zoom and app chords. */
export type ShortcutEvent = Chord & { repeat?: boolean };

export interface ShortcutGuard {
  modalOpen: boolean;
  /** Overrides `event.repeat` when the caller already read it. */
  repeat?: boolean;
}

/**
 * Window-management actions that must not run while a modal is open.
 * Find in files (and other non-destructive view chords) are not in this set.
 */
export const WINDOW_MANAGEMENT_ACTIONS = new Set<string>([
  "closePane",
  "reopenClosed",
  "splitRight",
  "splitDown",
  "movePane",
  "newDeck",
  "jumpDeck",
  "jumpProject",
  "nextPane",
  "prevPane",
  "focusDirection",
  "goTo",
  "nextWaiting",
  "goBack",
  "goForward",
  "addTerminals",
  "fullscreen",
  "balance",
  "overview",
  // Arms a pane behind the dialog, whose next key is the dialog's anyway.
  "passKey",
  // A dialog over a dialog; the one already open is closed first.
  "openPreferences",
  // Composers of their own; one dialog at a time.
  "followUp",
  "sendToMany",
]);

export function isWindowManagementAction(action: string): boolean {
  return WINDOW_MANAGEMENT_ACTIONS.has(action);
}

/**
 * Bound to one of the window's shortcuts, whatever it would do here. Rename
 * and the pane's menu count (`paneMenu`: the caller's own test, since the
 * context-menu key does too).
 */
export function isShortcutChord(event: Chord, paneMenu: boolean): boolean {
  return paneMenu || matchesBinding(event, bindingFor("rename")) || matchShortcut(event) !== null;
}

/**
 * Actions on the panes of the deck on screen: the focused pane, which pane has
 * the focus, and how the deck is laid out.
 */
export const PANE_ACTIONS = new Set<string>([
  "closePane",
  "fullscreen",
  "splitRight",
  "splitDown",
  "movePane",
  "balance",
  "nextPane",
  "prevPane",
  "focusDirection",
  "passKey",
  "nextTab",
  "prevTab",
  "followUp",
]);

/**
 * A chord that does nothing while the deck overview is open. The overview is
 * an opaque sheet over the canvas, and the keyboard stays in the pane under
 * it, so a pane chord there would close, split, move or focus a pane you
 * cannot see — Ctrl+W closed an idle shell without a word. Rename and the
 * pane's menu are pane chords too (`paneMenu`: the caller's own test, since
 * the context-menu key counts as well). The overview's own keys, and the
 * chords that leave it (a deck number, Back), are not.
 */
export function pausedByOverview(event: Chord, paneMenu: boolean): boolean {
  if (paneMenu || matchesBinding(event, bindingFor("rename"))) return true;
  const matched = matchShortcut(event);
  return matched !== null && PANE_ACTIONS.has(matched.action);
}

/**
 * F5 / Ctrl+F5 / Ctrl+R / Ctrl+Shift+R reload, and Ctrl+plus/minus/0 zoom
 * (the numpad's too), whether or not they match an app shortcut. Cmd is
 * treated like Ctrl so the same intercept covers macOS WebKit.
 */
export function isBrowserChromeKey(event: ZoomKey): boolean {
  if (event.code === "F5") return true;
  if (!(event.ctrlKey || event.metaKey)) return false;
  return event.code === "KeyR" || zoomStep(event) !== null;
}

/** Enough of a keydown to tell a zoom chord: the character as well as the key. */
export interface ZoomKey {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

/** The characters that zoom, on whichever key the layout puts them. */
const ZOOM_CHARACTERS = new Map<string, -1 | 0 | 1>([
  ["+", 1],
  ["=", 1],
  ["-", -1],
  ["_", -1],
  ["0", 0],
]);

/** The numpad is the same on every layout, so it is read by physical key. */
const NUMPAD_STEPS = new Map<string, -1 | 0 | 1>([
  ["NumpadAdd", 1],
  ["NumpadSubtract", -1],
  ["Numpad0", 0],
]);

/**
 * What a zoom chord means in Keel: the terminal text a step bigger (1) or
 * smaller (-1), or back to its default size (0). `null` for anything else.
 *
 * In a browser these chords zoom the whole page, which here would scale every
 * piece of chrome along with the terminals. They are caught as browser keys
 * above whatever happens, and given this meaning instead — which is why they
 * are not in the keymap and cannot be rebound: rebinding would hand them back
 * to the browser.
 *
 * Read by the character (`key`), not the physical key (`code`), because the
 * character is what people are told and what layouts move: on Spanish and
 * German "+" is right of "P" (US "]"), "-" is where US has "/", and "=" is
 * Shift+0 — read by physical key, Ctrl+= reset the size there and Ctrl++ did
 * nothing. So "+" or "=" grows (one key on US, with or without Shift), "-" or
 * "_" shrinks, "0" resets. Two exceptions:
 *  - The digit row's 1-9 are the deck chords on every layout (the keymap reads
 *    them by physical key), so French, which types "-" and "_" on 6 and 8,
 *    keeps them.
 *  - The numpad goes by physical key; with Num Lock off its 0 is Insert, and
 *    Ctrl+Insert copies in a terminal.
 * Not with Alt: Windows reports AltGr as Ctrl+Alt, and AltGr with these keys
 * types a character on some layouts (German "}" and "\", Spanish "]").
 */
export function zoomStep(event: ZoomKey): -1 | 0 | 1 | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const numpad = NUMPAD_STEPS.get(event.code);
  if (numpad !== undefined) return event.key === "Insert" ? null : numpad;
  if (deckIndexOf(event.code) !== null) return null;
  return ZOOM_CHARACTERS.get(event.key) ?? null;
}

/** A chord as `data-local-keys` writes it: "Alt+ArrowUp", "Ctrl+Shift+KeyA", "F7". */
export function chordName(event: Chord): string {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.shiftKey) parts.push("Shift");
  if (event.altKey) parts.push("Alt");
  if (event.metaKey) parts.push("Meta");
  parts.push(event.code);
  return parts.join("+");
}

interface KeyOwner {
  getAttribute(name: string): string | null;
  parentElement: { closest(selector: string): KeyOwner | null } | null;
}

const LOCAL_KEYS = "[data-local-keys]";

/**
 * Keys a pane's content keeps for itself, checked here for every window.
 *
 * Content that gives a chord a meaning of its own — the diff view's Alt+↑/↓,
 * which step through the changes — lists it in `data-local-keys` on its
 * element ("Alt+ArrowUp Alt+ArrowDown", see `chordName`). A keydown from
 * inside it is then left to it by the window's shortcuts, whatever they bind
 * the chord to, so Alt+arrows move the focus between panes from a terminal or
 * the chrome and step through changes in a diff. Text fields, the code editor
 * among them, need no list: the window leaves their keys alone already.
 */
export function isLocalKey(event: Chord, target: EventTarget | null): boolean {
  const name = chordName(event);
  let owner =
    (target as { closest?: (selector: string) => KeyOwner | null } | null)?.closest?.(
      LOCAL_KEYS,
    ) ?? null;
  while (owner) {
    const keys = owner.getAttribute("data-local-keys") ?? "";
    if (keys.split(/\s+/).includes(name)) return true;
    owner = owner.parentElement?.closest(LOCAL_KEYS) ?? null;
  }
  return false;
}

/** The keydown landed in a terminal: xterm's helper textarea has the caret. */
export function isTerminalTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { classList?: { contains: (name: string) => boolean } };
  return el.classList?.contains("xterm-helper-textarea") ?? false;
}

/**
 * WebView2's own reload and zoom chords are switched off natively, so a page
 * that lets one through cannot reload itself (`disable_browser_accelerator_keys`
 * in lib.rs, for the main window and every window opened after it). Only
 * WebView2 has that switch; Keel runs on it on Windows.
 */
export function nativeReloadGuard(userAgent: string): boolean {
  return /Windows/i.test(userAgent);
}

/**
 * Ctrl+R is reverse history search in PowerShell, bash and Claude Code, and a
 * reload to a browser. It goes to the terminal only where it cannot reload the
 * webview: pressed in a terminal, with the native guard in place. Everywhere
 * else — a sidebar row, the editor, a platform without the guard — it stays
 * blocked, and so do F5, Ctrl+Shift+R and the zoom chords everywhere.
 */
export function chromeKeyGoesToTerminal(
  event: ShortcutEvent,
  where: { terminal: boolean; nativeGuard: boolean },
): boolean {
  return (
    where.terminal &&
    where.nativeGuard &&
    event.code === "KeyR" &&
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey
  );
}

/** True when a Radix dialog (or anything else with the same markers) is open. */
export function radixDialogOpen(root: {
  querySelector: (selectors: string) => unknown;
}): boolean {
  return root.querySelector('[role="dialog"][data-state="open"]') != null;
}

/** Store flags and overlays that are not always a `[role=dialog]`. */
export function isAppModalOpen(flags: {
  radixDialog?: boolean;
  agentSettings?: boolean;
  vpnDialog?: boolean;
  launcher?: boolean;
  switcher?: boolean;
  restoreFailed?: boolean;
  shortcuts?: boolean;
}): boolean {
  return Boolean(
    flags.radixDialog ||
      flags.agentSettings ||
      flags.vpnDialog ||
      flags.launcher ||
      flags.switcher ||
      flags.restoreFailed ||
      flags.shortcuts,
  );
}

/**
 * Skip the rest of the app shortcut handler: auto-repeat, or a destructive
 * window-management chord while a modal is up. Find in files still matches.
 */
export function shouldIgnoreAppShortcut(
  event: ShortcutEvent,
  options: ShortcutGuard,
): boolean {
  if (options.repeat ?? event.repeat) return true;
  if (!options.modalOpen) return false;
  const matched = matchShortcut(event);
  return matched !== null && isWindowManagementAction(matched.action);
}
