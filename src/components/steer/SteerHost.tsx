/**
 * Where the composers that send words to agents open, in every window. One
 * at a time.
 */

import { Dialog } from "@/components/ui/dialog";
import { closeSteer, useSteer } from "@/state/steer";

import { FollowUpDialog } from "./FollowUpDialog";

export function SteerHost() {
  const dialog = useSteer((state) => state.dialog);
  const serial = useSteer((state) => state.serial);

  return (
    <Dialog open={dialog !== null} onOpenChange={(open) => !open && closeSteer()}>
      {dialog?.kind === "followUp" ? <FollowUpDialog key={serial} paneId={dialog.paneId} /> : null}
    </Dialog>
  );
}
