/**
 * "Send when it finishes…": write the next message now, and have it typed
 * when the agent's turn ends as done. An agent at rest gets it at once. See
 * `lib/followUps.ts` for what holds a queue instead.
 */

import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { deliveryFor } from "@/lib/agentTargets";
import { isAwakePane } from "@/lib/parking";
import { runsAgent } from "@/lib/terminalKeys";
import { deckOfPane, useKeel } from "@/state/store";
import { queueFollowUp } from "@/state/followUps";
import { closeSteer } from "@/state/steer";

import { Keycap, submitKeys, TargetMark } from "./parts";

export function FollowUpDialog({ paneId }: { paneId: string }) {
  const pane = useKeel((state) => {
    for (const project of state.projects) {
      const found = deckOfPane(project, paneId)?.panes[paneId];
      if (found) return found;
    }
    return null;
  });
  // A parked pane's exit is cleared, so only asking whether it is awake tells.
  const running = useKeel(
    (state) => runsAgent(pane ?? undefined, paneId in state.exited) && isAwakePane(state.projects, paneId),
  );
  const status = useKeel((state) => state.status[paneId] ?? "idle");
  const agentName = useKeel(
    (state) => state.agents.find((item) => item.id === pane?.agentId)?.name ?? "The agent",
  );
  const already = useKeel((state) => state.followUps[paneId]?.items.length ?? 0);
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement | null>(null);
  const delivery = deliveryFor(status);
  const ready = running && text.trim().length > 0;

  const submit = () => {
    if (!ready) return;
    if (queueFollowUp(paneId, text)) closeSteer();
  };

  const when = !running
    ? `${agentName} isn't running in this pane any more.`
    : already > 0
      ? `Goes after the ${already === 1 ? "message" : `${already} messages`} already queued, one per finished turn.`
      : delivery === "now"
        ? `${agentName} isn't working, so this goes now.`
        : delivery === "hold"
          ? `${agentName} is waiting for your answer. This goes once you've answered and the turn finishes.`
          : `Goes when ${agentName} finishes this turn. If the turn fails or is stopped, it waits for you.`;

  return (
    <DialogContent
      showCloseButton={false}
      className="gap-0 p-0 sm:max-w-[480px]"
      onKeyDown={submitKeys(submit)}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        field.current?.focus();
      }}
      onCloseAutoFocus={(event) => event.preventDefault()}
    >
      <div className="flex flex-col gap-1.5 px-5 pb-3 pt-5">
        <DialogTitle className="flex min-w-0 items-center gap-2">
          <span className="shrink-0">Send when it finishes</span>
          {pane?.agentId ? <TargetMark agentId={pane.agentId} size={16} /> : null}
          <span className="min-w-0 truncate font-normal text-dim">{pane?.title}</span>
        </DialogTitle>
        <DialogDescription className="text-body">{when}</DialogDescription>
      </div>
      <div className="px-5 pb-4">
        <div className="k-composer">
          <textarea
            ref={field}
            rows={3}
            value={text}
            spellCheck
            aria-label="Message to send"
            placeholder="What it should do next"
            onChange={(event) => setText(event.target.value)}
            className="max-h-60 pb-2 [field-sizing:content] min-h-[72px]"
          />
        </div>
      </div>
      <div className="flex items-center gap-1.5 border-t border-line px-4 py-3">
        <p className="mr-auto flex items-center gap-1 text-small text-faint">
          <Keycap>Ctrl</Keycap>
          <Keycap>Enter</Keycap>
          <span>{delivery === "now" && already === 0 ? "sends" : "queues"}</span>
        </p>
        <Button size="sm" variant="ghost" onClick={closeSteer}>
          Cancel
        </Button>
        <Button size="sm" disabled={!ready} onClick={submit}>
          {delivery === "now" && already === 0 ? "Send" : "Queue"}
        </Button>
      </div>
    </DialogContent>
  );
}
