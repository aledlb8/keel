import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  composeMessage,
  diffText,
  fenced,
  fitLines,
  includeTextByDefault,
  languageOf,
  refLabel,
  refPath,
  selectedLines,
  type AgentRef,
  type RefBase,
} from "./agentMessage.ts";
import type { DiffLine } from "./workspace.ts";

const AT_ROOT: RefBase = { root: "C:\\code\\keel", cwdRel: "", windows: true };

function line(kind: DiffLine["kind"], text: string, oldNo: number | null, newNo: number | null): DiffLine {
  return { kind, text, oldNo, newNo };
}

const HUNK: DiffLine[] = [
  line("ctx", "function close() {", 118, 120),
  line("del", "  return null;", 119, null),
  line("add", "  if (!tree) return null;", null, 121),
  line("add", "  return replace(tree);", null, 122),
  line("ctx", "}", 120, 123),
];

describe("refPath", () => {
  it("writes project paths from the agent's folder, with forward slashes", () => {
    assert.equal(refPath("src/lib/tree.ts", AT_ROOT), "src/lib/tree.ts");
    assert.equal(refPath("src\\lib\\tree.ts", AT_ROOT), "src/lib/tree.ts");
    assert.equal(refPath("src/lib", AT_ROOT, true), "src/lib/");
  });

  it("climbs out of a subfolder the agent was started in", () => {
    const inApp = { ...AT_ROOT, cwdRel: "packages/app" };
    assert.equal(refPath("packages/app/src/main.ts", inApp), "src/main.ts");
    assert.equal(refPath("src/lib/tree.ts", inApp), "../../src/lib/tree.ts");
    assert.equal(refPath("packages/app", inApp, true), "./");
  });

  it("ignores case in folder names on Windows only", () => {
    assert.equal(refPath("Packages/App/x.ts", { ...AT_ROOT, cwdRel: "packages/app" }), "x.ts");
    assert.equal(
      refPath("Packages/App/x.ts", { root: "/code/keel", cwdRel: "packages/app", windows: false }),
      "../../Packages/App/x.ts",
    );
  });

  it("falls back to an absolute path when the agent is outside the project", () => {
    assert.equal(
      refPath("src/a.ts", { ...AT_ROOT, cwdRel: null }),
      "C:/code/keel/src/a.ts",
    );
  });
});

describe("selectedLines", () => {
  it("covers the lines a selection touches", () => {
    assert.deepEqual(selectedLines({ line: 4 }, { line: 4, column: 7 }), { from: 4, to: 4 });
    assert.deepEqual(selectedLines({ line: 4 }, { line: 9, column: 2 }), { from: 4, to: 9 });
  });

  it("leaves out the line a whole-line selection ends at the start of", () => {
    assert.deepEqual(selectedLines({ line: 4 }, { line: 9, column: 0 }), { from: 4, to: 8 });
    assert.deepEqual(selectedLines({ line: 4 }, { line: 4, column: 0 }), { from: 4, to: 4 });
  });
});

describe("refLabel", () => {
  it("names a file, a folder, a line and a run of lines", () => {
    assert.equal(refLabel({ kind: "path", rel: "src/a.ts" }, AT_ROOT), "src/a.ts");
    assert.equal(refLabel({ kind: "path", rel: "src", folder: true }, AT_ROOT), "src/");
    assert.equal(refLabel({ kind: "lines", rel: "src/a.ts", from: 7, to: 7 }, AT_ROOT), "src/a.ts:7");
    assert.equal(
      refLabel({ kind: "lines", rel: "src/lib/tree.ts", from: 120, to: 134 }, AT_ROOT),
      "src/lib/tree.ts:120-134",
    );
  });

  it("places a change by the lines it has now, and says where it is from", () => {
    const working: AgentRef = { kind: "change", rel: "src/t.ts", source: { kind: "working" }, hunks: [{ lines: HUNK }] };
    assert.equal(refLabel(working, AT_ROOT), "src/t.ts:120-123 (uncommitted change)");
    assert.equal(
      refLabel({ ...working, source: { kind: "commit", rev: "0123456789abcdef" } }, AT_ROOT),
      "src/t.ts:120-123 (change from commit 0123456)",
    );
    assert.equal(
      refLabel({ ...working, source: { kind: "staged" }, whole: true }, AT_ROOT),
      "src/t.ts (staged changes)",
    );
  });

  it("names a turn's change by whose turn and when, never by checkpoint", () => {
    const change: AgentRef = {
      kind: "change",
      rel: "src/t.ts",
      source: { kind: "turn", agent: "Claude", from: "14:02", to: "14:09", untilNow: false },
      hunks: [{ lines: HUNK }],
    };
    assert.equal(refLabel(change, AT_ROOT), "src/t.ts:120-123 (change Claude made in one turn, 14:02 to 14:09)");
    assert.equal(
      refLabel({ ...change, whole: true }, AT_ROOT),
      "src/t.ts (changes Claude made in one turn, 14:02 to 14:09)",
    );
    // Running, or its end never recorded: the diff runs to now, and says so.
    assert.equal(
      refLabel({ ...change, source: { kind: "turn", agent: "Codex", from: "9:15", to: null, untilNow: true } }, AT_ROOT),
      "src/t.ts:120-123 (change since Codex's turn began at 9:15)",
    );
    // A turn from before a restart is no longer known by name.
    assert.equal(
      refLabel({ ...change, source: { kind: "turn", agent: null, from: null, to: null, untilNow: false } }, AT_ROOT),
      "src/t.ts:120-123 (change an agent made in one turn)",
    );
    assert.equal(
      refLabel({ ...change, source: { kind: "turn", agent: null, from: null, to: null, untilNow: true } }, AT_ROOT),
      "src/t.ts:120-123 (change since an agent's turn began)",
    );
  });

  it("says where removed lines were when nothing of them is left", () => {
    const removed: AgentRef = {
      kind: "change",
      rel: "src/t.ts",
      source: { kind: "working" },
      hunks: [{ lines: [line("del", "a", 40, null), line("del", "b", 41, null)] }],
    };
    assert.equal(refLabel(removed, AT_ROOT), "src/t.ts (uncommitted change: removed what was lines 40-41)");
  });
});

describe("diffText", () => {
  it("prints a hunk the way git does", () => {
    assert.equal(
      diffText([{ header: "@@ -118,3 +120,4 @@ close", lines: HUNK }]),
      [
        "@@ -118,3 +120,4 @@ close",
        " function close() {",
        "-  return null;",
        "+  if (!tree) return null;",
        "+  return replace(tree);",
        " }",
      ].join("\n"),
    );
  });
});

describe("fenced", () => {
  it("opens with a fence longer than any backtick run inside", () => {
    assert.equal(fenced("a", "ts"), "```ts\na\n```");
    assert.equal(fenced("x ```js y", "md"), "````md\nx ```js y\n````");
  });
});

describe("languageOf", () => {
  it("uses the extension, and nothing for names without one", () => {
    assert.equal(languageOf("src/App.TSX"), "tsx");
    assert.equal(languageOf("Makefile"), "");
    assert.equal(languageOf(".gitignore"), "");
  });
});

describe("fitLines", () => {
  it("keeps whole lines and counts the rest", () => {
    assert.deepEqual(fitLines("aaa\nbbb\nccc", 100), { text: "aaa\nbbb\nccc", left: 0 });
    assert.deepEqual(fitLines("aaa\nbbb\nccc", 7), { text: "aaa\nbbb", left: 1 });
    assert.deepEqual(fitLines("aaaaaaaa\nb", 4), { text: "", left: 2 });
  });
});

describe("includeTextByDefault", () => {
  it("is on for a change and off for plain references", () => {
    assert.equal(includeTextByDefault([{ kind: "path", rel: "a" }]), false);
    assert.equal(includeTextByDefault([{ kind: "lines", rel: "a", from: 1, to: 2, text: "x" }]), false);
    assert.equal(
      includeTextByDefault([{ kind: "change", rel: "a", source: { kind: "working" }, hunks: [{ lines: HUNK }] }]),
      true,
    );
  });
});

describe("composeMessage", () => {
  it("puts the note first and the references after it, one per line", () => {
    const { text, cut } = composeMessage({
      note: "  Why does this throw on an empty deck?\n",
      refs: [
        { kind: "lines", rel: "src/lib/tree.ts", from: 120, to: 134, text: "ignored" },
        { kind: "path", rel: "src/lib/tree.test.ts" },
      ],
      includeText: false,
      base: AT_ROOT,
    });
    assert.equal(cut, false);
    assert.equal(
      text,
      "Why does this throw on an empty deck?\n\nsrc/lib/tree.ts:120-134\nsrc/lib/tree.test.ts",
    );
  });

  it("is only the reference when there is no note", () => {
    assert.equal(
      composeMessage({ note: " ", refs: [{ kind: "path", rel: "a.ts" }], includeText: true, base: AT_ROOT }).text,
      "a.ts",
    );
  });

  it("follows a reference with its text in a fence when asked", () => {
    const { text } = composeMessage({
      note: "Tidy this",
      refs: [{ kind: "lines", rel: "a.ts", from: 3, to: 4, text: "let x = 1;\r\nlet y = 2;" }],
      includeText: true,
      base: AT_ROOT,
    });
    assert.equal(text, "Tidy this\n\na.ts:3-4\n```ts\nlet x = 1;\nlet y = 2;\n```");
  });

  it("sends a change as a diff with its markers", () => {
    const { text } = composeMessage({
      note: "Is this right?",
      refs: [{ kind: "change", rel: "src/t.ts", source: { kind: "working" }, hunks: [{ lines: HUNK.slice(1, 3) }] }],
      includeText: true,
      base: AT_ROOT,
    });
    assert.equal(
      text,
      "Is this right?\n\nsrc/t.ts:121 (uncommitted change)\n```diff\n-  return null;\n+  if (!tree) return null;\n```",
    );
  });

  it("cuts text over the limit at a line and says how much is missing", () => {
    const body = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n");
    const { text, cut } = composeMessage({
      note: "",
      refs: [
        { kind: "lines", rel: "a.ts", from: 1, to: 10, text: body },
        { kind: "lines", rel: "b.ts", from: 1, to: 10, text: body },
      ],
      includeText: true,
      base: AT_ROOT,
      limit: 20,
    });
    assert.equal(cut, true);
    assert.equal(
      text,
      [
        "a.ts:1-10",
        "```ts",
        "line 0\nline 1\nline 2",
        "```",
        "(Cut short here: 7 more lines not included.)",
        "",
        "b.ts:1-10",
        "(Its text was left out to keep this message short: 10 lines.)",
      ].join("\n"),
    );
  });
});
