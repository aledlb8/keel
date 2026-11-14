import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHeldKeys, HOLD_GAP_MS } from "./heldKeys.ts";

function clock() {
  let at = 1_000;
  return { now: () => at, pass: (ms: number) => (at += ms) };
}

const press = (code: string, claimed: boolean) => ({ code, repeat: false, defaultPrevented: claimed });
const repeat = (code: string) => ({ code, repeat: true });

describe("held keys", () => {
  it("swallows the repeats of a key a shortcut claimed", () => {
    // Ctrl+W closed a pane; W is still down, and repeats into the next one.
    const time = clock();
    const held = createHeldKeys(time.now);
    assert.equal(held.continues(press("KeyW", false)), false);
    held.settled(press("KeyW", true));
    for (let n = 0; n < 5; n += 1) {
      time.pass(33);
      assert.equal(held.continues(repeat("KeyW")), true);
    }
  });

  it("lets a key the window left alone repeat into the terminal", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    held.settled(press("Backspace", false));
    time.pass(500);
    assert.equal(held.continues(repeat("Backspace")), false);
  });

  it("treats the held key as the same press even unflagged, until it is let go", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    held.settled(press("ArrowRight", true));
    // Focus moved to another pane under the held key.
    time.pass(400);
    assert.equal(held.continues({ code: "ArrowRight", repeat: false }), true);
    held.released({ code: "ArrowRight" });
    assert.equal(held.continues({ code: "ArrowRight", repeat: false }), false);
  });

  it("takes a press long after the last one as a new press", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    held.settled(press("Tab", true));
    time.pass(HOLD_GAP_MS + 1);
    assert.equal(held.continues({ code: "Tab", repeat: false }), false);
    // And the old press is forgotten.
    assert.equal(held.continues(repeat("Tab")), false);
  });

  it("forgets everything when the window loses the keyboard", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    held.settled(press("KeyW", true));
    held.reset();
    assert.equal(held.continues(repeat("KeyW")), false);
  });

  it("only holds the key that was claimed", () => {
    const time = clock();
    const held = createHeldKeys(time.now);
    held.settled(press("KeyW", true));
    assert.equal(held.continues(repeat("KeyA")), false);
    held.released({ code: "ControlLeft" });
    assert.equal(held.continues(repeat("KeyW")), true);
    // A fresh press of the same key the window leaves alone lets go of it.
    held.settled(press("KeyW", false));
    assert.equal(held.continues(repeat("KeyW")), false);
  });
});
