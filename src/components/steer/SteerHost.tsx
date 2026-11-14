/**
 * Where the composers that send words to agents open, in every window: Send
 * to agent and Send when it finishes. One at a time.
 */

import { useEffect } from "react";

import { Dialog } from "@/components/ui/dialog";
import { closeSteer, startFocusHistory, useSteer } from "@/state/steer";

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
      ) : null}
    </Dialog>
  );
}
