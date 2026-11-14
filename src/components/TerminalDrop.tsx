/**
 * Files dropped on a terminal become their paths at the prompt.
 *
 * From the file tree or the git changes list the drag carries the paths, typed
 * relative to the shell's folder when they are inside it. From Explorer or a
 * browser the webview hands over a file's bytes but never its path, so images
 * are saved where Keel keeps pasted ones and that path is typed; anything else
 * gets a word about the file tree instead (`pasteFiles`). Either way the text
 * goes in as a paste — bracketed when the program asked for that — and nothing
 * presses Enter.
 *
 * Only those two kinds of drag are taken. A pane dragged by its header, a tab, a
 * deck or a sidebar row passes straight through, so nothing here competes with
 * docking, swapping or reordering. The target looks like the place a dragged
 * pane would land.
 */

import { useEffect, useRef, useState } from "react";

import {
  dropEffectFor,
  dropLabel,
  dropOfferOf,
  readPathDrag,
  sameOffer,
  type DropOffer,
} from "@/lib/pathDrag";
import { filesOf, pasteFiles, pastePaths } from "@/lib/terminalFiles";
import { cn } from "@/lib/utils";

/**
 * A drag that ends somewhere odd — the window losing focus mid-drag — may
 * never say it left. While one is over the pane `dragover` repeats (the spec
 * allows as slow as every 550ms), so silence this long means it has gone.
 */
const STALE_MS = 1500;

function offerOf(data: DataTransfer | null): DropOffer | null {
  if (!data) return null;
  return dropOfferOf(
    Array.from(data.types),
    Array.from(data.items, (item) => ({ kind: item.kind, type: item.type })),
  );
}

export function TerminalDrop({
  paneId,
  onInsert,
}: {
  paneId: string;
  /** Type text into the terminal as a paste, and give it the keyboard. */
  onInsert: (text: string) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [offer, setOffer] = useState<DropOffer | null>(null);
  const insert = useRef(onInsert);
  insert.current = onInsert;

  useEffect(() => {
    const pane = ref.current?.parentElement;
    if (!pane) return;
    let stale: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      clearTimeout(stale);
      setOffer(null);
    };

    const hover = (event: DragEvent) => {
      const data = event.dataTransfer;
      const next = offerOf(data);
      if (!data || !next) return;
      event.preventDefault();
      data.dropEffect = dropEffectFor(data.effectAllowed);
      setOffer((current) => (sameOffer(current, next) ? current : next));
      clearTimeout(stale);
      stale = setTimeout(clear, STALE_MS);
    };
    const leave = (event: DragEvent) => {
      if (pane.contains(event.relatedTarget as Node | null)) return;
      clear();
    };
    const drop = (event: DragEvent) => {
      const data = event.dataTransfer;
      const next = offerOf(data);
      clear();
      if (!data || !next) return;
      event.preventDefault();
      event.stopPropagation();
      if (next.kind === "paths") {
        pastePaths(paneId, readPathDrag(data), (text) => insert.current(text));
      } else {
        void pasteFiles(paneId, filesOf(data), (text) => insert.current(text));
      }
    };

    pane.addEventListener("dragenter", hover);
    pane.addEventListener("dragover", hover);
    pane.addEventListener("dragleave", leave);
    pane.addEventListener("drop", drop);
    return () => {
      clearTimeout(stale);
      pane.removeEventListener("dragenter", hover);
      pane.removeEventListener("dragover", hover);
      pane.removeEventListener("dragleave", leave);
      pane.removeEventListener("drop", drop);
    };
  }, [paneId]);

  return (
    <div
      ref={ref}
      aria-hidden
      className={cn("pointer-events-none absolute inset-0 z-30 p-1.5", !offer && "hidden")}
    >
      {offer ? (
        <div className="k-fade-in grid h-full w-full place-items-center rounded-window border border-foreground/35 bg-foreground/[0.07]">
          <span className="rounded-chip bg-popover px-2 py-1 text-body text-dim shadow-[var(--keel-lift)]">
            {dropLabel(offer)}
          </span>
        </div>
      ) : null}
    </div>
  );
}
