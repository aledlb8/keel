import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  equalQuestions,
  isPeekKey,
  peekLines,
  peekStatusWords,
  questionOf,
  quickKeyBytes,
  quickKeyFor,
  QUICK_KEYS,
  runsAgentNow,
  sameQuestion,
  type KeyLike,
  type PeekView,
} from "./peek.ts";
import type { Project } from "./types.ts";

function pane(id: string, agentId: string | null, extra: Record<string, unknown> = {}) {
  return {
    id,
    agentId,
    accountId: null,
    resumeAgent: agentId !== null,
    sessionId: null,
    sessionReady: false,
    title: id,
    cwd: null,
    ...extra,
  };
}

function view(overrides: Partial<PeekView> = {}): PeekView {
  const projects = [{
    id: "p", name: "keel", path: "/keel", collapsed: false, activeDeckId: "d",
    decks: [{
      id: "d", name: "One", tree: null, focused: null, zoomed: null,
      panes: {
        ask: pane("ask", "claude"),
        shell: pane("shell", null),
        quit: pane("quit", "codex", { resumeAgent: false }),
        edit: pane("edit", "claude", { editor: { tabs: [], active: null } }),
      },
    }],
  }] as unknown as Project[];
  return {
    projects,
    status: { ask: "waiting", shell: "waiting", quit: "waiting", edit: "waiting" },
    doneAt: { ask: 100 },
    generations: { ask: 2 },
    exited: {},
    ...overrides,
  };
}

describe("peekLines", () => {
  it("drops trailing blank rows and keeps the last rows, blank rows between content included", () => {
    const text = ["one", "", "two", "three", "   ", "", ""].join("\n");
    assert.deepEqual(peekLines(text, 3), ["", "two", "three"]);
  });

  it("keeps the agent's own layout: no re-wrapping, leading spaces kept, trailing ones trimmed", () => {
    assert.deepEqual(peekLines("  ❯ 1. Yes   \r\n    2. No"), ["  ❯ 1. Yes", "    2. No"]);
  });

  it("clips a long row with an ellipsis, by character not by UTF-16 unit", () => {
    assert.deepEqual(peekLines("abcdef", 14, 4), ["abc…"]);
    assert.deepEqual(peekLines("🙂🙂🙂🙂🙂", 14, 3), ["🙂🙂…"]);
    assert.deepEqual(peekLines("abc", 14, 3), ["abc"]);
  });

  it("is empty for nothing to show", () => {
    assert.deepEqual(peekLines(null), []);
    assert.deepEqual(peekLines(""), []);
    assert.deepEqual(peekLines("\n\n  \n"), []);
  });
});

describe("questions", () => {
  it("only an agent that is waiting has a question, pinned to its process", () => {
    assert.deepEqual(questionOf(view(), "ask"), { paneId: "ask", generation: 2, agentId: "claude", since: 100 });
    // Never a plain shell, an agent that quit to its prompt, or an editor.
    assert.equal(questionOf(view(), "shell"), null);
    assert.equal(questionOf(view(), "quit"), null);
    assert.equal(questionOf(view(), "edit"), null);
    assert.equal(questionOf(view({ status: { ask: "working" } }), "ask"), null);
    assert.equal(questionOf(view({ exited: { ask: true } }), "ask"), null);
    assert.equal(questionOf(view(), "missing"), null);
  });

  it("a parked project's pane runs nothing and asks nothing, whatever its status says", () => {
    const awake = view();
    const asleep = view({ projects: awake.projects.map((item) => ({ ...item, parked: { at: 1 } })) });
    assert.equal(runsAgentNow(awake, "ask"), true);
    assert.equal(runsAgentNow(asleep, "ask"), false);
    assert.equal(questionOf(asleep, "ask"), null);
  });

  it("an answer goes only to the question it was written for", () => {
    const asked = questionOf(view(), "ask");
    assert.equal(sameQuestion(asked, view()), true);
    // Answered elsewhere and moved on.
    assert.equal(sameQuestion(asked, view({ status: { ask: "working" } })), false);
    // A new question: its wait started again.
    assert.equal(sameQuestion(asked, view({ doneAt: { ask: 900 } })), false);
    // The shell restarted underneath it.
    assert.equal(sameQuestion(asked, view({ generations: { ask: 3 } })), false);
    // The process went away.
    assert.equal(sameQuestion(asked, view({ exited: { ask: true } })), false);
    assert.equal(sameQuestion(null, view()), false);
  });

  it("another CLI in the same pane is another question", () => {
    const asked = questionOf(view(), "ask");
    const replaced = view();
    const deck = replaced.projects[0]!.decks[0]!;
    deck.panes.ask = { ...deck.panes.ask!, agentId: "codex" };
    assert.equal(sameQuestion(asked, replaced), false);
  });

  it("compares questions by value", () => {
    const a = questionOf(view(), "ask");
    assert.equal(equalQuestions(a, questionOf(view(), "ask")), true);
    assert.equal(equalQuestions(a, null), false);
    assert.equal(equalQuestions(null, null), true);
  });
});

describe("quick keys", () => {
  const key = (init: Partial<KeyLike> & { key: string }): KeyLike => ({
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
    ...init,
  });

  it("sends the same bytes press_key does", () => {
    assert.equal(quickKeyBytes("enter"), "\r");
    assert.equal(quickKeyBytes("escape"), "\x1b");
    assert.equal(quickKeyBytes("up"), "\x1b[A");
    assert.equal(quickKeyBytes("down"), "\x1b[B");
    assert.equal(quickKeyBytes("3"), "3");
    assert.ok(QUICK_KEYS.every((item) => quickKeyBytes(item) !== ""));
  });

  it("with Alt, always a key: digits, Enter and the arrows", () => {
    assert.equal(quickKeyFor(key({ key: "2", code: "Digit2", altKey: true }), false), "2");
    assert.equal(quickKeyFor(key({ key: "Enter", altKey: true }), false), "enter");
    assert.equal(quickKeyFor(key({ key: "ArrowDown", altKey: true }), false), "down");
    // A layout that types something else on the digit row still picks by position.
    assert.equal(quickKeyFor(key({ key: "&", code: "Digit1", altKey: true }), true), "1");
    assert.equal(quickKeyFor(key({ key: "0", code: "Digit0", altKey: true }), true), null);
  });

  it("digits without Alt are typing, so an answer can start with one", () => {
    assert.equal(quickKeyFor(key({ key: "1", code: "Digit1" }), true), null);
    assert.equal(quickKeyFor(key({ key: "a" }), true), null);
  });

  it("Enter and the arrows go to the agent only while the field is empty", () => {
    assert.equal(quickKeyFor(key({ key: "Enter" }), true), "enter");
    assert.equal(quickKeyFor(key({ key: "ArrowUp" }), true), "up");
    assert.equal(quickKeyFor(key({ key: "Enter" }), false), null);
    assert.equal(quickKeyFor(key({ key: "ArrowUp" }), false), null);
  });

  it("Esc closes the peek; only Shift+Esc reaches the agent", () => {
    assert.equal(quickKeyFor(key({ key: "Escape" }), true), null);
    assert.equal(quickKeyFor(key({ key: "Escape", shiftKey: true }), false), "escape");
    assert.equal(quickKeyFor(key({ key: "Escape", altKey: true }), true), null);
  });

  it("leaves Ctrl chords, Shift+Enter and IME composition alone", () => {
    assert.equal(quickKeyFor(key({ key: "Enter", ctrlKey: true }), true), null);
    assert.equal(quickKeyFor(key({ key: "Enter", shiftKey: true }), true), null);
    assert.equal(quickKeyFor(key({ key: "Enter", isComposing: true }), true), null);
  });

  it("Ctrl+Space, and only Ctrl+Space, toggles a peek", () => {
    assert.equal(isPeekKey(key({ key: " ", code: "Space", ctrlKey: true })), true);
    assert.equal(isPeekKey(key({ key: " ", code: "Space" })), false);
    assert.equal(isPeekKey(key({ key: " ", code: "Space", ctrlKey: true, shiftKey: true })), false);
    assert.equal(isPeekKey(key({ key: "Tab" })), false);
  });
});

it("says what a pane is doing in words", () => {
  assert.equal(peekStatusWords("waiting", true, false), "Needs input");
  assert.equal(peekStatusWords("failed", true, false), "Stopped on an error");
  assert.equal(peekStatusWords("waiting", true, true), "Exited");
  assert.equal(peekStatusWords("idle", false, false), "Shell");
});
