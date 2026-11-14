import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PaneRef } from "./island.ts";
import {
  commitLine,
  cpuShare,
  formatBytes,
  formatShare,
  loadAdvice,
  loadRows,
  namesLine,
  type LoadSample,
  type PaneLoad,
} from "./load.ts";

const MB = 1024 ** 2;
const GB = 1024 ** 3;

function ref(paneId: string, title = paneId): PaneRef {
  return {
    paneId,
    projectId: "web",
    projectName: "web",
    deckId: "deck",
    deckName: "Deck 1",
    deckIndex: 0,
    deckCount: 1,
    agentId: "claude",
    title,
  };
}

function load(id: string, cpu: number, memory: number, agentProcesses: number | null = null): PaneLoad {
  return { id, processes: 3, memory, cpu, names: [], agentProcesses };
}

function sample(panes: PaneLoad[]): LoadSample {
  return {
    panes,
    keel: { processes: 0, memory: 0, cpu: 0 },
    total: { processes: 0, memory: 0, cpu: 0 },
    machine: { cpu: null, logicalProcessors: 16, commitUsed: 0, commitLimit: 0 },
    intervalMs: 2_000,
    measured: true,
  };
}

describe("the Load view's rows", () => {
  const measured = sample([
    load("a", 0.5, 900 * MB),
    load("b", 2, 300 * MB),
    load("c", 0.5, 1.5 * GB),
    // Closed since the sample was taken.
    load("gone", 9, 9 * GB),
  ]);
  const refs = [ref("a"), ref("b"), ref("c")];

  it("puts the busiest first, memory breaking ties", () => {
    assert.deepEqual(
      loadRows(measured, refs, "cpu").map((row) => row.paneId),
      ["b", "c", "a"],
    );
  });

  it("puts the largest first when sorted by memory", () => {
    assert.deepEqual(
      loadRows(measured, refs, "memory").map((row) => row.paneId),
      ["c", "a", "b"],
    );
  });

  it("drops panes no longer in the layout", () => {
    assert.ok(!loadRows(measured, refs, "cpu").some((row) => row.paneId === "gone"));
  });
});

describe("how the numbers read", () => {
  it("says memory in MB under a gigabyte and GB above", () => {
    assert.equal(formatBytes(0), "0 MB");
    assert.equal(formatBytes(100 * 1024), "<1 MB");
    assert.equal(formatBytes(640 * MB), "640 MB");
    assert.equal(formatBytes(1.24 * GB), "1.2 GB");
    assert.equal(formatBytes(12.4 * GB), "12 GB");
    assert.equal(formatBytes(Number.NaN), "—");
  });

  it("says CPU as a share of the whole machine", () => {
    assert.equal(formatShare(cpuShare(16, 16)), "100%");
    assert.equal(formatShare(cpuShare(0.4, 16)), "2.5%");
    assert.equal(formatShare(cpuShare(0.001, 16)), "0%");
    assert.equal(formatShare(cpuShare(1, 0)), "—");
    assert.equal(formatShare(null), "—");
  });

  it("lists the most numerous process names", () => {
    const names = [
      { name: "node", count: 6 },
      { name: "python", count: 2 },
      { name: "StudioMCP", count: 1 },
      { name: "pwsh", count: 1 },
    ];
    assert.equal(namesLine(names), "node ×6, python ×2, StudioMCP ×1");
    assert.equal(namesLine([]), "");
  });

  it("says how much memory is committed of the limit", () => {
    assert.equal(commitLine(70 * GB, 76 * GB), "70 GB of 76 GB committed (92%)");
    assert.equal(commitLine(1, 0), null);
  });
});

describe("the Load view's advice", () => {
  it("says so when many agents carry the same helpers", () => {
    const panes = [
      ...Array.from({ length: 17 }, (_, index) => load(`p${index}`, 0, 0, 9)),
      load("busy", 0, 0, 14),
      load("shell", 0, 0, null),
    ];
    assert.equal(
      loadAdvice(panes),
      "17 agents each run 9 helper processes. Helpers an agent starts for itself, such as MCP servers, are set in that agent's own settings.",
    );
  });

  it("says nothing the numbers do not show", () => {
    // Too few agents, too few helpers, or no count shared.
    assert.equal(loadAdvice([load("a", 0, 0, 9), load("b", 0, 0, 9)]), null);
    assert.equal(loadAdvice([1, 2, 3, 4].map((n) => load(`p${n}`, 0, 0, 2))), null);
    assert.equal(loadAdvice([4, 5, 6, 7].map((n) => load(`p${n}`, 0, 0, n))), null);
    assert.equal(loadAdvice([]), null);
  });
});
