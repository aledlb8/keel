/**
 * "Send to several panes…": one prompt, many agents.
 *
 * Agent panes are listed by deck, the current project's first, with the
 * agents at rest on the deck in front already ticked. A working agent can be
 * ticked too: it gets the prompt queued for when its turn ends. Each row says
 * which it will be. Plain shells are never listed — they would run it.
 */

import { useMemo, useRef, useState } from "react";

import { Checkbox } from "@/components/inspector/git/shared";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  agentTargets,
  broadcastPicks,
  deliveryFor,
  groupTargets,
} from "@/lib/agentTargets";
import { useKeel } from "@/state/store";
import { broadcast, closeSteer } from "@/state/steer";

import { Keycap, submitKeys, TargetRow } from "./parts";

export function BroadcastDialog({
  projectId,
  deckId,
}: {
  projectId: string | null;
  deckId: string | null;
}) {
  const projects = useKeel((state) => state.projects);
  const exited = useKeel((state) => state.exited);
  const status = useKeel((state) => state.status);
  const all = useMemo(() => agentTargets(projects, exited, status), [projects, exited, status]);
  const here = useMemo(() => all.filter((target) => target.projectId === projectId), [all, projectId]);
  const [everywhere, setEverywhere] = useState(() => here.length === 0);
  const shown = useMemo(
    () => (everywhere ? [...here, ...all.filter((target) => target.projectId !== projectId)] : here),
    [everywhere, here, all, projectId],
  );
  const [picked, setPicked] = useState<Set<string>>(() => new Set(broadcastPicks(here, deckId)));
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement | null>(null);

  const chosen = shown.filter((target) => picked.has(target.paneId));
  const queued = chosen.filter((target) => deliveryFor(target.status) !== "now").length;
  const ready = chosen.length > 0 && text.trim().length > 0;
  const otherProjects = all.some((target) => target.projectId !== projectId);

  const toggle = (ids: string[], on: boolean) =>
    setPicked((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const submit = () => {
    if (!ready) return;
    void broadcast(chosen.map((target) => target.paneId), text);
    closeSteer();
  };

  return (
    <DialogContent
      showCloseButton={false}
      className="gap-0 p-0 sm:max-w-[520px]"
      onKeyDown={submitKeys(submit)}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        field.current?.focus();
      }}
      onCloseAutoFocus={(event) => event.preventDefault()}
    >
      <div className="flex flex-col gap-1.5 px-5 pb-3 pt-5">
        <DialogTitle>Send to several panes</DialogTitle>
        <DialogDescription className="text-body">
          Agents at rest get it now. Working ones get it when their turn finishes.
        </DialogDescription>
      </div>

      <div className="flex flex-col gap-3 px-5 pb-4">
        <div className="k-composer">
          <textarea
            ref={field}
            rows={3}
            value={text}
            spellCheck
            aria-label="Prompt"
            placeholder="The prompt for every agent you tick"
            onChange={(event) => setText(event.target.value)}
            className="max-h-48 min-h-[72px] pb-2 [field-sizing:content]"
          />
        </div>

        <div className="flex flex-col gap-1">
          {shown.length === 0 ? (
            <p className="rounded-control bg-veil px-3 py-2.5 text-body text-faint">
              No agents are running{everywhere ? "" : " in this project"}.
            </p>
          ) : (
            <div className="-mx-1 max-h-64 overflow-y-auto">
              {groupTargets(shown).map((group) => {
                const ids = group.targets.map((target) => target.paneId);
                const whole = ids.every((id) => picked.has(id));
                return (
                  <div key={group.deckId} role="group" aria-label={group.deckName} className="pb-1">
                    <button
                      type="button"
                      title={whole ? "Untick this deck" : "Tick this deck"}
                      onClick={() => toggle(ids, !whole)}
                      className="flex h-6 w-full items-center gap-1.5 px-2 text-left text-small font-medium text-faint hover:text-dim"
                    >
                      <span className="truncate">
                        {group.projectId !== projectId ? `${group.projectName} / ` : ""}
                        {group.deckName}
                      </span>
                    </button>
                    {group.targets.map((target) => (
                      <TargetRow
                        key={target.paneId}
                        target={target}
                        role="checkbox"
                        checked={picked.has(target.paneId)}
                        showDelivery
                        onToggle={() => toggle([target.paneId], !picked.has(target.paneId))}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          )}
          {otherProjects ? (
            <div className="pt-1">
              <Checkbox checked={everywhere} onChange={setEverywhere}>
                Include other projects
              </Checkbox>
            </div>
          ) : null}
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
        <Button size="sm" disabled={!ready} onClick={submit}>
          {chosen.length === 0
            ? "Send"
            : queued === chosen.length
              ? `Queue for ${chosen.length}`
              : `Send to ${chosen.length}`}
        </Button>
      </div>
    </DialogContent>
  );
}
