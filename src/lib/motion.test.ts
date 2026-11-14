import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { onReducedMotionChange, prefersReducedMotion, scrollMotion } from "./motion.ts";

type Listener = (event: { matches: boolean }) => void;

/** A stand-in for `window.matchMedia` whose answer the test controls. */
function fakeMedia(initial: boolean) {
  const listeners = new Set<Listener>();
  const query = {
    matches: initial,
    addEventListener: (_: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
  };
  const asked: string[] = [];
  Object.assign(globalThis, {
    window: {
      matchMedia: (text: string) => {
        asked.push(text);
        return query;
      },
    },
  });
  return {
    asked,
    listeners,
    change(next: boolean) {
      query.matches = next;
      for (const listener of listeners) listener({ matches: next });
    },
  };
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("prefersReducedMotion", () => {
  it("asks the system's reduce-motion query", () => {
    const media = fakeMedia(true);
    assert.equal(prefersReducedMotion(), true);
    assert.deepEqual(media.asked, ["(prefers-reduced-motion: reduce)"]);
  });

  it("is false when nothing is asked for", () => {
    fakeMedia(false);
    assert.equal(prefersReducedMotion(), false);
  });

  it("is false where there is no window to ask", () => {
    assert.equal(prefersReducedMotion(), false);
  });
});

describe("scrollMotion", () => {
  it("glides normally and jumps when motion is reduced", () => {
    const media = fakeMedia(false);
    assert.equal(scrollMotion(), "smooth");
    media.change(true);
    assert.equal(scrollMotion(), "auto");
  });
});

describe("onReducedMotionChange", () => {
  it("reports each change until unsubscribed", () => {
    const media = fakeMedia(false);
    const seen: boolean[] = [];
    const stop = onReducedMotionChange((reduce) => seen.push(reduce));
    media.change(true);
    media.change(false);
    stop();
    media.change(true);
    assert.deepEqual(seen, [true, false]);
    assert.equal(media.listeners.size, 0);
  });

  it("does nothing where there is no window", () => {
    const stop = onReducedMotionChange(() => assert.fail("never called"));
    stop();
  });
});
