/**
 * Quiet mode, while it is on: a mark in the status bar beside the Telegram
 * and VPN chips, in the same voice. Quiet mode silences every alert, so it
 * must never be left on by accident — the mark says it is on (and until
 * when), and clicking it turns it off.
 */

import { BellOff } from "lucide-react";

import { quietActive } from "@/lib/settings";
import { quietUntilLabel, setQuiet } from "@/state/settings";
import { useKeel } from "@/state/store";

export function QuietChip() {
  const alerts = useKeel((state) => state.settings.alerts);
  // Its end is checked as it draws; the main window also turns it off then.
  if (!quietActive(alerts, Date.now())) return null;
  const until = quietUntilLabel(alerts.quietUntil);
  const title = `Quiet mode is on${until ? ` ${until}` : ""}: no sounds or desktop notifications from agents. Click to turn it off.`;

  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={() => setQuiet(false)}
      className="flex h-[var(--keel-h-chip)] shrink-0 items-center gap-1.5 rounded-chip px-2 text-small font-medium text-dim transition-colors hover:bg-veil-2 hover:text-foreground"
    >
      <BellOff aria-hidden className="size-3" />
      Quiet
      {until ? <span className="font-normal text-faint">{until}</span> : null}
    </button>
  );
}
