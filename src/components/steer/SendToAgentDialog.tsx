/**
 * "Send to agent…": say "this, here" to an agent without typing a path.
 *
 * What it will send is shown as the text that will be typed. The note goes
 * first, the references after, and the agent defaults to the one you were in
 * last in this project. Send types and submits it — or, for an agent that is
 * busy, queues it for when its turn ends — and Insert types it into that
 * agent's prompt unsent and hands you the keyboard there, to keep writing.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Checkbox } from "@/components/inspector/git/shared";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  anyText,
  composeMessage,
  includeTextByDefault,
  refLabel,
  refText,
  type AgentRef,
} from "@/lib/agentMessage";
import { agentTargets, defaultTarget, deliveryFor } from "@/lib/agentTargets";
import { activeDeck, useKeel } from "@/state/store";
import { queueFollowUp } from "@/state/followUps";
import { closeSteer, deliverMessage, focusHistory, useSteer } from "@/state/steer";

import { Keycap, moveInList, refBase, submitKeys, TargetRow } from "./parts";

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function SendToAgentDialog({ projectId, refs }: { projectId: string; refs: AgentRef[] }) {
  const project = useKeel((state) => state.projects.find((item) => item.id === projectId) ?? null);
  const exited = useKeel((state) => state.exited);
  const status = useKeel((state) => state.status);
  const targets = useMemo(
    () => (project ? agentTargets([project], exited, status) : []),
    [project, exited, status],
  );
  const [picked, setPicked] = useState<string | null>(() =>
    defaultTarget(targets, focusHistory(), activeDeck(project)?.focused ?? null),
  );
  // The agent picked may exit while this is open.
  const target = targets.find((item) => item.paneId === picked) ?? null;
  useEffect(() => {
    if (!target && targets.length > 0) setPicked(defaultTarget(targets, focusHistory(), null));
  }, [target, targets]);

  const [note, setNote] = useState("");
  const hasText = anyText(refs);
  const [withText, setWithText] = useState(() => includeTextByDefault(refs));
  const field = useRef<HTMLTextAreaElement | null>(null);

  const pane = target && project
    ? project.decks.find((deck) => deck.id === target.deckId)?.panes[target.paneId]
    : undefined;
  const base = refBase(project?.path ?? "", pane?.cwd ?? null);
  const composed = composeMessage({ note, refs, includeText: hasText && withText, base });
  const quoted = refs.reduce((sum, ref) => sum + (refText(ref)?.body.split("\n").length ?? 0), 0);
  const delivery = target ? deliveryFor(target.status) : "now";
  const multiDeck = (project?.decks.length ?? 0) > 1;

  const send = () => {
    if (!target) return;
    if (delivery === "now") {
      void deliverMessage(target.paneId, composed.text, "send");
    } else if (queueFollowUp(target.paneId, composed.text)) {
      toast.success(`Queued for ${target.title}`, {
        description:
          delivery === "hold"
            ? "It goes once you've answered its question and the turn finishes."
            : "It goes when the turn it's on finishes.",
      });
    }
    closeSteer();
  };

  const insert = () => {
    if (!target) return;
    void deliverMessage(target.paneId, composed.text, "insert");
    // The keyboard goes to that pane, not back where it was.
    useSteer.setState({ restore: null });
    closeSteer();
  };

  return (
    <DialogContent
      showCloseButton={false}
      className="gap-0 p-0 sm:max-w-[520px]"
      onKeyDown={submitKeys(send, insert)}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        field.current?.focus();
      }}
      // Closing puts the keyboard back itself (`closeSteer`), or in the pane.
      onCloseAutoFocus={(event) => event.preventDefault()}
    >
      <div className="flex flex-col gap-1.5 px-5 pb-3 pt-5">
        <DialogTitle>Send to agent</DialogTitle>
        <DialogDescription className="sr-only">
          Type a reference to what you are looking at into an agent, with a note.
        </DialogDescription>
      </div>

      <div className="flex flex-col gap-3 px-5 pb-4">
        <div className="max-h-28 overflow-y-auto rounded-control bg-veil px-3 py-2 font-mono text-body leading-relaxed text-dim select-text">
          {refs.map((ref, index) => (
            <div key={index} className="truncate" title={refLabel(ref, base)}>
              {refLabel(ref, base)}
            </div>
          ))}
        </div>

        <div className="k-composer">
          <textarea
            ref={field}
            rows={1}
            value={note}
            spellCheck
            aria-label="Note for the agent"
            placeholder="What should it do with this?"
            onChange={(event) => setNote(event.target.value)}
            className="max-h-40 min-h-[34px] pb-2 [field-sizing:content]"
          />
        </div>

        {hasText ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Checkbox checked={withText} onChange={setWithText}>
              {refs.some((ref) => ref.kind === "change") ? "Include the change itself" : "Include the selected text"}
            </Checkbox>
            {withText ? (
              <span className="text-small text-faint">
                {composed.cut ? "Cut short to keep the message readable" : plural(quoted, "line")}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-col gap-1">
          <span className="text-small font-medium text-faint">To</span>
          {targets.length === 0 ? (
            <p className="rounded-control bg-veil px-3 py-2.5 text-body text-faint">
              No agent is running in {project?.name ?? "this project"}. Open one with Add terminals.
            </p>
          ) : (
            <div
              role="radiogroup"
              aria-label="Agent"
              className="-mx-1 max-h-48 overflow-y-auto"
              onKeyDown={(event) =>
                moveInList(event, targets.map((item) => item.paneId), picked, setPicked)
              }
            >
              {targets.map((item) => (
                <TargetRow
                  key={item.paneId}
                  target={item}
                  role="radio"
                  checked={item.paneId === target?.paneId}
                  detail={multiDeck ? item.deckName : undefined}
                  onToggle={() => setPicked(item.paneId)}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5 border-t border-line px-4 py-3">
        <p className="mr-auto flex items-center gap-1 text-small text-faint">
          <Keycap>Ctrl</Keycap>
          <Keycap>Enter</Keycap>
          <span>sends</span>
        </p>
        <Button size="sm" variant="ghost" onClick={closeSteer}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!target}
          title="Type it into the agent's prompt without sending, and go there (Ctrl+Shift+Enter)"
          onClick={insert}
        >
          Insert
        </Button>
        <Button size="sm" disabled={!target} onClick={send}>
          {delivery === "now" ? "Send" : "Send when it finishes"}
        </Button>
      </div>
    </DialogContent>
  );
}
