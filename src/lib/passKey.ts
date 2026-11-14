/**
 * "Send the next key to the terminal": a one-shot pass-through.
 *
 * Keel's default chords — Ctrl+T, Ctrl+O, Ctrl+B, Ctrl+P, Ctrl+N, Ctrl+W — are
 * also keys agent CLIs use (Claude Code alone has Ctrl+O, Ctrl+T and Ctrl+B).
 * The defaults stay, because years of muscle memory are on them; this lets one
 * chord through on purpose. Arm it for a pane and the next chord pressed in that
 * pane's terminal skips every Keel shortcut, the terminal's own included (find,
 * copy, paste, Shift+Enter), and reaches the program exactly as xterm encodes it.
 *
 * It disarms on that key, on Esc (which is spent cancelling), when focus leaves
 * the pane or the window, or after `PASS_KEY_MS`. A browser reload chord is
 * still blocked while armed: letting it through could reload the webview.
 *
 * The state belongs to the window it was armed in; each window has its own
 * keyboard. The window's capture-phase key handler calls `takePassKey` before
 * anything else, and the terminal asks `wasPassedOn` before claiming a key.
 */

import { isTerminalTarget } from "./appShortcuts.ts";
import { MODIFIER_CODES, type Chord } from "./keymap.ts";

/** How long an armed pass-through waits for its key. */
export const PASS_KEY_MS = 4_000;

/** `cancel`: Esc, spent. `pass`: let it through. `null`: carry on as usual. */
export type PassKeyOutcome = "cancel" | "pass" | null;

export interface PassKeyDecision {
  disarm: boolean;
  outcome: PassKeyOutcome;
}

/**
 * What a keydown means while `armed` (a pane id, or null for nothing armed).
 * `terminal` is the pane whose terminal the key was pressed in, if any. A
 * modifier on its own is half a chord and changes nothing, and neither does
 * auto-repeat: holding the arming chord a moment too long must not spend it.
 */
export function decidePassKey(
  armed: string | null,
  event: Chord & { repeat?: boolean },
  terminal: string | null,
): PassKeyDecision {
  if (armed === null || event.repeat || MODIFIER_CODES.has(event.code)) {
    return { disarm: false, outcome: null };
  }
  const bare = !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
  if (event.code === "Escape" && bare) return { disarm: true, outcome: "cancel" };
  return { disarm: true, outcome: terminal === armed ? "pass" : null };
}

// ---- This window's pass-through --------------------------------------------

let armed: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const passed = new WeakSet<object>();

type Closest = { closest?: (selector: string) => { dataset?: DOMStringMap } | null };

function paneAttribute(target: EventTarget | null, selector: string, key: string): string | null {
  const found = (target as Closest | null)?.closest?.(selector);
  return found?.dataset?.[key] ?? null;
}

const onFocusIn = (event: FocusEvent) => {
  if (paneAttribute(event.target, "[data-pane]", "pane") !== armed) disarmPassKey();
};
const onBlur = () => disarmPassKey();

function watchFocus(on: boolean) {
  if (typeof window === "undefined") return;
  if (on) {
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("blur", onBlur);
  } else {
    window.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("blur", onBlur);
  }
}

function changed() {
  for (const listener of listeners) listener();
}

/** The pane armed in this window, if any. */
export function passKeyPane(): string | null {
  return armed;
}

export function subscribePassKey(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Arm the pass-through for one pane. Focus should already be, or be going, there. */
export function armPassKey(paneId: string): void {
  clearTimeout(timer);
  timer = setTimeout(disarmPassKey, PASS_KEY_MS);
  if (armed === paneId) return;
  if (armed === null) watchFocus(true);
  armed = paneId;
  changed();
}

export function disarmPassKey(): void {
  clearTimeout(timer);
  timer = undefined;
  if (armed === null) return;
  armed = null;
  watchFocus(false);
  changed();
}

/** For the window's capture-phase key handler, ahead of every shortcut. */
export function takePassKey(event: KeyboardEvent): PassKeyOutcome {
  const terminal = isTerminalTarget(event.target)
    ? paneAttribute(event.target, "[data-terminal-pane]", "terminalPane")
    : null;
  const decision = decidePassKey(armed, event, terminal);
  if (decision.disarm) disarmPassKey();
  if (decision.outcome === "pass") passed.add(event);
  return decision.outcome;
}

/** This keydown was let through: the terminal must not claim it either. */
export function wasPassedOn(event: Event): boolean {
  return passed.has(event);
}
