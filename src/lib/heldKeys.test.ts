import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHeldKeys, HOLD_GAP_MS } from "./heldKeys.ts";

function clock() {
  let at = 1_000;
  return { now: () => at, pass: (ms: number) => (at += ms) };
}

const fresh = (code: string) => ({ code, repeat: false });
const repeat = (code: string) => ({ code, repeat: true });

/** A new press the window handled, claiming it or not. */
function pressed(held: ReturnType<typeof createHeldKeys>, code: string, claimed: boolean) {
  assert.equal(held.classify(fresh(code)), "fresh");
  held.settled({ ...fresh(code), defaultPrevented: claimed });
}

describe("held keys", () => {
  it("holds the repeats of a key a shortcut claimed", () => {
    // Ctrl+W closed a pane; W is still down, and repeats into the next one.
    const time = clock();
    const held = createHeldKeys(time.now);
    pressed(held, "KeyW", true);
    for (let n = 0; n < 5; n += 1) {
      time.pass(33);
      assert.equal(held.classify(repeat("KeyW")), "held");
    }
  });

  it("lets a key the window left alone repeat into the terminal", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    pressed(held, "Backspace", false);
    time.pass(500);
    assert.equal(held.classify(repeat("Backspace")), "repeat");
  });

  it("knows a repeat of a press this window never saw", () => {
    // F8 brought this window forward while held: the press was the other
    // window's, the repeats are this one's.
    const held = createHeldKeys(clock().now);
    assert.equal(held.classify(repeat("F8")), "unseen");
    held.settled({ ...repeat("F8"), defaultPrevented: true });
    assert.equal(held.classify(repeat("F8")), "unseen");
  });

  it("treats the held key as the same press even unflagged, until it is let go", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    pressed(held, "ArrowRight", true);
    // Focus moved to another pane under the held key.
    time.pass(400);
    assert.equal(held.classify(fresh("ArrowRight")), "held");
    held.released({ code: "ArrowRight" });
    assert.equal(held.classify(fresh("ArrowRight")), "fresh");
  });

  it("takes a press long after the last one as a new press", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    pressed(held, "Tab", true);
    time.pass(HOLD_GAP_MS + 1);
    assert.equal(held.classify(fresh("Tab")), "fresh");
    held.settled({ ...fresh("Tab"), defaultPrevented: false });
    assert.equal(held.classify(repeat("Tab")), "repeat");
  });

  it("forgets everything when the window loses the keyboard", () => {
    const held = createHeldKeys(clock().now);
    pressed(held, "KeyW", true);
    held.reset();
    assert.equal(held.classify(repeat("KeyW")), "unseen");
  });

  it("only holds the key that was claimed", () => {
    const held = createHeldKeys(clock().now);
    pressed(held, "ControlLeft", false);
    pressed(held, "KeyW", true);
    assert.equal(held.classify(repeat("ControlLeft")), "repeat");
    held.released({ code: "ControlLeft" });
    assert.equal(held.classify(repeat("KeyW")), "held");
    // A fresh press of the same key that the window leaves alone lets go of it.
    held.released({ code: "KeyW" });
    pressed(held, "KeyW", false);
    assert.equal(held.classify(repeat("KeyW")), "repeat");
  });
});
