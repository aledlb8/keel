/**
 * The keys a terminal pane answers to itself, before xterm turns them into
 * bytes for the program: copy and paste.
 *
 * These are the conventions of Windows Terminal:
 *
 *  - **Copy.** Ctrl+C copies when there is a selection and interrupts when
 *    there is not. xterm drops the selection the moment you type, so a
 *    selection that is still there is one you just made. Ctrl+Shift+C and
 *    Ctrl+Insert always copy, and never interrupt.
 *  - **Paste.** Ctrl+V, Ctrl+Shift+V and Shift+Insert all go the same way: the
 *    chord is handed back to the browser, which fires a real paste event, and
 *    xterm sends that on as text (bracketed when the program asked).
 *
 * Letters are read from `key` as the layout labels them, the way Windows itself
 * and the browser's own paste decide what Ctrl+V is, and from the physical key
 * only where the layout's letter is not Latin (Cyrillic, Greek), so Ctrl+V on a
 * Russian layout still pastes.
 */

export type TerminalKeyAction = "copy" | "paste";

/** Enough of a keydown to recognise the chords above. */
export interface TerminalKey {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export interface TerminalKeyContext {
  /** The terminal has text selected. */
  selection: boolean;
}

function letterOf(event: TerminalKey): string | null {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase();
  const physical = /^Key([A-Z])$/.exec(event.code);
  return physical?.[1] ? physical[1].toLowerCase() : null;
}

/** What the pane does with this keydown, or null to let xterm have it. */
export function terminalKeyAction(
  event: TerminalKey,
  context: TerminalKeyContext,
): TerminalKeyAction | null {
  // Alt is AltGr's other half on many layouts (Ctrl+Alt types characters),
  // and Cmd is not a terminal modifier here.
  if (event.altKey || event.metaKey) return null;
  const insert = event.key === "Insert";
  if (event.ctrlKey) {
    const letter = letterOf(event);
    if (letter === "c") return event.shiftKey || context.selection ? "copy" : null;
    if (letter === "v") return "paste";
    if (insert && !event.shiftKey) return "copy";
    return null;
  }
  if (event.shiftKey && insert) return "paste";
  return null;
}
