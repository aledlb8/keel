/**
 * Keys still held after a shortcut acted.
 *
 * A shortcut acts once per press, but holding its chord a moment too long
 * auto-repeats the key, and the window's handler used to let the repeats go
 * on untouched. They reached whatever had the keyboard by then: after Ctrl+W
 * closed an idle shell, the next pane's terminal, where ^W deletes a word of
 * an agent's half-typed prompt; after Alt+→, escape sequences; after Ctrl+Tab,
 * a Tab.
 *
 * So a key whose press a shortcut claimed stays the shortcut's until it is let
 * go: its repeats are swallowed, and do nothing. A press the window left alone
 * repeats into the terminal as before.
 *
 * The repeat flag is not the only sign. A keydown of the same key before its
 * keyup, close on the last one's heels, is still the same press however it is
 * flagged — focus moving under a held key must not make it a new one. Leaving
 * the window lets go of everything, since the keyup then lands elsewhere.
 */

/** Longer than any auto-repeat delay Windows offers (one second at most). */
export const HOLD_GAP_MS = 1_500;

export interface HeldKey {
  code: string;
  repeat: boolean;
}

export interface HeldKeys {
  /** A keydown that continues a press a shortcut claimed: swallow it. */
  continues(event: HeldKey): boolean;
  /** After the window handled a keydown: remember it if it claimed it. */
  settled(event: HeldKey & { defaultPrevented: boolean }): void;
  /** A keyup. */
  released(event: { code: string }): void;
  /** The window lost the keyboard: nothing is held any more. */
  reset(): void;
}

export function createHeldKeys(now: () => number = Date.now): HeldKeys {
  let held: { code: string; at: number } | null = null;
  return {
    continues(event) {
      if (!held || event.code !== held.code) return false;
      const at = now();
      if (event.repeat || at - held.at < HOLD_GAP_MS) {
        held.at = at;
        return true;
      }
      held = null;
      return false;
    },
    settled(event) {
      if (event.repeat) return;
      if (event.defaultPrevented) held = { code: event.code, at: now() };
      else if (held?.code === event.code) held = null;
    },
    released(event) {
      if (held?.code === event.code) held = null;
    },
    reset() {
      held = null;
    },
  };
}

/** Swallow a keydown: nothing after this window's handler sees it. */
export function swallowKey(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
}

/**
 * Listen for shortcuts on `window` in the capture phase, ahead of the
 * terminal, and remember which presses they claimed (`held`). The handler
 * asks `held.continues` before acting. Returns the teardown.
 */
export function listenForShortcuts(
  onKeyDown: (event: KeyboardEvent) => void,
  held: HeldKeys,
): () => void {
  const down = (event: KeyboardEvent) => {
    onKeyDown(event);
    held.settled(event);
  };
  const up = (event: KeyboardEvent) => held.released(event);
  const blur = () => held.reset();
  window.addEventListener("keydown", down, true);
  window.addEventListener("keyup", up, true);
  window.addEventListener("blur", blur);
  return () => {
    window.removeEventListener("keydown", down, true);
    window.removeEventListener("keyup", up, true);
    window.removeEventListener("blur", blur);
  };
}
