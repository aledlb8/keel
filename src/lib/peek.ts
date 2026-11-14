/**
 * Peeking at an agent's screen without going to it, and answering it in place.
 *
 * A peek is the bottom of a pane's terminal as Rust keeps it — the copy
 * `read_pane` gives the main agent — so a pane on a deck nobody is drawing, or
 * in another window, reads the same as one on screen. It is plain text: the
 * agent's own rows as it laid them out, never re-wrapped, no colour.
 *
 * Answering goes through the same two doors the main agent's tools use: text
 * is a paste followed by Enter (`terminalType`, as `send_to_pane`), and a
 * quick key is raw key bytes (`terminalPress`, as `press_key`). Before either,
 * the question is checked to still be the one you saw (`sameQuestion`), so an
 * answer typed for one prompt never lands in the next.
 *
 * Kept free of React and of the store so the rules can be tested on their own.
 */

import { PANE_KEYS } from "./assistantView.ts";
import { isAwakePane } from "./parking.ts";
import type { Pane, PaneStatus, Project } from "./types.ts";

/** How many rows of the screen a peek shows. */
export const PEEK_ROWS = 14;
/**
 * Characters kept of one row before it is clipped. The popover clips again to
 * its own width with an ellipsis; this only bounds what is put on the page.
 */
export const PEEK_COLS = 240;
/** How often an open peek reads the screen again. Never faster. */
export const PEEK_REFRESH_MS = 1_000;
/** How long the pointer rests on a row before its peek opens. */
export const PEEK_HOVER_MS = 400;
/** How long a hover peek waits for the pointer to come back before closing. */
export const PEEK_LEAVE_MS = 220;

/**
 * The rows to show for a screen read: trailing blank rows dropped, the last
 * `rows` kept, each clipped at `cols` characters with an ellipsis. Blank rows
 * between content stay — they are the agent's own layout.
 */
export function peekLines(
  text: string | null | undefined,
  rows = PEEK_ROWS,
  cols = PEEK_COLS,
): string[] {
  if (!text) return [];
  const lines = text.replace(/\r/g, "").split("\n").map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-rows).map((line) => clip(line, cols));
}

function clip(line: string, cols: number): string {
  const chars = Array.from(line);
  return chars.length <= cols ? line : `${chars.slice(0, Math.max(0, cols - 1)).join("")}…`;
}

/** What the answer bar needs to know about panes; a slice of the store. */
export interface PeekView {
  projects: readonly Project[];
  status: Record<string, PaneStatus>;
  doneAt: Record<string, number>;
  generations: Record<string, number>;
  exited: Record<string, true>;
}

/**
 * A question a pane is asking, pinned to the process asking it.
 *
 * `generation` changes when the shell restarts, `agentId` when another CLI
 * takes the pane, and `since` — when it started waiting — whenever the wait
 * ends: answered, interrupted, or the owning process replaced (the store
 * clears it then; see `armActivity`). The same four values mean the same
 * question from the same process.
 */
export interface Question {
  paneId: string;
  generation: number;
  agentId: string;
  since: number;
}

function findPane(projects: readonly Project[], paneId: string): Pane | null {
  for (const project of projects) {
    for (const deck of project.decks) {
      const pane = deck.panes[paneId];
      if (pane) return pane;
    }
  }
  return null;
}

/**
 * The pane runs an agent CLI right now: not a plain shell, an editor, a dead
 * process, or a parked project's pane — parking clears its exit, so only
 * asking whether it is awake tells.
 */
export function runsAgentNow(view: Pick<PeekView, "projects" | "exited">, paneId: string): boolean {
  const pane = findPane(view.projects, paneId);
  return Boolean(
    pane &&
      isAwakePane(view.projects, paneId) &&
      pane.agentId !== null &&
      pane.resumeAgent &&
      !(paneId in view.exited),
  );
}

/**
 * The question `paneId` is asking now, or null when there is nothing to
 * answer: it is not waiting, it is a plain shell, an editor, or its process is
 * gone. Nothing is ever sent to a pane this returns null for.
 */
export function questionOf(view: PeekView, paneId: string): Question | null {
  if (!runsAgentNow(view, paneId) || view.status[paneId] !== "waiting") return null;
  const pane = findPane(view.projects, paneId);
  if (!pane?.agentId) return null;
  return {
    paneId,
    generation: view.generations[paneId] ?? 0,
    agentId: pane.agentId,
    since: view.doneAt[paneId] ?? 0,
  };
}

/** `asked` is still the question its pane is asking. */
export function sameQuestion(asked: Question | null, view: PeekView): boolean {
  if (!asked) return false;
  const now = questionOf(view, asked.paneId);
  return (
    now !== null &&
    now.generation === asked.generation &&
    now.agentId === asked.agentId &&
    now.since === asked.since
  );
}

export function equalQuestions(a: Question | null, b: Question | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.paneId === b.paneId &&
    a.generation === b.generation &&
    a.agentId === b.agentId &&
    a.since === b.since
  );
}

/**
 * How an answer went: sent; nothing sent because the pane is no longer asking
 * that question; or nothing sent because its terminal is gone.
 */
export type AnswerResult = "sent" | "moved-on" | "gone";

/** What the peek says after an answer, in one line. */
export function answerNotice(result: AnswerResult): string {
  switch (result) {
    case "sent":
      return "Sent.";
    case "moved-on":
      return "It moved on before this was sent, so nothing was sent.";
    default:
      return "Its terminal is gone, so nothing was sent.";
  }
}

// ---- Quick keys ---------------------------------------------------------------

/** The keys an agent's question usually needs. */
export type QuickKey = "enter" | "escape" | "up" | "down" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";

export const QUICK_KEYS: readonly QuickKey[] = [
  "enter",
  "escape",
  "up",
  "down",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
];

/** The bytes a terminal sends for it — the same table `press_key` uses. */
export function quickKeyBytes(key: QuickKey): string {
  return PANE_KEYS[key] ?? "";
}

/** How a quick key is drawn on its button, named for a screen reader, and reached from the keyboard. */
export function quickKeyLabel(key: QuickKey): { glyph: string; name: string; chord: string } {
  switch (key) {
    case "enter":
      return { glyph: "Enter", name: "Enter", chord: "Enter with the field empty, or Alt+Enter" };
    case "escape":
      return { glyph: "Esc", name: "Esc", chord: "Shift+Esc" };
    case "up":
      return { glyph: "↑", name: "Up arrow", chord: "↑ with the field empty, or Alt+↑" };
    case "down":
      return { glyph: "↓", name: "Down arrow", chord: "↓ with the field empty, or Alt+↓" };
    default:
      return { glyph: key, name: key, chord: `Alt+${key}` };
  }
}

/** The parts of a key event the rules below read. */
export interface KeyLike {
  key: string;
  code?: string | undefined;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean | undefined;
}

function digitOf(event: KeyLike): QuickKey | null {
  // By position, so a layout that needs Shift for digits (AZERTY) still works.
  const fromCode = /^(?:Digit|Numpad)([1-9])$/.exec(event.code ?? "")?.[1];
  const digit = fromCode ?? (/^[1-9]$/.test(event.key) ? event.key : null);
  return digit ? (digit as QuickKey) : null;
}

/**
 * The quick key a keystroke in the answer field means, or null when it is
 * typing. The rule keeps every key of an answer typeable:
 *
 *  - **Alt + key, always:** Alt+1…9 picks an option by its number, Alt+Enter
 *    accepts the highlighted one, Alt+↑ / Alt+↓ move the highlight. Digits are
 *    text otherwise, so an answer can start with one.
 *  - **Enter, ↑ and ↓ with the field empty** go to the agent as they are: with
 *    nothing typed there is nothing for Enter to send, and a one-line field has
 *    no use for the arrows.
 *  - **Shift+Esc sends Esc.** Plain Esc closes the peek — sending it to an
 *    agent cancels its question, so that must never happen by accident — and
 *    Alt+Esc belongs to Windows.
 */
export function quickKeyFor(event: KeyLike, fieldEmpty: boolean): QuickKey | null {
  if (event.isComposing || event.ctrlKey || event.metaKey) return null;
  if (event.key === "Escape") return event.shiftKey && !event.altKey ? "escape" : null;
  if (event.shiftKey) return null;
  if (event.altKey) {
    const digit = digitOf(event);
    if (digit) return digit;
  } else if (!fieldEmpty) {
    return null;
  }
  if (event.key === "Enter") return "enter";
  if (event.key === "ArrowUp") return "up";
  if (event.key === "ArrowDown") return "down";
  return null;
}

/**
 * The key that opens and closes a peek on the highlighted row: Ctrl+Space.
 *
 * Not Tab, which already moves through the switcher's list; not an arrow or a
 * letter, which the search field needs for typing. Nothing else in Keel uses
 * Ctrl+Space, and in a text field it types nothing.
 */
export function isPeekKey(event: KeyLike): boolean {
  return (
    event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.isComposing &&
    (event.key === " " || event.code === "Space")
  );
}

/** What the peek says a pane is doing, in words next to its dot. */
export function peekStatusWords(
  status: PaneStatus,
  agent: boolean,
  exited: boolean,
): string {
  if (exited) return "Exited";
  if (!agent) return "Shell";
  switch (status) {
    case "waiting":
      return "Needs input";
    case "failed":
      return "Stopped on an error";
    case "done":
      return "Finished";
    case "working":
      return "Working";
    default:
      return "Idle";
  }
}
