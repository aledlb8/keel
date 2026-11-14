/**
 * Answer a waiting agent from its peek: a one-line field, and the keys its
 * question usually needs as a row of small buttons. The keyboard rules that
 * keep every character of an answer typeable are in `quickKeyFor`: Alt+1…9,
 * Alt+Enter, Alt+↑/↓ always press the key; Enter and the arrows do it with the
 * field empty; Shift+Esc sends Esc, because plain Esc closes the peek.
 */

import { useRef, useState, type KeyboardEvent } from "react";
import { CornerDownLeft } from "lucide-react";

import { answerQuestion, type Answer } from "@/components/peek/answer";
import type { PeekScreen } from "@/components/peek/usePaneScreen";
import {
  quickKeyFor,
  quickKeyLabel,
  QUICK_KEYS,
  type AnswerResult,
  type Question,
} from "@/lib/peek";
import { cn } from "@/lib/utils";

/** Long enough for the agent to draw what it did with the answer. */
const AFTER_SEND_MS = 300;

export function AnswerBar({
  title,
  shown,
  refresh,
  onResult,
}: {
  title: string;
  /** The question on the screen you are looking at. */
  shown: Question | null;
  refresh: () => Promise<PeekScreen>;
  /**
   * How the last answer went, and the question it is about: the one answered,
   * or the one found instead. Null as a new answer starts.
   */
  onResult: (result: AnswerResult | null, about: Question | null) => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  // Two keys in one frame must not send twice; state would not know yet.
  const sending = useRef(false);
  // An answer is written for the question that was up when you started typing it.
  const composingFor = useRef<Question | null>(null);
  const empty = text.trim() === "";

  async function send(answer: Answer) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    onResult(null, null);
    const asked = "text" in answer ? (composingFor.current ?? shown) : shown;
    // The screen read again just before sending, to say what was found instead.
    const reread: { screen: PeekScreen | null } = { screen: null };
    let result: AnswerResult;
    try {
      result = await answerQuestion(asked, answer, async () => (reread.screen = await refresh()));
    } catch {
      result = "gone";
    }
    sending.current = false;
    setBusy(false);
    onResult(result, result === "sent" ? asked : (reread.screen?.question ?? null));
    if (result === "sent") {
      if ("text" in answer) {
        setText("");
        composingFor.current = null;
      }
      window.setTimeout(() => void refresh().catch(() => {}), AFTER_SEND_MS);
    } else {
      // You have seen the new screen now; trying again answers that.
      composingFor.current = null;
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const key = quickKeyFor(event, empty);
    if (key) {
      event.preventDefault();
      event.stopPropagation();
      void send({ key });
      return;
    }
    if (
      event.key === "Enter" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !empty
    ) {
      event.preventDefault();
      void send({ text });
    }
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <label className="k-field k-field-sm">
        <CornerDownLeft className="size-3.5 shrink-0" aria-hidden />
        <input
          data-peek-autofocus
          value={text}
          // Not disabled: that would drop the keyboard out of the field.
          readOnly={busy}
          aria-busy={busy}
          onChange={(event) => {
            const value = event.target.value;
            if (value.trim() === "") composingFor.current = null;
            else if (composingFor.current === null) composingFor.current = shown;
            setText(value);
          }}
          onKeyDown={onKeyDown}
          placeholder="Type an answer, or Enter to accept"
          aria-label={`Answer ${title}`}
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      <div role="group" aria-label="Keys to press" className="flex flex-wrap items-center gap-1">
        {QUICK_KEYS.map((key) => {
          const label = quickKeyLabel(key);
          return (
            <button
              key={key}
              type="button"
              aria-disabled={busy}
              onClick={() => void send({ key })}
              aria-label={`Press ${label.name}`}
              title={`Press ${label.name} (${label.chord})`}
              className={cn(
                "k-keycap transition-colors hover:bg-veil-2 hover:text-foreground aria-disabled:opacity-50",
                key.length === 1 && "tabular-nums",
              )}
            >
              {label.glyph}
            </button>
          );
        })}
      </div>
    </div>
  );
}
