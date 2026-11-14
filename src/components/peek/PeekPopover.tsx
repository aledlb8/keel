/**
 * The peek as a popover, and the hover-and-key behaviour that opens it.
 *
 * Opened by the pointer resting on a row, it never takes the keyboard: you
 * are looking, not typing. Opened from the keyboard (Ctrl+Space, see
 * `isPeekKey`) the keyboard goes in — to the answer field when the agent is
 * asking something, else to "Go to it" — and Esc or Ctrl+Space hands it back
 * where it was. Esc closes the peek before anything it sits on, since it is
 * the topmost layer: in the switcher, the first Esc closes the peek, the
 * second the switcher.
 *
 * A peek follows its row by looking it up, not by holding on to it: answer an
 * agent on the board and its row moves from "Waiting on you" to "Working" — a
 * new element in another list — and the peek stays open to show what the
 * agent did with the answer.
 */

import {
  useCallback,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Popover, Slot } from "radix-ui";
import { create } from "zustand";

import { PanePeek } from "@/components/peek/PanePeek";
import { isPeekKey, PEEK_HOVER_MS, PEEK_LEAVE_MS } from "@/lib/peek";
import { cn } from "@/lib/utils";

type Side = "top" | "right" | "bottom" | "left";
type Align = "start" | "center" | "end";

export interface PeekPlacement {
  side?: Side | undefined;
  align?: Align | undefined;
  /** Keep reading while another window has the keyboard (the agent board). */
  glance?: boolean | undefined;
  onGo: (paneId: string) => void;
}

export interface PeekPopoverProps extends PeekPlacement {
  paneId: string;
  /** What it hangs from, looked up each time it is placed. */
  locate: () => HTMLElement | null;
  /**
   * Opened from the keyboard, or clicked into: the keyboard goes in when it
   * opens, and back when Esc closes it.
   */
  takeFocus: boolean;
  onClose: () => void;
  onPointerEnter?: (() => void) | undefined;
  onPointerLeave?: (() => void) | undefined;
  /** The keyboard went into the peek, so a hover peek should stay open. */
  onEngage?: (() => void) | undefined;
}

/**
 * An anchor that finds its element again each time it is measured, and keeps
 * the last place it was seen while the element is between two renders. Its
 * scroll container is the first element's, so scrolling a list moves the peek.
 */
function liveAnchor(locate: () => HTMLElement | null) {
  const first = locate();
  let last = first?.getBoundingClientRect() ?? new DOMRect();
  const anchor: { getBoundingClientRect: () => DOMRect; contextElement?: Element } = {
    getBoundingClientRect: () => {
      const element = locate();
      if (element?.isConnected) last = element.getBoundingClientRect();
      return last;
    },
  };
  if (first) anchor.contextElement = first;
  return { current: anchor };
}

export function PeekPopover({
  paneId,
  locate,
  takeFocus,
  side = "bottom",
  align = "start",
  glance = false,
  onGo,
  onClose,
  onPointerEnter,
  onPointerLeave,
  onEngage,
}: PeekPopoverProps) {
  const titleId = useId();
  const content = useRef<HTMLDivElement | null>(null);
  const [anchor] = useState(() => liveAnchor(locate));
  // Where the keyboard was, to give it back when the peek is put away.
  const [returnTo] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const putAway = useRef(false);

  return (
    <Popover.Root open onOpenChange={(open) => !open && onClose()}>
      <Popover.Anchor virtualRef={anchor} />
      <Popover.Portal>
        <Popover.Content
          ref={content}
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={8}
          // A dialog once you are in it. Merely hovered it is a region: an
          // open dialog holds back the window's shortcuts, and a pointer
          // resting on the island must not take F8 or Ctrl+P away.
          role={takeFocus ? "dialog" : "region"}
          aria-labelledby={titleId}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (!takeFocus) return;
            content.current?.querySelector<HTMLElement>("[data-peek-autofocus]")?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!putAway.current) return;
            // The row it opened from may have been drawn again since.
            (returnTo?.isConnected ? returnTo : locate())?.focus();
          }}
          onEscapeKeyDown={(event) => {
            // Shift+Esc in the answer field is Esc for the agent, not for the peek.
            if (event.shiftKey) event.preventDefault();
            else putAway.current = true;
          }}
          onFocusCapture={onEngage}
          onKeyDown={(event) => {
            // The key that opened it closes it, from inside too.
            if (!isPeekKey(event)) return;
            event.preventDefault();
            event.stopPropagation();
            putAway.current = true;
            onClose();
          }}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          className={cn(
            "z-50 origin-(--radix-popover-content-transform-origin) outline-none",
            "data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
            "duration-150",
          )}
        >
          <PanePeek
            paneId={paneId}
            titleId={titleId}
            glance={glance}
            onGo={(id) => {
              onClose();
              onGo(id);
            }}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// ---- Peeking from rows and marks ------------------------------------------------

type Mode = "hover" | "key";

interface OpenPeek {
  paneId: string;
  mode: Mode;
  placement: PeekPlacement;
}

/** The one peek open in this window from a row or a mark (the switcher keeps its own). */
const usePeekState = create<{ open: OpenPeek | null }>(() => ({ open: null }));

let opening: ReturnType<typeof setTimeout> | undefined;
let closing: ReturnType<typeof setTimeout> | undefined;

function closePeek() {
  clearTimeout(opening);
  clearTimeout(closing);
  usePeekState.setState({ open: null });
}

function openPeek(paneId: string, mode: Mode, placement: PeekPlacement) {
  clearTimeout(opening);
  clearTimeout(closing);
  usePeekState.setState({ open: { paneId, mode, placement } });
}

/** A hover peek closes once the pointer has been off it and its row a moment. */
function leavePeek() {
  clearTimeout(opening);
  if (usePeekState.getState().open?.mode !== "hover") return;
  clearTimeout(closing);
  closing = setTimeout(() => {
    if (usePeekState.getState().open?.mode === "hover") closePeek();
  }, PEEK_LEAVE_MS);
}

function stayOnPeek() {
  clearTimeout(closing);
}

/** The element a pane's peek hangs from in this window. */
function anchorOf(paneId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-peek-anchor="${CSS.escape(paneId)}"]`);
}

/** Spread on whatever the pointer rests on to peek; the peek hangs from it. */
export interface PeekHoverProps {
  "data-peek-anchor"?: string | undefined;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

/** Spread on whatever takes the keyboard to peek with Ctrl+Space. */
export interface PeekKeyProps {
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  "aria-keyshortcuts": string;
}

/**
 * Peek at `paneId` by resting the pointer on an element for `PEEK_HOVER_MS`,
 * or with Ctrl+Space while it has the keyboard. A hover peek closes once the
 * pointer has been off both the element and the peek for `PEEK_LEAVE_MS`,
 * unless you have clicked into it; a keyboard peek stays until put away.
 * The peek itself is drawn by `PeekHost`, once per window.
 */
export function usePeekTrigger(paneId: string | null, placement: PeekPlacement) {
  const placementRef = useRef(placement);
  placementRef.current = placement;
  const open = usePeekState((state) => state.open !== null);

  const onPointerEnter = useCallback(() => {
    clearTimeout(closing);
    const current = usePeekState.getState().open;
    if (paneId === null || current?.paneId === paneId) return;
    clearTimeout(opening);
    opening = setTimeout(() => {
      // One opened from the keyboard stays until it is put away.
      if (usePeekState.getState().open?.mode === "key") return;
      openPeek(paneId, "hover", placementRef.current);
    }, PEEK_HOVER_MS);
  }, [paneId]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (paneId === null || !isPeekKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (usePeekState.getState().open?.paneId === paneId) closePeek();
      else openPeek(paneId, "key", placementRef.current);
    },
    [paneId],
  );

  const hoverProps: PeekHoverProps = {
    "data-peek-anchor": paneId ?? undefined,
    onPointerEnter,
    onPointerLeave: leavePeek,
  };
  const keyProps: PeekKeyProps = { onKeyDown, "aria-keyshortcuts": "Control+Space" };
  return { hoverProps, keyProps, open };
}

/** Draws the peek opened by any `usePeekTrigger` in this window. Render it once. */
export function PeekHost() {
  const open = usePeekState((state) => state.open);
  if (!open) return null;
  const { paneId } = open;
  return (
    <PeekPopover
      // Another pane is another peek: a fresh screen, and a fresh place to go back to.
      key={paneId}
      {...open.placement}
      paneId={paneId}
      locate={() => anchorOf(paneId)}
      takeFocus={open.mode === "key"}
      onClose={closePeek}
      onPointerEnter={stayOnPeek}
      onPointerLeave={leavePeek}
      onEngage={() => {
        stayOnPeek();
        const current = usePeekState.getState().open;
        if (current?.mode === "hover") usePeekState.setState({ open: { ...current, mode: "key" } });
      }}
    />
  );
}

/**
 * A list item that peeks: an `<li>` whose one child — the row's button — is
 * what the pointer rests on and what takes Ctrl+Space. The child keeps its own
 * handlers; these are added to them (`Slot`).
 */
export function PeekItem({
  paneId,
  children,
  ...placement
}: PeekPlacement & { paneId: string; children: ReactNode }) {
  const peek = usePeekTrigger(paneId, placement);
  return (
    <li>
      <Slot.Root {...peek.hoverProps} {...peek.keyProps}>
        {children}
      </Slot.Root>
    </li>
  );
}
