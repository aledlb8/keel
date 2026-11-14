/**
 * What a zoom key just did, said for a moment under the top bar: "Terminal
 * text 16 px". Ctrl+plus and Ctrl+minus change every terminal at once, and only
 * after you let go of the key (`lib/terminalLook.ts`), so without this a press
 * would look like it did nothing until the panes caught up. It is not a
 * toast: a pill in the island's shape just under the bar, drawn like a menu,
 * that cannot be clicked and goes on its own.
 */

import { useEffect, useState } from "react";
import { ALargeSmall } from "lucide-react";

import { FONT_SIZE } from "@/lib/settings";
import { onTerminalZoom } from "@/state/settings";

/** How long the hint stays after the last press. */
const HOLD_MS = 1_400;

export function ZoomHint() {
  const [shown, setShown] = useState<{ size: number; at: number } | null>(null);

  useEffect(() => onTerminalZoom((size) => setShown({ size, at: Date.now() })), []);

  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), HOLD_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  if (!shown) return null;
  const { size } = shown;
  const edge = size >= FONT_SIZE.max ? "largest" : size <= FONT_SIZE.min ? "smallest" : null;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-[46px] z-50 flex justify-center">
      <div
        role="status"
        aria-live="polite"
        // Faint on the top of the stack takes its raised step, as in a menu.
        className="flex h-[var(--keel-h-control)] items-center gap-2 rounded-full border border-line-strong bg-popover px-3 shadow-[var(--keel-lift)] [--keel-text-faint:var(--keel-text-faint-raised)] animate-in fade-in-0 slide-in-from-top-1 duration-150"
      >
        <ALargeSmall aria-hidden className="size-3.5 text-faint" />
        <span className="text-body text-dim">Terminal text</span>
        <span className="text-body font-medium tabular-nums text-foreground">{size} px</span>
        {edge ? (
          <span className="text-body text-faint">{edge}</span>
        ) : size !== FONT_SIZE.default ? (
          <span className="text-body text-faint">Ctrl+0 resets</span>
        ) : null}
      </div>
    </div>
  );
}
