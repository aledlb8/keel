/**
 * The focused pane's menu, from the keyboard.
 *
 * A pane's menu (pop out, hand off, profile, restart…) is a Radix context
 * menu on the pane, which opens on a `contextmenu` event. The context-menu key
 * and its rebindable chord (Shift+F10 unless changed) send one to the pane,
 * anchored just inside the top-left of its body so the menu opens over the
 * pane it is about.
 *
 * The key also makes the browser send a `contextmenu` of its own a moment
 * later, at wherever it thinks the caret is. That one is swallowed, or it
 * would move the menu that just opened.
 */

import { bindingFor, matchesBinding, type Chord } from "@/lib/keymap";

let swallowUntil = 0;

/** True when this keydown asks for the focused pane's menu. */
export function isPaneMenuKey(event: Chord): boolean {
  if (event.code === "ContextMenu") {
    return !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
  }
  return matchesBinding(event, bindingFor("paneMenu"));
}

/** The keydown came from a terminal (or from nowhere in particular), not a field or a row. */
export function fromTerminal(target: EventTarget | null): boolean {
  if (!target || target === document.body) return true;
  return target instanceof Element && target.classList.contains("xterm-helper-textarea");
}

/** The pane holding the element that has the keyboard, if any. */
export function paneOfTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>("[data-pane]")?.dataset.pane ?? null;
}

/** Open `paneId`'s menu. False when that pane is not drawn in this window. */
export function openPaneMenu(paneId: string): boolean {
  const pane = document.querySelector<HTMLElement>(`[data-pane="${CSS.escape(paneId)}"]`);
  if (!pane) return false;
  const body = pane.querySelector<HTMLElement>("[data-terminal-pane]") ?? pane;
  const box = body.getBoundingClientRect();
  swallowUntil = performance.now() + 500;
  pane.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: box.left + 16,
      clientY: box.top + 12,
    }),
  );
  return true;
}

/**
 * Listen on `window` in the capture phase: drops the browser's own
 * `contextmenu` that follows the key, once. Returns the teardown.
 */
export function startPaneMenuKey(): () => void {
  const swallow = (event: MouseEvent) => {
    if (!event.isTrusted || performance.now() > swallowUntil) return;
    swallowUntil = 0;
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener("contextmenu", swallow, true);
  return () => window.removeEventListener("contextmenu", swallow, true);
}
