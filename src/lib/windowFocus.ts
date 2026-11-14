/**
 * Window focus, published on the document as `data-window-inactive`.
 *
 * The window is transparent, so a Keel left in the background fades and lets
 * the desktop through. The fade hangs off this one attribute in CSS rather
 * than React state: nothing re-renders, no terminal is touched, it is just a
 * composited opacity on the shell.
 *
 * The fade waits `AWAY_DELAY_MS` after focus leaves, so a quick glance at
 * another window does not flicker the shell — only actually being away does.
 * Coming back clears it at once. The same attribute pauses every looping
 * animation, so a window nobody is looking at stops redrawing for them.
 *
 * `document.hasFocus()` is deliberately the source of truth. It is the same
 * reading the chime and the OS toasts use to decide whether you are watching,
 * so the whole app agrees on what "in the background" means.
 */

/** How long the window must stay unfocused before it fades, by default. */
export const AWAY_DELAY_MS = 30_000;

let awayDelay = AWAY_DELAY_MS;

/**
 * The delay from the preferences. It counts from the next time focus leaves;
 * a fade already pending keeps the delay it started with. How far the window
 * fades, and whether it does, is the `--keel-idle-opacity` the preferences
 * set — the attribute below still pauses the looping animations either way.
 */
export function setAwayDelay(ms: number): void {
  awayDelay = ms;
}

/** Returns the listener's teardown. The fade itself lives in `index.css`. */
export function startWindowFocusTracking(): () => void {
  const root = document.documentElement;
  let pending: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => {
    clearTimeout(pending);
    pending = undefined;
  };
  const sync = () => {
    if (document.hasFocus()) {
      cancel();
      delete root.dataset.windowInactive;
    } else if (pending === undefined && !root.dataset.windowInactive) {
      pending = setTimeout(() => {
        pending = undefined;
        if (!document.hasFocus()) root.dataset.windowInactive = "true";
      }, awayDelay);
    }
  };

  sync();
  window.addEventListener("focus", sync);
  window.addEventListener("blur", sync);

  return () => {
    window.removeEventListener("focus", sync);
    window.removeEventListener("blur", sync);
    cancel();
    delete root.dataset.windowInactive;
  };
}

/**
 * Call `tick` every `every` ms for labels that read the clock ("working 4m"),
 * and stop with everything else that loops once this window has faded into
 * the background. Coming back ticks at once, so nothing reads stale.
 *
 * A `glance` window — the agent board — exists to be read while another
 * window has the keyboard, so it keeps ticking while unfocused and stops only
 * while it is hidden (minimized). Returns the teardown.
 */
export function startForegroundClock(
  tick: () => void,
  every: number,
  glance = false,
): () => void {
  const root = document.documentElement;
  let timer: ReturnType<typeof setInterval> | undefined;

  const away = () =>
    glance ? document.visibilityState === "hidden" : root.dataset.windowInactive !== undefined;
  const run = () => {
    if (!away()) return tick();
    clearInterval(timer);
    timer = undefined;
  };
  const resume = () => {
    // On focus the fade's own listener may not have cleared yet; focus is the truth.
    const back = glance ? document.visibilityState !== "hidden" : document.hasFocus();
    if (timer !== undefined || !back) return;
    tick();
    timer = setInterval(run, every);
  };

  timer = setInterval(run, every);
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", resume);

  return () => {
    clearInterval(timer);
    timer = undefined;
    window.removeEventListener("focus", resume);
    document.removeEventListener("visibilitychange", resume);
  };
}
