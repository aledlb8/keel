/**
 * Keys still held after a shortcut acted.
 *
 * A shortcut acts once per press, but holding its chord a moment too long
 * auto-repeats the key, and the window's handler used to let the repeats go
 * on untouched. They reached whatever had the keyboard by then: after Ctrl+W
 * closed an idle shell, the next pane's terminal, where ^W deletes a word of
 * an agent's half-typed prompt; after Alt+→, escape sequences; after Ctrl+Tab,
 * a Tab; after F8 brought another window forward, F8's escape sequence typed
 * into the agent it went to.
 *
 * So a key whose press a shortcut claimed stays the shortcut's until it is let
 * go: its repeats are swallowed, and do nothing. A press the window left alone
 * repeats into the terminal as before. A repeat of a press this window never
 * saw go down — made in another window, before a shortcut brought this one
 * forward — is swallowed when it is a shortcut's chord, since its press was.
 *
 * The repeat flag is not the only sign. A keydown of the claimed key before
 * its keyup, close on the last one's heels, is still the same press however
 * it is flagged — focus moving under a held key must not make it a new one.
 * Leaving the window lets go of everything, since the keyups then land
 * elsewhere.
 */

/** Longer than any auto-repeat delay Windows offers (one second at most). */
export const HOLD_GAP_MS = 1_500;

export interface HeldKey {
  code: string;
  repeat: boolean;
}

/**
 * What a keydown is to the presses this window has seen: a new press, one a
 * shortcut claimed and still holds, a repeat of one it left alone, or a repeat
 * of one it never saw.
 */
export type KeyPress = "fresh" | "held" | "repeat" | "unseen";

export interface HeldKeys {
  classify(event: HeldKey): KeyPress;
  /** After the window handled a keydown: note it, and whether it claimed it. */
  settled(event: HeldKey & { defaultPrevented: boolean }): void;
  /** A keyup. */
  released(event: { code: string }): void;
  /** The window lost the keyboard: nothing is held any more. */
  reset(): void;
}

export function createHeldKeys(now: () => number = Date.now): HeldKeys {
  let held: { code: string; at: number } | null = null;
  /** Keys this window saw go down and not come up. */
  const down = new Set<string>();
  return {
    classify(event) {
      const at = now();
      if (held?.code === event.code && (event.repeat || at - held.at < HOLD_GAP_MS)) {
        held.at = at;
        return "held";
      }
      if (!event.repeat) {
        if (held?.code === event.code) held = null;
        return "fresh";
      }
      return down.has(event.code) ? "repeat" : "unseen";
    },
    settled(event) {
      if (event.repeat) return;
      down.add(event.code);
      if (event.defaultPrevented) held = { code: event.code, at: now() };
      else if (held?.code === event.code) held = null;
    },
    released(event) {
      down.delete(event.code);
      if (held?.code === event.code) held = null;
    },
    reset() {
      down.clear();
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
 * asks `held.classify` before acting. Returns the teardown.
 */
export function listenForShortcuts(
  onKeyDown: (event: KeyboardEvent) => void,
  held: HeldKeys,
): () => void {
  const keydown = (event: KeyboardEvent) => {
    onKeyDown(event);
    held.settled(event);
  };
  const keyup = (event: KeyboardEvent) => held.released(event);
  const blur = () => held.reset();
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("keyup", keyup, true);
  window.addEventListener("blur", blur);
  return () => {
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("keyup", keyup, true);
    window.removeEventListener("blur", blur);
  };
}
