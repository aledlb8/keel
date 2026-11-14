/**
 * A pane's screen, seen from somewhere else: the last rows of its terminal as
 * plain text in the terminal's face, dim, the agent's own layout kept. A pane
 * waiting on you gets an answer bar under it (`AnswerBar`); any other pane is
 * read-only, with one way on — go to it.
 */

import { useMemo, useState } from "react";
import { ArrowUpRight } from "lucide-react";

import { AgentMark } from "@/components/AgentMark";
import { StatusDot } from "@/components/StatusDot";
import { AnswerBar } from "@/components/peek/AnswerBar";
import { usePaneScreen } from "@/components/peek/usePaneScreen";
import { paneRefs } from "@/lib/island";
import {
  answerNotice,
  equalQuestions,
  PEEK_ROWS,
  peekStatusWords,
  runsAgentNow,
  type AnswerResult,
  type Question,
} from "@/lib/peek";
import { agentAccent } from "@/lib/tokens";
import { useKeel } from "@/state/store";

/** Line height of the screen rows, in em; the box is always `PEEK_ROWS` of them tall. */
const ROW_EM = 1.4;

export function PanePeek({
  paneId,
  titleId,
  glance,
  onGo,
}: {
  paneId: string;
  /** For the popover to be named by the pane's title. */
  titleId: string;
  /** Keep reading while another window has the keyboard (the agent board). */
  glance: boolean;
  onGo: (paneId: string) => void;
}) {
  const projects = useKeel((state) => state.projects);
  const agents = useKeel((state) => state.agents);
  const status = useKeel((state) => state.status[paneId] ?? "idle");
  const exited = useKeel((state) => paneId in state.exited);
  const live = useKeel((state) => runsAgentNow(state, paneId));
  const ref = useMemo(
    () => paneRefs(projects).find((item) => item.paneId === paneId) ?? null,
    [projects, paneId],
  );
  const agent = ref?.agentId ? agents.find((item) => item.id === ref.agentId) : undefined;
  const { screen, refresh } = usePaneScreen(paneId, glance);
  const [notice, setNotice] = useState<{ result: AnswerResult; question: Question | null } | null>(
    null,
  );
  // What the last answer did stays said until the agent asks something new.
  const question = screen?.question ?? null;
  const result =
    notice && (question === null || equalQuestions(question, notice.question))
      ? notice.result
      : null;

  const title = ref?.title ?? "Closed terminal";
  const where = ref
    ? ref.deckCount > 1
      ? `${ref.projectName} / ${ref.deckName}`
      : ref.projectName
    : "";
  const hasAgent = ref?.agentId != null;
  // Only an agent asking something can be answered; a plain shell never is.
  const asking = live && status === "waiting";

  return (
    <div className="flex w-[min(560px,calc(100vw-16px))] flex-col overflow-hidden rounded-window border border-line-strong bg-popover text-foreground shadow-[var(--keel-lift-strong)]">
      <header className="flex items-center gap-2.5 px-3 pb-2 pt-2.5">
        <AgentMark
          agentId={ref?.agentId ?? null}
          name={agent?.name}
          accent={agentAccent(agent?.accent)}
          size={20}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span id={titleId} className="truncate text-row text-foreground">
            {title}
          </span>
          {where ? <span className="truncate text-small text-faint">{where}</span> : null}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-small text-dim">
          <StatusDot status={live ? status : "idle"} />
          {/* Like the board: an agent whose process is gone has exited. */}
          {peekStatusWords(status, hasAgent, exited || (hasAgent && !live))}
        </span>
      </header>

      <div
        role="region"
        aria-label={`Last lines of ${title}'s screen`}
        className="mx-2 rounded-control bg-[color:var(--keel-term-solid)] px-2.5 py-2"
      >
        <div
          className="flex flex-col justify-end overflow-hidden text-small text-dim"
          style={{
            height: `${PEEK_ROWS * ROW_EM}em`,
            lineHeight: ROW_EM,
            fontFamily: "var(--keel-font-term)",
          }}
        >
          {screen === null ? (
            <p className="font-sans text-faint">Reading the screen…</p>
          ) : screen.text === null ? (
            <p className="font-sans text-faint">This terminal isn&apos;t running.</p>
          ) : screen.lines.length === 0 ? (
            <p className="font-sans text-faint">The screen is empty.</p>
          ) : (
            screen.lines.map((line, index) => (
              // Rows have no identity of their own; their place is the key.
              <div key={index} className="overflow-hidden text-ellipsis whitespace-pre">
                {line || "\u00a0"}
              </div>
            ))
          )}
        </div>
      </div>

      <footer className="flex items-start gap-2 px-3 pb-2.5 pt-2">
        {asking ? (
          <AnswerBar
            title={title}
            shown={question}
            refresh={refresh}
            onResult={(answered, about) =>
              setNotice(answered ? { result: answered, question: about } : null)
            }
          />
        ) : (
          <span className="flex-1" />
        )}
        {ref ? (
          <button
            type="button"
            // Read-only, it is the one thing to do here; the keyboard lands on it.
            data-peek-autofocus={asking ? undefined : true}
            onClick={() => onGo(paneId)}
            className="flex h-[var(--keel-h-control)] shrink-0 items-center gap-1 rounded-full bg-foreground pl-2.5 pr-2 text-small font-medium text-background transition-opacity hover:opacity-85"
          >
            Go to it
            <ArrowUpRight className="size-3" />
          </button>
        ) : null}
      </footer>
      <p
        aria-live="polite"
        className={result ? "px-3 pb-2.5 text-small text-dim" : "sr-only"}
      >
        {result ? answerNotice(result) : ""}
      </p>
    </div>
  );
}
