/**
 * One programmatic typer per pane at a time.
 *
 * Keel types a message as a paste, a pause, then Enter (`terminalType`).
 * Several things do that — the follow-up queue, "Send to agent", "Send to
 * several panes", a first prompt, hand-off, the Telegram agent — and two of
 * them reaching one pane within that pause used to paste both texts before
 * either Enter, sending one merged prompt. Each now takes the pane's turn
 * here, from its paste to its Enter, and the next waits for it.
 *
 * While a typer holds a pane, what it types is known not to be yours
 * (`typingFor`), so it is never taken for a draft you are writing — unless
 * it leaves its text in the prompt for you to go on with (`submit: false`,
 * "Insert"), when it is.
 */

export interface TypingHold {
  /** The typer presses Enter on what it pastes. */
  submit: boolean;
}

const tails = new Map<string, Promise<void>>();
const holders = new Map<string, TypingHold>();

/** Run `type` once no other typer holds `paneId`, holding it until `type` settles. */
export async function withTypingLock<T>(
  paneId: string,
  hold: TypingHold,
  type: () => Promise<T>,
): Promise<T> {
  const before = tails.get(paneId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = before.then(() => mine);
  tails.set(paneId, tail);
  await before;
  holders.set(paneId, hold);
  try {
    return await type();
  } finally {
    holders.delete(paneId);
    release();
    // The last one out leaves nothing behind.
    if (tails.get(paneId) === tail) tails.delete(paneId);
  }
}

/** The typer holding `paneId` right now, if any. */
export function typingFor(paneId: string): TypingHold | null {
  return holders.get(paneId) ?? null;
}
