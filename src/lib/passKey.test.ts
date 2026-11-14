import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

import type { Chord } from "./keymap.ts";
import {
  armPassKey,
  decidePassKey,
  disarmPassKey,
  PASS_KEY_MS,
  passKeyPane,
  subscribePassKey,
  takePassKey,
  wasPassedOn,
} from "./passKey.ts";

function chord(code: string, mods: Partial<Omit<Chord, "code">> = {}): Chord {
  return { code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods };
}

/** A keydown from inside pane `paneId`'s terminal, or from nowhere in particular. */
function keydown(code: string, paneId: string | null, mods: Partial<Omit<Chord, "code">> = {}) {
  const target = paneId
    ? {
        classList: { contains: (name: string) => name === "xterm-helper-textarea" },
        closest: (selector: string) =>
          selector === "[data-terminal-pane]" ? { dataset: { terminalPane: paneId } } : null,
      }
    : null;
  return { ...chord(code, mods), target } as unknown as KeyboardEvent;
}

afterEach(() => disarmPassKey());

describe("decidePassKey", () => {
  it("does nothing while nothing is armed", () => {
    assert.deepEqual(decidePassKey(null, chord("KeyO", { ctrlKey: true }), "a"), {
      disarm: false,
      outcome: null,
    });
  });

  it("lets the next chord in the armed pane's terminal through", () => {
    assert.deepEqual(decidePassKey("a", chord("KeyO", { ctrlKey: true }), "a"), {
      disarm: true,
      outcome: "pass",
    });
  });

  it("waits out a modifier pressed on its own", () => {
    for (const code of ["ControlLeft", "ShiftRight", "AltLeft"]) {
      assert.deepEqual(decidePassKey("a", chord(code, { ctrlKey: true }), "a"), {
        disarm: false,
        outcome: null,
      });
    }
  });

  it("is not spent by the arming chord repeating", () => {
    const held = { ...chord("KeyQ", { ctrlKey: true, shiftKey: true }), repeat: true };
    assert.deepEqual(decidePassKey("a", held, "a"), { disarm: false, outcome: null });
  });

  it("spends Esc on cancelling, and lets Ctrl+Esc and friends through", () => {
    assert.deepEqual(decidePassKey("a", chord("Escape"), "a"), {
      disarm: true,
      outcome: "cancel",
    });
    assert.equal(decidePassKey("a", chord("Escape", { shiftKey: true }), "a").outcome, "pass");
  });

  it("disarms without passing a key pressed anywhere else", () => {
    assert.deepEqual(decidePassKey("a", chord("KeyO", { ctrlKey: true }), "b"), {
      disarm: true,
      outcome: null,
    });
    assert.deepEqual(decidePassKey("a", chord("KeyO", { ctrlKey: true }), null), {
      disarm: true,
      outcome: null,
    });
  });
});

describe("the window's pass-through", () => {
  it("passes one key, then is spent", () => {
    armPassKey("a");
    const first = keydown("KeyT", "a", { ctrlKey: true });
    assert.equal(takePassKey(first), "pass");
    assert.equal(wasPassedOn(first), true);
    assert.equal(passKeyPane(), null);
    const second = keydown("KeyT", "a", { ctrlKey: true });
    assert.equal(takePassKey(second), null);
    assert.equal(wasPassedOn(second), false);
  });

  it("stays armed through the modifier that starts the chord", () => {
    armPassKey("a");
    assert.equal(takePassKey(keydown("ControlLeft", "a", { ctrlKey: true })), null);
    assert.equal(passKeyPane(), "a");
    assert.equal(takePassKey(keydown("KeyO", "a", { ctrlKey: true })), "pass");
  });

  it("tells whoever is listening when it arms and disarms", () => {
    const seen: (string | null)[] = [];
    const stop = subscribePassKey(() => seen.push(passKeyPane()));
    armPassKey("a");
    takePassKey(keydown("Escape", "a"));
    stop();
    armPassKey("b");
    assert.deepEqual(seen, ["a", null]);
  });

  it("gives up on its own after a few seconds", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      armPassKey("a");
      mock.timers.tick(PASS_KEY_MS - 1);
      assert.equal(passKeyPane(), "a");
      mock.timers.tick(1);
      assert.equal(passKeyPane(), null);
    } finally {
      mock.timers.reset();
    }
  });
});
