import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Turn } from "./turns.ts";
import type { Pane, Project } from "./types.ts";
import { useKeel } from "../state/store.ts";
import { restoreTurnFile, startTurnCheckpoints, turnFiles, useTurns } from "../state/turns.ts";
import { useWorkspace } from "../state/workspace.ts";

function pane(id: string, extra: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: "Fix the login",
    cwd: "/code/web/app",
    ...extra,
  };
}

function project(panes: Record<string, Pane>): Project {
  return {
    id: "web",
    name: "web",
    path: "/code/web",
    collapsed: false,
    activeDeckId: "deck",
    decks: [{ id: "deck", name: "Deck 1", tree: null, focused: null, zoomed: null, panes }],
  };
}

/** Let the checkpoint calls answer. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

let calls: { folder: string; end: boolean }[] = [];
let answer: (call: { folder: string; end: boolean }, index: number) => unknown;
let stop: () => void = () => {};

beforeEach(() => {
  calls = [];
  answer = (_call, index) => ({
    repo: "/code/web",
    commit: String(index + 1).repeat(40),
    head: "c".repeat(40),
    reason: null,
  });
  useKeel.setState(useKeel.getInitialState());
  useTurns.setState(useTurns.getInitialState());
  // The IPC mock hangs itself on `window`, which Node has none of.
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  mockIPC((cmd, payload) => {
    if (cmd !== "checkpoint_take") return null;
    const call = payload as { folder: string; end: boolean };
    calls.push({ folder: call.folder, end: call.end });
    return answer(call, calls.length - 1);
  });
});

afterEach(() => stop());

describe("turn checkpoints", () => {
  it("checkpoints an agent pane's folder when its turn begins and when it ends", async () => {
    useKeel.setState({ projects: [project({ one: pane("one") })] });
    stop = startTurnCheckpoints(() => {});

    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    let turn = useTurns.getState().turns[0];
    assert.ok(turn);
    assert.deepEqual(calls, [{ folder: "/code/web/app", end: false }]);
    assert.equal(turn.start, "1".repeat(40));
    assert.equal(turn.repo, "/code/web");
    assert.equal(turn.endedAt, null);
    assert.equal(turn.pendingStart, false);

    useKeel.setState({ turnStart: {}, status: { one: "failed" } });
    await settle();
    turn = useTurns.getState().turns[0];
    assert.ok(turn);
    assert.deepEqual(calls[1], { folder: "/code/web/app", end: true });
    assert.equal(turn.end, "2".repeat(40));
    assert.ok(turn.endedAt !== null);
    assert.equal(turn.failed, true);
    assert.equal(turn.pendingEnd, false);
  });

  it("records a turn that got no checkpoint, and why", async () => {
    answer = () => ({ repo: null, commit: null, head: null, reason: "the folder isn't in a git work tree" });
    useKeel.setState({ projects: [project({ one: pane("one") })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    const turn = useTurns.getState().turns[0];
    assert.ok(turn);
    assert.equal(turn.start, null);
    assert.equal(turn.missing, "the folder isn't in a git work tree");
  });

  it("leaves plain shells and editors alone", async () => {
    useKeel.setState({
      projects: [
        project({
          shell: pane("shell", { agentId: null }),
          ed: pane("ed", { editor: { tabs: [], active: null } }),
        }),
      ],
    });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { shell: 1_000, ed: 1_000 } });
    await settle();
    assert.deepEqual(calls, []);
    assert.deepEqual(useTurns.getState().turns, []);
  });

  it("ends one turn and begins the next when a pane's start moves", async () => {
    useKeel.setState({ projects: [project({ one: pane("one") })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    useKeel.setState({ turnStart: { one: 9_000 } });
    await settle();
    const turns = useTurns.getState().turns;
    assert.equal(turns.length, 2);
    assert.equal(turns[0]!.startedAt, 9_000);
    assert.equal(turns[0]!.endedAt, null);
    assert.ok(turns[1]!.endedAt !== null);
    assert.deepEqual(
      calls.map((call) => call.end),
      [false, true, false],
    );
  });

  it("falls back to the project folder for a pane that never said where it is", async () => {
    useKeel.setState({ projects: [project({ one: pane("one", { cwd: null }) })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    assert.equal(calls[0]?.folder, "/code/web");
  });
});

describe("two agents at once", () => {
  it("writes the overlap on both turns once the second one's checkpoint comes back", async () => {
    useKeel.setState({ projects: [project({ one: pane("one"), two: pane("two") })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    useKeel.setState({ turnStart: { one: 1_000, two: 2_000 } });
    await settle();
    const [two, one] = useTurns.getState().turns;
    assert.deepEqual(one?.sharedWith, [two?.id]);
    assert.deepEqual(two?.sharedWith, [one?.id]);
  });
});

describe("restoring one file", () => {
  const finished = (): Turn => ({
    id: "one:1000",
    paneId: "one",
    projectId: "web",
    agentId: "claude",
    title: "Fix the login",
    folder: "/code/web",
    repo: "/code/web",
    startedAt: 1_000,
    endedAt: 5_000,
    start: "a".repeat(40),
    end: "b".repeat(40),
    startHead: null,
    endHead: null,
    pendingStart: false,
    pendingEnd: false,
    missing: null,
    endMissing: null,
    failed: false,
    sharedWith: [],
  });
  let asked: string[] = [];
  let rewound = 0;
  let changedSince = false;

  beforeEach(() => {
    asked = [];
    rewound = 0;
    changedSince = false;
    Object.assign(globalThis, {
      window: {
        confirm: (text: string) => {
          asked.push(text);
          return false;
        },
      },
    });
    useWorkspace.setState({ root: "/code/web" });
    mockIPC((cmd) => {
      if (cmd === "checkpoint_repo") return "/code/web";
      if (cmd === "checkpoint_diff") {
        return {
          path: "a.ts",
          binary: false,
          hunks: changedSince
            ? [{ header: "@@ -1 +1 @@", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [] }]
            : [],
        };
      }
      if (cmd === "checkpoint_rewind") rewound += 1;
      return null;
    });
  });

  it("asks first, and says so when the file changed after the turn ended", async () => {
    useTurns.setState({ turns: [finished()] });
    changedSince = true;
    await restoreTurnFile("one:1000", { path: "a.ts", origPath: null, status: "modified" });
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /changed again after the turn ended; those later changes go too/);
    assert.equal(rewound, 0, "nothing goes back without a yes");

    changedSince = false;
    await restoreTurnFile("one:1000", { path: "a.ts", origPath: null, status: "modified" });
    assert.doesNotMatch(asked[1]!, /later changes/);
  });

  it("reads a running turn's files as a listing that gives way to checkpoints", async () => {
    const asked: Record<string, unknown>[] = [];
    mockIPC((cmd, args) => {
      if (cmd === "checkpoint_files") asked.push(args as Record<string, unknown>);
      return { files: [], truncated: false };
    });
    await turnFiles({ ...finished(), endedAt: null, end: null }, "/code/web");
    await turnFiles({ ...finished(), end: null }, "/code/web");
    await turnFiles(finished(), "/code/web");
    assert.deepEqual(
      asked.map((args) => [args.rev, args.listing]),
      [
        [null, true],
        [null, true],
        ["b".repeat(40), false],
      ],
    );
  });

  it("warns that later changes go too when the turn's end has no checkpoint", async () => {
    useTurns.setState({ turns: [{ ...finished(), end: null, endMissing: "git took too long" }] });
    await restoreTurnFile("one:1000", { path: "a.ts", origPath: null, status: "modified" });
    assert.match(asked[0]!, /end has no checkpoint, so any change made to it since then goes too/);
  });
});
