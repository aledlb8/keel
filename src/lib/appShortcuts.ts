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

import { matchShortcut, type Chord } from "./keymap.ts";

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
 * F5 / Ctrl+F5 / Ctrl+R / Ctrl+Shift+R reload, and Ctrl+plus/minus/0 zoom
 * (the numpad's too), whether or not they match an app shortcut. Cmd is
 * treated like Ctrl so the same intercept covers macOS WebKit.
 */
export function isBrowserChromeKey(event: {
  code: string;
  ctrlKey: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (event.code === "F5") return true;
  if (!(event.ctrlKey || event.metaKey)) return false;
  return event.code === "KeyR" || zoomStep(event) !== null;
}

const ZOOM_STEPS = new Map<string, -1 | 0 | 1>([
  ["Equal", 1],
  ["NumpadAdd", 1],
  ["Minus", -1],
  ["NumpadSubtract", -1],
  ["Digit0", 0],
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
 * to the browser. Ctrl+= is also Ctrl++ (the same key, with or without Shift).
 * Not with Alt: Windows reports AltGr as Ctrl+Alt, and AltGr with these keys
 * types a character on some layouts (German "}" and "\").
 */
export function zoomStep(event: {
  code: string;
  ctrlKey: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}): -1 | 0 | 1 | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  return ZOOM_STEPS.get(event.code) ?? null;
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
