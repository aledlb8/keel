/**
 * The bottom of a pane's screen, for a peek: read once when it opens, then
 * again each `PEEK_REFRESH_MS` while it stays open and its window has the
 * keyboard — or, for the agent board, which is read from afar, while it can
 * be seen (`startForegroundClock`). Nothing reads while no peek is open, and
 * a read still on its way is never doubled up.
 *
 * Each read comes from Rust's copy of the terminal (`terminalText`, the path
 * `read_pane` takes), so a pane on a hidden deck or in another window reads
 * the same as one drawn here. The question the pane was asking at that moment
 * is kept with it: an answer is written for the screen you saw.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { terminalText } from "@/components/TerminalSurface";
import {
  equalQuestions,
  peekLines,
  PEEK_REFRESH_MS,
  PEEK_ROWS,
  questionOf,
  type Question,
} from "@/lib/peek";
import { startForegroundClock } from "@/lib/windowFocus";
import { useKeel } from "@/state/store";

export interface PeekScreen {
  /** What Rust returned; null when the pane has no terminal. */
  text: string | null;
  lines: string[];
  /** The question the pane was asking when this was read, if it was. */
  question: Question | null;
}

export function usePaneScreen(paneId: string, glance: boolean) {
  const [screen, setScreen] = useState<PeekScreen | null>(null);
  const reading = useRef<Promise<PeekScreen> | null>(null);
  const alive = useRef(true);

  const read = useCallback((): Promise<PeekScreen> => {
    const run = terminalText(paneId, PEEK_ROWS).then((text) => {
      const next: PeekScreen = {
        text,
        lines: peekLines(text),
        question: questionOf(useKeel.getState(), paneId),
      };
      if (alive.current) {
        // An unchanged screen keeps its object, so nothing re-renders.
        setScreen((previous) =>
          previous &&
          previous.text === next.text &&
          equalQuestions(previous.question, next.question)
            ? previous
            : next,
        );
      }
      return next;
    });
    reading.current = run;
    void run.finally(() => {
      if (reading.current === run) reading.current = null;
    });
    return run;
  }, [paneId]);

  /**
   * Read now. A read already on its way started before you asked, so a fresh
   * one follows it: this always reflects the screen after the call.
   */
  const refresh = useCallback(async (): Promise<PeekScreen> => {
    const pending = reading.current;
    if (pending) await pending.catch(() => {});
    return read();
  }, [read]);

  useEffect(() => {
    alive.current = true;
    setScreen(null);
    void read();
    const stop = startForegroundClock(
      () => {
        // The board is read from afar; anywhere else, only while you are here.
        if (!glance && !document.hasFocus()) return;
        if (!reading.current) void read();
      },
      PEEK_REFRESH_MS,
      glance,
    );
    return () => {
      alive.current = false;
      stop();
    };
  }, [read, glance]);

  return { screen, refresh };
}
