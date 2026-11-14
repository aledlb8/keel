import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CONTEXT_HIGH,
  contextFill,
  nowLine,
  PATH_CHARS,
  SAID_CHARS,
  tokenCount,
  trailLine,
  truncateLeft,
  withTrail,
  type PaneTrail,
} from "./trail.ts";

function trail(patch: Partial<PaneTrail> = {}): PaneTrail {
  return { sessionId: "s1", now: null, said: null, context: null, files: [], ...patch };
}

describe("nowLine", () => {
  it("names the call in flight and what it is on", () => {
    assert.equal(nowLine({ act: "edit", target: "src/state/store.ts", count: 1 }), "Editing src/state/store.ts");
    assert.equal(nowLine({ act: "run", target: "pnpm check", count: 1 }), "Running pnpm check");
    assert.equal(nowLine({ act: "search", target: "useKeel", count: 1 }), "Searching for useKeel");
    assert.equal(nowLine(null), "Thinking");
  });

  it("counts calls running at once, singular and plural", () => {
    assert.equal(nowLine({ act: "read", target: null, count: 3 }), "Reading 3 files");
    assert.equal(nowLine({ act: "run", target: null, count: 2 }), "Running 2 commands");
    assert.equal(nowLine({ act: "search", target: null, count: 2 }), "Running 2 searches");
    assert.equal(nowLine({ act: "wait", target: null, count: 1 }), "Waiting on a background task");
    assert.equal(nowLine({ act: "read", target: null, count: 1 }), "Reading a file");
  });

  it("keeps the end of a long path and the start of a long command", () => {
    const line = nowLine({
      act: "edit",
      target: "src-tauri/src/some/deeply/nested/folder/handoff_read.rs",
      count: 1,
    });
    assert.equal(line, "Editing …/deeply/nested/folder/handoff_read.rs");
    const run = nowLine({ act: "run", target: `cargo test ${"x".repeat(80)}`, count: 1 });
    assert.ok(run.startsWith("Running cargo test x"));
    assert.ok(run.endsWith("…"));
  });

  it("reads an act it does not know as a tool", () => {
    assert.equal(
      nowLine({ act: "teleport" as never, target: "mars", count: 1 }),
      "Using mars",
    );
  });
});

describe("truncateLeft", () => {
  it("leaves a short path alone", () => {
    assert.equal(truncateLeft("src/lib/trail.ts"), "src/lib/trail.ts");
  });

  it("cuts at a folder, within the limit", () => {
    const cut = truncateLeft("a/".repeat(30) + "file.ts");
    assert.ok(cut.length <= PATH_CHARS);
    assert.ok(cut.startsWith("…/"));
    assert.ok(cut.endsWith("/file.ts"));
  });

  it("keeps the end of a name longer than the limit", () => {
    const name = `${"n".repeat(60)}.ts`;
    const cut = truncateLeft(name, 10);
    assert.equal(cut, `…${"n".repeat(6)}.ts`);
  });
});

describe("trailLine", () => {
  const busy = trail({ now: { act: "edit", target: "a.ts", count: 1 }, said: "On it." });

  it("says what a working agent is doing", () => {
    assert.equal(trailLine("working", busy), "Editing a.ts");
    assert.equal(trailLine("working", trail()), "Thinking");
  });

  it("says what a waiting, finished or failed agent last said", () => {
    const asked = trail({ said: "Which of these two approaches do you want?" });
    assert.equal(trailLine("waiting", asked), "Which of these two approaches do you want?");
    assert.equal(trailLine("done", asked), "Which of these two approaches do you want?");
    assert.equal(trailLine("failed", asked), "Which of these two approaches do you want?");
    assert.equal(trailLine("done", trail()), null);
  });

  it("falls back to the call a waiting agent is on", () => {
    assert.equal(
      trailLine("waiting", trail({ now: { act: "run", target: "rm -rf dist", count: 1 } })),
      "Running rm -rf dist",
    );
  });

  it("caps what was said", () => {
    const line = trailLine("done", trail({ said: "y".repeat(500) }));
    assert.equal(line?.length, SAID_CHARS);
  });

  it("is nothing without a trail, or for an idle agent", () => {
    assert.equal(trailLine("working", undefined), null);
    assert.equal(trailLine("idle", busy), null);
  });
});

describe("withTrail", () => {
  it("puts the trail under the status", () => {
    assert.equal(
      withTrail("Working 14m · quiet 12m", "working", trail()),
      "Working 14m · quiet 12m\nThinking",
    );
    assert.equal(withTrail("Done", "done", trail()), "Done");
    assert.equal(withTrail(null, "done", trail({ said: "Fixed." })), "Fixed.");
    assert.equal(withTrail("Working", "working", undefined), "Working");
  });
});

describe("tokenCount", () => {
  it("reads in k and M", () => {
    assert.equal(tokenCount(950), "950");
    assert.equal(tokenCount(12_400), "12k");
    assert.equal(tokenCount(999_600), "1M");
    assert.equal(tokenCount(1_000_000), "1M");
    assert.equal(tokenCount(1_240_000), "1.2M");
  });
});

describe("contextFill", () => {
  it("is a percentage of a known window", () => {
    const fill = contextFill({ used: 136_000, window: 272_000 });
    assert.deepEqual(fill, {
      label: "50%",
      title: "Context 50% full: 136k of 272k tokens.",
      high: false,
    });
  });

  it("turns loud at the threshold, and says why", () => {
    assert.equal(contextFill({ used: 170_000, window: 256_000 })?.high, false);
    const fill = contextFill({ used: Math.ceil(CONTEXT_HIGH * 256_000) + 1, window: 256_000 });
    assert.equal(fill?.high, true);
    assert.equal(fill?.label, "70%");
    assert.match(fill?.title ?? "", /compact or hand-off is near/);
    assert.equal(contextFill({ used: 300_000, window: 256_000 })?.label, "100%");
  });

  it("says the window is unknown rather than guess one", () => {
    assert.deepEqual(contextFill({ used: 412_000, window: null }), {
      label: "412k",
      title: "412k tokens in context. Window size unknown.",
      high: false,
    });
  });

  it("is nothing before the first request", () => {
    assert.equal(contextFill(null), null);
    assert.equal(contextFill({ used: 0, window: 200_000 }), null);
  });
});
