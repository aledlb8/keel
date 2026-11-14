/**
 * Whether you are part-way through writing a message in an agent's prompt.
 *
 * Keel types a message by pasting it and pressing Enter. Into a prompt that
 * already holds a half-written message of yours, that paste lands after your
 * words and the Enter sends both as one. So anything that would type into a
 * pane on its own — the follow-up queue, "Send", "Send to several panes",
 * the Telegram agent — first asks whether you have a draft there.
 *
 * This is kept from the keys a pane receives, not read off the screen:
 * printable characters and pasted text start or add to a draft; Backspace
 * takes one away; Enter sends it; Ctrl+C or Ctrl+U clears it. Keys pressed
 * while the agent is asking a question go to the question, not the prompt.
 * Text Keel types and submits itself is not yours. It is an estimate — an
 * agent with its own way of clearing the prompt (Claude Code's Esc Esc) is
 * not followed — so what it holds back can always be let go by hand.
 */

export interface DraftInput {
  /** The agent is waiting on an answer: keys go to its question. */
  asking: boolean;
  /** Keel is typing this as part of a message it submits itself. */
  scripted: boolean;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export class ComposerDraft {
  private chars = 0;
  private started: number | null = null;
  private pasting = false;

  /**
   * When the draft in the prompt was begun, on the caller's clock; null when
   * the prompt is empty, as far as anything here can tell. Also tells one
   * draft from the next.
   */
  get since(): number | null {
    return this.started;
  }

  input(data: string, now: number, { asking, scripted }: DraftInput): void {
    if (this.pasting || data.startsWith(PASTE_START)) {
      this.pasting = !data.includes(PASTE_END);
      if (asking || scripted) return;
      const text = data.split(PASTE_START).join("").split(PASTE_END).join("");
      this.add(text.length, now);
      return;
    }
    if (asking) return;
    if (/^(?:\r\n?)+$/.test(data)) {
      this.clear();
      return;
    }
    if (data === "\x03" || data === "\x15") {
      this.clear();
      return;
    }
    if (data === "\x7f" || data === "\b") {
      this.chars = Math.max(0, this.chars - 1);
      if (this.chars === 0) this.started = null;
      return;
    }
    // Arrows, Alt+key, focus and other reports from the terminal.
    if (data.startsWith("\x1b") || scripted) return;
    let printable = 0;
    for (const ch of data) if (ch >= " " || ch === "\n") printable++;
    this.add(printable, now);
  }

  /** The prompt is known to be empty: a new process, or you said to go ahead. */
  clear(): void {
    this.chars = 0;
    this.started = null;
  }

  private add(count: number, now: number): void {
    if (count <= 0) return;
    this.chars += count;
    this.started ??= now;
  }
}
