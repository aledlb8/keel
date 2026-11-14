/**
 * When a tooltip shows (see `components/TitleTips.tsx`).
 *
 * Kept apart from the component so the two ways of reaching a control — the
 * pointer resting on it and the keyboard landing on it — share one clock.
 */

/** How long the pointer, or keyboard focus, has to rest before a tip shows. */
export const TIP_OPEN_DELAY = 450;
/** Moving to a neighbour within this long of a tip closing skips the delay. */
export const TIP_SKIP_WINDOW = 350;

/**
 * How long to wait before showing the next tip: nothing while one is already
 * up or has only just closed — walking along a toolbar, by mouse or by Tab —
 * and the full delay otherwise.
 */
export function tipDelay(open: boolean, lastClosed: number, now: number): number {
  return open || now - lastClosed < TIP_SKIP_WINDOW ? 0 : TIP_OPEN_DELAY;
}

/**
 * Whether a control that just took focus should get its tip. Only keyboard
 * focus does: the platform has to agree it is keyboard focus (`:focus-visible`,
 * the same test that draws the focus ring), and no pointer press may have come
 * since the last key — a click into a text field matches `:focus-visible`
 * too, and a click is what puts a tip away.
 */
export function focusWantsTip(focusVisible: boolean, pointerSinceKey: boolean): boolean {
  return focusVisible && !pointerSinceKey;
}
