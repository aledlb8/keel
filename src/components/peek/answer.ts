/**
 * Answer a pane's question from a peek, through the same two doors the main
 * agent's tools use: text goes in as a paste and is submitted with a separate
 * Enter (`terminalType`, as `send_to_pane` does, so a TUI cannot take the
 * Enter as a newline inside the paste), and a quick key goes in as the raw
 * bytes of that key (`terminalPress`, as `press_key` does). Either works for a
 * pane drawn in this window, in another, or in none.
 */

import { terminalPress, terminalType } from "@/components/TerminalSurface";
import {
  quickKeyBytes,
  sameQuestion,
  type AnswerResult,
  type Question,
  type QuickKey,
} from "@/lib/peek";
import { useKeel } from "@/state/store";

export type Answer = { text: string } | { key: QuickKey };

/**
 * Send `answer` to the question you saw, or nothing at all. The screen is read
 * again first (`reread`, which also puts it in the peek), and the pane must
 * still be asking the very question you answered — waiting, the same shell,
 * the same agent process, the same wait (see `Question`). A pane that moved on
 * in the meantime gets nothing; you see its new screen and decide again.
 */
export async function answerQuestion(
  asked: Question | null,
  answer: Answer,
  reread: () => Promise<{ text: string | null }>,
): Promise<AnswerResult> {
  const screen = await reread();
  if (screen.text === null) return "gone";
  if (!asked || !sameQuestion(asked, useKeel.getState())) return "moved-on";
  const sent =
    "text" in answer
      ? await terminalType(asked.paneId, answer.text, true)
      : await terminalPress(asked.paneId, quickKeyBytes(answer.key));
  return sent ? "sent" : "gone";
}
