/**
 * A pane's turn, from its menu: what the agent's latest turn changed, and
 * taking it back. Built when the menu opens, like every other entry; empty for
 * a pane that has had no turn this session.
 */

import { FileDiff, Undo2 } from "lucide-react";

import type { MenuEntry } from "@/components/menu/MenuEntries";
import { rewindBlock } from "@/lib/turns";
import { useKeel } from "@/state/store";
import { paneTurn, rewindTurn, showPaneTurn, useTurns } from "@/state/turns";
import { useWorkspace } from "@/state/workspace";

export function turnEntries(projectId: string, paneId: string): MenuEntry[] {
  const turn = paneTurn(paneId);
  if (!turn) return [];
  const project = useKeel.getState().projects.find((item) => item.id === projectId);
  // A rewind works on the project the git panel has open; from another
  // project's pane, "Changes this turn" brings it forward first.
  const inFront = project !== undefined && useWorkspace.getState().root === project.path;
  const { turns, busy } = useTurns.getState();
  const blocked = rewindBlock(turn, turns, Date.now());
  const entries: MenuEntry[] = [
    {
      kind: "item",
      label: turn.endedAt === null ? "Changes so far this turn" : "Changes this turn",
      icon: FileDiff,
      onSelect: () => showPaneTurn(projectId, paneId),
    },
  ];
  if (inFront) {
    entries.push({
      kind: "item",
      label: "Rewind this turn…",
      icon: Undo2,
      destructive: true,
      disabled: busy || blocked !== null,
      onSelect: () => {
        showPaneTurn(projectId, paneId);
        void rewindTurn(turn.id);
      },
    });
  }
  return entries;
}
