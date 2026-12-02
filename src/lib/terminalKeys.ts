/**
 * The keys a terminal pane answers to itself, before xterm turns them into
 * bytes for the program: copy, paste and, in an agent, Shift+Enter.
 *
 * These are the conventions of Windows Terminal and the agent CLIs' own docs:
 *
 *  - **Copy.** Ctrl+C copies when there is a selection and interrupts when
 *    there is not. xterm drops the selection the moment you type, so a
 *    selection that is still there is one you just made. Ctrl+Shift+C and
 *    Ctrl+Insert always copy, and never interrupt.
 *  - **Paste.** Ctrl+V, Ctrl+Shift+V and Shift+Insert all go the same way: the
 *    chord is handed back to the browser, which fires a real paste event, and
 *    xterm sends that on as text (bracketed when the program asked).
 *  - **Shift+Enter** in a pane running an agent is a new line in the prompt,
 *    not a submit. See `AGENT_NEWLINE`.
 *
 * Letters are read from `key` as the layout labels them, the way Windows itself
 * and the browser's own paste decide what Ctrl+V is, and from the physical key
 * only where the layout's letter is not Latin (Cyrillic, Greek), so Ctrl+V on a
 * Russian layout still pastes.
 */

export type TerminalKeyAction = "copy" | "paste" | "newline";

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
  /** An agent CLI is running in the pane right now, not just its shell. */
  agent: boolean;
}

/**
 * What Shift+Enter sends in an agent pane: a line feed, the byte Ctrl+J sends.
 * Claude Code, Codex, Antigravity CLI and opencode document Ctrl+J as "insert a
 * new line", where Enter submits.
 *
 * It cannot double up with a keyboard protocol the CLI negotiated, because no
 * such protocol can be negotiated through Keel today. xterm 6 encodes Enter as
 * CR whatever the modifiers and implements neither the kitty keyboard protocol
 * (CSI > flags u), nor xterm's modifyOtherKeys, nor ConPTY's win32-input-mode
 * (CSI ? 9001 h). Rust's copy of the terminal (vt.rs) runs alacritty_terminal
 * with `kitty_keyboard` off, so it neither tracks a pushed keyboard mode nor
 * answers the CSI ? u query. A CLI that asks gets no answer from either and
 * falls back to plain keys, where Shift+Enter and Enter are the same CR — the
 * half-written prompt that got submitted. If xterm ever gains one of those
 * protocols, a CLI that turned it on must get xterm's own encoding instead.
 */
export const AGENT_NEWLINE = "\n";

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
  if (event.shiftKey && event.key === "Enter" && context.agent) return "newline";
  return null;
}

/** A pane's agent is live: the CLI is running in it, and its shell is too. */
export function runsAgent(
  pane: { agentId: string | null; resumeAgent?: boolean; editor?: unknown } | undefined,
  exited: boolean,
): boolean {
  return Boolean(pane && !exited && !pane.editor && pane.agentId && pane.resumeAgent);
}
