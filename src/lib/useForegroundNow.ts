/**
 * The time, for a component that shows a duration, refreshed every
 * `CLOCK_TICK_MS` while its window is in front (see `startForegroundClock`).
 * Only the component that calls it re-renders, and nothing ticks while
 * `active` is false — say, while nothing on screen is working.
 */

import { useEffect, useState } from "react";

import { CLOCK_TICK_MS } from "./turnClock.ts";
import { startForegroundClock } from "./windowFocus.ts";

export function useForegroundNow(active = true, glance = false): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    return startForegroundClock(() => setNow(Date.now()), CLOCK_TICK_MS, glance);
  }, [active, glance]);
  return now;
}
