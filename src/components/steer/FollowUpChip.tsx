/**
 * A pane's follow-up queue in its header: "2 queued", or "2 queued — held"
 * when something stopped it. Clicking opens the list, to edit, reorder,
 * cancel or send one now, and to let a held queue carry on.
 */

import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Popover } from "radix-ui";
import { ArrowDown, ArrowUp, ListOrdered, Pencil, Play, SendHorizontal, X } from "lucide-react";

import { MENU_SURFACE } from "@/components/ui/context-menu";
import { holdReason, queueLabel, type FollowUpView } from "@/lib/followUps";
import { cn } from "@/lib/utils";
import { deckOfPane, useKeel } from "@/state/store";
import {
  cancelFollowUp,
  editFollowUp,
  moveFollowUp,
  resumeFollowUps,
  sendFollowUpNow,
} from "@/state/followUps";

export function FollowUpChip({ paneId }: { paneId: string }) {
  const view = useKeel((state) => state.followUps[paneId]);
  const agentName = useKeel((state) => {
    for (const project of state.projects) {
      const pane = deckOfPane(project, paneId)?.panes[paneId];
      if (pane) return state.agents.find((item) => item.id === pane.agentId)?.name ?? "The agent";
    }
    return "The agent";
  });
  const [open, setOpen] = useState(false);
  const label = view ? queueLabel(view) : null;
  if (!view || !label) return null;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          title={
            view.hold
              ? holdReason(view.hold, agentName)
              : "Messages queued for when this turn finishes"
          }
          className="ml-1 flex h-5 min-w-0 shrink items-center gap-1 rounded-chip bg-veil-2 px-1.5 text-small text-dim transition-colors duration-100 animate-in fade-in-0 hover:bg-veil-3 hover:text-foreground data-[state=open]:bg-veil-3 data-[state=open]:text-foreground"
        >
          <ListOrdered aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{label}</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onCloseAutoFocus={(event) => event.preventDefault()}
          // Esc in a message being edited leaves the edit, not the list.
          onEscapeKeyDown={(event) => {
            if (event.target instanceof HTMLTextAreaElement) event.preventDefault();
          }}
          className={cn(MENU_SURFACE, "w-[340px] max-w-[calc(100vw-16px)] p-1.5")}
        >
          <QueueList paneId={paneId} view={view} agentName={agentName} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function QueueList({
  paneId,
  view,
  agentName,
}: {
  paneId: string;
  view: FollowUpView;
  agentName: string;
}) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  /** The edit is over, saved or not; a blur as the field goes must not save it again. */
  const done = useRef(false);

  const startEdit = (id: string, text: string) => {
    done.current = false;
    setEditing({ id, text });
  };
  const save = () => {
    if (!editing || done.current) return;
    done.current = true;
    editFollowUp(paneId, editing.id, editing.text);
    setEditing(null);
  };
  const onEditKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      save();
    } else if (event.key === "Escape") {
      // Leave the edit, not the list.
      event.preventDefault();
      event.stopPropagation();
      done.current = true;
      setEditing(null);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2 px-1.5 pb-0.5 pt-1">
        <p className="min-w-0 flex-1 text-small text-faint">
          {view.hold
            ? holdReason(view.hold, agentName)
            : "One goes each time a turn finishes. Nothing is sent if a turn fails or is stopped."}
        </p>
        {view.hold && view.hold !== "waiting" ? (
          <button
            type="button"
            className="k-tag shrink-0 gap-1"
            title="Send the next message once the agent is at rest"
            onClick={() => resumeFollowUps(paneId)}
          >
            <Play aria-hidden className="size-2.5" />
            Resume
          </button>
        ) : null}
      </div>
      <ol className="flex flex-col gap-px">
        {view.items.map((item, index) => (
          <li
            key={item.id}
            className="group/item flex items-start gap-2 rounded-chip px-1.5 py-1 hover:bg-veil-2 focus-within:bg-veil-2"
          >
            <span className="w-3 shrink-0 pt-px text-right font-mono text-micro tabular-nums text-faint">
              {index + 1}
            </span>
            {editing?.id === item.id ? (
              <div className="k-composer min-w-0 flex-1">
                <textarea
                  autoFocus
                  rows={2}
                  value={editing.text}
                  aria-label="Edit queued message"
                  onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                  onKeyDown={onEditKey}
                  onBlur={save}
                  className="max-h-40 pb-2 text-body [field-sizing:content]"
                />
              </div>
            ) : (
              <p
                className="min-w-0 flex-1 cursor-text whitespace-pre-wrap break-words text-body text-dim line-clamp-3"
                title="Double-click to edit"
                onDoubleClick={() => startEdit(item.id, item.text)}
              >
                {item.text}
              </p>
            )}
            <span className="flex shrink-0 items-center gap-px opacity-60 group-hover/item:opacity-100 group-focus-within/item:opacity-100">
              <ItemButton
                label="Move up"
                disabled={index === 0}
                onClick={() => moveFollowUp(paneId, item.id, -1)}
              >
                <ArrowUp className="size-3" />
              </ItemButton>
              <ItemButton
                label="Move down"
                disabled={index === view.items.length - 1}
                onClick={() => moveFollowUp(paneId, item.id, 1)}
              >
                <ArrowDown className="size-3" />
              </ItemButton>
              <ItemButton label="Edit" onClick={() => startEdit(item.id, item.text)}>
                <Pencil className="size-3" />
              </ItemButton>
              <ItemButton label="Send now" onClick={() => sendFollowUpNow(paneId, item.id)}>
                <SendHorizontal className="size-3" />
              </ItemButton>
              <ItemButton label="Cancel this message" danger onClick={() => cancelFollowUp(paneId, item.id)}>
                <X className="size-3" />
              </ItemButton>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function ItemButton({
  label,
  disabled,
  danger,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      data-danger={danger ? "true" : undefined}
      onClick={onClick}
      className="k-icon-btn size-[22px] disabled:opacity-30"
    >
      {children}
    </button>
  );
}
