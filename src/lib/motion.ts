/**
 * The system's "reduce motion" setting, for the movement CSS cannot reach:
 * animations started from script, a terminal's blinking cursor, a smooth
 * scroll asked for in code. Everything CSS animates is stilled in `index.css`.
 */

const QUERY = "(prefers-reduced-motion: reduce)";

function media(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  return window.matchMedia(QUERY);
}

/** Whether the system asks for as little movement as possible. */
export function prefersReducedMotion(): boolean {
  return media()?.matches ?? false;
}

/**
 * Calls `listener` with the new answer whenever the setting changes, so
 * something set up once — a terminal — can follow it. Returns the unsubscribe.
 */
export function onReducedMotionChange(listener: (reduce: boolean) => void): () => void {
  const query = media();
  if (!query) return () => {};
  const handle = (event: MediaQueryListEvent) => listener(event.matches);
  query.addEventListener("change", handle);
  return () => query.removeEventListener("change", handle);
}

/** How a scroll asked for in code should travel: gliding, unless motion is reduced. */
export function scrollMotion(): ScrollBehavior {
  return prefersReducedMotion() ? "auto" : "smooth";
}
