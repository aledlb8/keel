/**
 * Handing every terminal a new look — font, size, line height, cursor — at
 * once, and only once the settings have stopped moving.
 *
 * A terminal's look is the expensive setting. A new font size or family
 * changes the size of a cell, which changes how many columns and rows fit,
 * which resizes the PTY, which makes the agent in it redraw its whole screen.
 * Twelve panes each reacting to every step of a held zoom key would be
 * hundreds of redraws. So terminals do not watch the settings themselves: this
 * waits until they have held still for `LOOK_SETTLE_MS`, then calls every
 * terminal in the same tick, saying whether the cell changed. Each refits once
 * through its own single resize path (`TerminalSurface`'s `refit`).
 *
 * Pure apart from the timer: what the look is (`read`) and how to get a font
 * ready (`load`) are handed in, so this is tested without a DOM.
 */

export interface TerminalLook {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: "bar" | "block" | "underline";
  cursorBlink: boolean;
}

/**
 * How long the look must hold still before terminals follow. Longer than a
 * key's auto-repeat, so holding Ctrl+= is one refit at the end; short enough
 * that a click in the preferences still feels immediate.
 */
export const LOOK_SETTLE_MS = 140;

/** True when going from `a` to `b` changes the size of a cell. */
export function changesCell(a: TerminalLook | null, b: TerminalLook): boolean {
  return (
    !a || a.fontFamily !== b.fontFamily || a.fontSize !== b.fontSize || a.lineHeight !== b.lineHeight
  );
}

export function sameLook(a: TerminalLook | null, b: TerminalLook): boolean {
  return (
    !changesCell(a, b) && a?.cursorStyle === b.cursorStyle && a.cursorBlink === b.cursorBlink
  );
}

export type LookListener = (look: TerminalLook, cellChanged: boolean) => void;

export class LookChannel {
  private readonly listeners = new Set<LookListener>();
  private shown: TerminalLook | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private round = 0;
  private readonly read: () => TerminalLook;
  private readonly load: (look: TerminalLook) => Promise<unknown> | null;
  private readonly settleMs: number;

  /**
   * `read` says what the look is now; `load` gets a new font ready before
   * anything measures it, or returns null when there is nothing to wait for.
   */
  constructor(
    read: () => TerminalLook,
    load: (look: TerminalLook) => Promise<unknown> | null = () => null,
    settleMs = LOOK_SETTLE_MS,
  ) {
    this.read = read;
    this.load = load;
    this.settleMs = settleMs;
  }

  /** How many terminals are listening. */
  get size(): number {
    return this.listeners.size;
  }

  /** Listen for new looks. Returns the unsubscribe. */
  listen(listener: LookListener): () => void {
    if (this.listeners.size === 0) this.shown = this.read();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.shown = null;
    };
  }

  /** Something the look depends on changed; deliver once it holds still. */
  changed(): void {
    if (this.listeners.size === 0) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.deliver(), this.settleMs);
  }

  private deliver(): void {
    this.timer = undefined;
    const next = this.read();
    const previous = this.shown;
    if (sameLook(previous, next)) return;
    const cell = changesCell(previous, next);
    const round = ++this.round;
    const hand = () => {
      // A newer change came in while the font loaded; it delivers itself.
      if (round !== this.round || this.listeners.size === 0) return;
      this.shown = next;
      for (const listener of [...this.listeners]) listener(next, cell);
    };
    const loading = cell ? this.load(next) : null;
    if (loading) void loading.then(hand, hand);
    else hand();
  }
}
