import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  terminalKeyAction,
  type TerminalKey,
  type TerminalKeyContext,
} from "./terminalKeys.ts";

function press(key: string, code: string, mods: Partial<TerminalKey> = {}): TerminalKey {
  return { key, code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods };
}

const shell: TerminalKeyContext = { selection: false };
const selected: TerminalKeyContext = { selection: true };

describe("terminalKeyAction: copy", () => {
  it("copies on Ctrl+C with a selection and interrupts without one", () => {
    assert.equal(terminalKeyAction(press("c", "KeyC", { ctrlKey: true }), selected), "copy");
    assert.equal(terminalKeyAction(press("c", "KeyC", { ctrlKey: true }), shell), null);
  });

  it("always copies on Ctrl+Shift+C and Ctrl+Insert", () => {
    for (const context of [shell, selected]) {
      assert.equal(
        terminalKeyAction(press("C", "KeyC", { ctrlKey: true, shiftKey: true }), context),
        "copy",
      );
      assert.equal(terminalKeyAction(press("Insert", "Insert", { ctrlKey: true }), context), "copy");
    }
  });

  it("reads the letter the layout puts on the key", () => {
    // Dvorak: the key labelled C sits where QWERTY has I.
    assert.equal(terminalKeyAction(press("c", "KeyI", { ctrlKey: true }), selected), "copy");
    assert.equal(terminalKeyAction(press("i", "KeyC", { ctrlKey: true }), selected), null);
    // Russian: no Latin letter on the key, so the physical one decides.
    assert.equal(terminalKeyAction(press("с", "KeyC", { ctrlKey: true }), selected), "copy");
  });
});

describe("terminalKeyAction: paste", () => {
  it("pastes the same way from Ctrl+V, Ctrl+Shift+V and Shift+Insert", () => {
    assert.equal(terminalKeyAction(press("v", "KeyV", { ctrlKey: true }), shell), "paste");
    assert.equal(
      terminalKeyAction(press("V", "KeyV", { ctrlKey: true, shiftKey: true }), shell),
      "paste",
    );
    assert.equal(terminalKeyAction(press("Insert", "Insert", { shiftKey: true }), shell), "paste");
    assert.equal(terminalKeyAction(press("м", "KeyV", { ctrlKey: true }), shell), "paste");
  });

  it("leaves AltGr and Cmd chords alone", () => {
    // Ctrl+Alt is AltGr on Spanish and other layouts: it types a character.
    assert.equal(
      terminalKeyAction(press("v", "KeyV", { ctrlKey: true, altKey: true }), selected),
      null,
    );
    assert.equal(terminalKeyAction(press("c", "KeyC", { metaKey: true }), selected), null);
  });

  it("leaves every other key to xterm", () => {
    for (const event of [
      press("a", "KeyA"),
      press("r", "KeyR", { ctrlKey: true }),
      press("Insert", "Insert"),
      press("Enter", "Enter", { shiftKey: true }),
    ]) {
      assert.equal(terminalKeyAction(event, selected), null);
    }
  });
});
