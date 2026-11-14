import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AGENT_NEWLINE,
  runsAgent,
  terminalKeyAction,
  type TerminalKey,
  type TerminalKeyContext,
} from "./terminalKeys.ts";

function press(key: string, code: string, mods: Partial<TerminalKey> = {}): TerminalKey {
  return { key, code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods };
}

const shell: TerminalKeyContext = { selection: false, agent: false };
const selected: TerminalKeyContext = { selection: true, agent: false };
const agent: TerminalKeyContext = { selection: false, agent: true };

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
});

describe("terminalKeyAction: Shift+Enter", () => {
  it("is a new line in an agent", () => {
    assert.equal(terminalKeyAction(press("Enter", "Enter", { shiftKey: true }), agent), "newline");
    assert.equal(
      terminalKeyAction(press("Enter", "NumpadEnter", { shiftKey: true }), agent),
      "newline",
    );
    assert.equal(AGENT_NEWLINE, "\n");
  });

  it("stays what it was in a plain shell, and Enter stays a submit", () => {
    assert.equal(terminalKeyAction(press("Enter", "Enter", { shiftKey: true }), shell), null);
    assert.equal(terminalKeyAction(press("Enter", "Enter"), agent), null);
    assert.equal(
      terminalKeyAction(press("Enter", "Enter", { shiftKey: true, ctrlKey: true }), agent),
      null,
    );
  });

  it("leaves every other key to xterm", () => {
    for (const event of [
      press("a", "KeyA"),
      press("r", "KeyR", { ctrlKey: true }),
      press("Insert", "Insert"),
      press("Tab", "Tab", { shiftKey: true }),
    ]) {
      assert.equal(terminalKeyAction(event, { selection: true, agent: true }), null);
    }
  });
});

describe("runsAgent", () => {
  it("is true only while the pane's agent is running", () => {
    assert.equal(runsAgent({ agentId: "claude", resumeAgent: true }, false), true);
    assert.equal(runsAgent({ agentId: "claude", resumeAgent: false }, false), false);
    assert.equal(runsAgent({ agentId: "claude", resumeAgent: true }, true), false);
    assert.equal(runsAgent({ agentId: null, resumeAgent: false }, false), false);
    assert.equal(runsAgent({ agentId: "claude", resumeAgent: true, editor: {} }, false), false);
    assert.equal(runsAgent(undefined, false), false);
  });
});
