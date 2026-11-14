/**
 * Where the composers that send words to agents open, in every window: Send
 * to agent, Send when it finishes, and Send to several panes. One at a time.
 */

import { useEffect } from "react";

import { Dialog } from "@/components/ui/dialog";
import { closeSteer, startFocusHistory, useSteer } from "@/state/steer";

import { BroadcastDialog } from "./BroadcastDialog";
import { FollowUpDialog } from "./FollowUpDialog";
import { SendToAgentDialog } from "./SendToAgentDialog";

export function SteerHost() {
  const dialog = useSteer((state) => state.dialog);
  const serial = useSteer((state) => state.serial);

  useEffect(() => startFocusHistory(), []);

  return (
    <Dialog open={dialog !== null} onOpenChange={(open) => !open && closeSteer()}>
      {dialog?.kind === "send" ? (
        <SendToAgentDialog key={serial} projectId={dialog.projectId} refs={dialog.refs} />
      ) : dialog?.kind === "followUp" ? (
        <FollowUpDialog key={serial} paneId={dialog.paneId} />
      ) : dialog?.kind === "broadcast" ? (
        <BroadcastDialog key={serial} projectId={dialog.projectId} deckId={dialog.deckId} />
      ) : null}
    </Dialog>
  );
}
