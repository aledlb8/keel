import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  NO_PRESSURE,
  nextPressure,
  pressureLabel,
  type PressureReading,
  type PressureState,
} from "./pressure.ts";

const GB = 1024 ** 3;

/** Readings every five seconds from `start`, CPU as given, memory at `memory` of 76 GB. */
function run(
  cpu: (number | null)[],
  memory = 0.5,
  start = 0,
  state: PressureState = NO_PRESSURE,
): { state: PressureState; labels: (string | null)[] } {
  const labels: (string | null)[] = [];
  cpu.forEach((value, index) => {
    const reading: PressureReading = {
      at: start + (index + 1) * 5_000,
      cpu: value,
      intervalMs: 5_000,
      commitUsed: memory * 76 * GB,
      commitLimit: 76 * GB,
    };
    state = nextPressure(state, reading);
    labels.push(pressureLabel(state));
  });
  return { state, labels };
}

describe("the pressure chip", () => {
  it("says nothing on a calm machine", () => {
    assert.deepEqual(run([0.2, 0.4, 0.3]).labels, [null, null, null]);
  });

  it("says the CPU is busy only once it has been for twenty seconds", () => {
    const { labels } = run([0.95, 0.97, 0.99, 0.93, 0.96]);
    assert.deepEqual(labels, [null, null, null, "CPU busy", "CPU busy"]);
  });

  it("ignores a spike, and a dip starts the wait again", () => {
    assert.deepEqual(run([0.99, 0.3, 0.99, 0.99]).labels, [null, null, null, null]);
    const dipped = run([0.95, 0.95, 0.95, 0.85, 0.95, 0.95, 0.95, 0.95]).labels;
    assert.equal(dipped[3], null);
    assert.equal(dipped[6], null);
    assert.equal(dipped[7], "CPU busy");
  });

  it("does not flicker off near the line, and goes once clearly lower for a while", () => {
    const busy = run([0.95, 0.95, 0.95, 0.95]).state;
    // Between the two lines: neither clock runs, so it stays.
    const wobble = run([0.85, 0.88, 0.82, 0.86, 0.84, 0.87], 0.5, 20_000, busy);
    assert.ok(wobble.labels.every((label) => label === "CPU busy"));
    const easing = run([0.5, 0.5, 0.5, 0.5], 0.5, 50_000, wobble.state);
    assert.deepEqual(easing.labels, ["CPU busy", "CPU busy", null, null]);
  });

  it("does not count a reading with no CPU figure, the first one", () => {
    assert.deepEqual(run([null, 0.95, 0.95, 0.95]).labels, [null, null, null, null]);
  });

  it("says memory is nearly full after ten seconds at nine tenths of the limit", () => {
    const { labels } = run([0.1, 0.1, 0.1, 0.1], 0.92);
    assert.deepEqual(labels, [null, null, "Memory nearly full", "Memory nearly full"]);
    const both = run([0.95, 0.95, 0.95, 0.95, 0.95], 0.95).labels;
    assert.equal(both[4], "CPU busy · Memory nearly full");
  });

  it("starts memory's clock again after a gap with Keel in the background", () => {
    const before = run([0.1], 0.92).state;
    // Two minutes later, high again: ten seconds of it from here, not from before.
    assert.deepEqual(run([0.1, 0.1, 0.1], 0.92, 120_000, before).labels, [
      null,
      null,
      "Memory nearly full",
    ]);
  });

  it("knows nothing of memory without a limit", () => {
    const state = nextPressure(NO_PRESSURE, {
      at: 5_000,
      cpu: null,
      intervalMs: 0,
      commitUsed: 0,
      commitLimit: 0,
    });
    assert.deepEqual(state.memory, NO_PRESSURE.memory);
  });
});
