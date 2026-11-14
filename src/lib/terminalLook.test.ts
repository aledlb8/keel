import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { LOOK_SETTLE_MS, LookChannel, changesCell, type TerminalLook } from "./terminalLook.ts";

const base: TerminalLook = {
  fontFamily: '"Hack Nerd Font", monospace',
  fontSize: 15,
  lineHeight: 1,
  cursorStyle: "bar",
  cursorBlink: true,
};

let look: TerminalLook;

beforeEach(() => {
  look = { ...base };
  mock.timers.enable({ apis: ["setTimeout"] });
});

afterEach(() => {
  mock.timers.reset();
});

describe("LookChannel", () => {
  it("gives twelve terminals one new look each after a held zoom key, not one per step", () => {
    const channel = new LookChannel(() => look);
    const calls: { pane: number; look: TerminalLook; cell: boolean }[] = [];
    for (let pane = 0; pane < 12; pane++) {
      channel.listen((next, cell) => calls.push({ pane, look: next, cell }));
    }
    // Ctrl+= held from 15 to the top of the range, a key repeat apart.
    for (let step = 0; step < 9; step++) {
      look = { ...look, fontSize: look.fontSize + 1 };
      channel.changed();
      mock.timers.tick(33);
    }
    assert.equal(calls.length, 0);
    mock.timers.tick(LOOK_SETTLE_MS);
    assert.equal(calls.length, 12);
    assert.deepEqual(new Set(calls.map((call) => call.pane)).size, 12);
    assert.ok(calls.every((call) => call.cell && call.look.fontSize === 24));
  });

  it("says when only the cursor changed, so nothing refits", () => {
    const channel = new LookChannel(() => look);
    const cells: boolean[] = [];
    channel.listen((_, cell) => cells.push(cell));
    look = { ...look, cursorStyle: "block" };
    channel.changed();
    mock.timers.tick(LOOK_SETTLE_MS);
    assert.deepEqual(cells, [false]);
  });

  it("delivers nothing when the look came back to where it was", () => {
    const channel = new LookChannel(() => look);
    let calls = 0;
    channel.listen(() => calls++);
    look = { ...look, fontSize: 16 };
    channel.changed();
    look = { ...look, fontSize: 15 };
    channel.changed();
    mock.timers.tick(LOOK_SETTLE_MS);
    assert.equal(calls, 0);
  });

  it("waits for a new font, and drops a delivery a newer change overtook", async () => {
    const pending: (() => void)[] = [];
    const channel = new LookChannel(
      () => look,
      () => new Promise<void>((resolve) => pending.push(resolve)),
    );
    const seen: number[] = [];
    channel.listen((next) => seen.push(next.fontSize));
    look = { ...look, fontSize: 18 };
    channel.changed();
    mock.timers.tick(LOOK_SETTLE_MS);
    look = { ...look, fontSize: 20 };
    channel.changed();
    mock.timers.tick(LOOK_SETTLE_MS);
    assert.equal(pending.length, 2);
    pending[1]!();
    await Promise.resolve();
    pending[0]!();
    await Promise.resolve();
    assert.deepEqual(seen, [20]);
  });

  it("stops once the last terminal leaves", () => {
    const channel = new LookChannel(() => look);
    let calls = 0;
    const stop = channel.listen(() => calls++);
    look = { ...look, fontSize: 16 };
    channel.changed();
    stop();
    mock.timers.tick(LOOK_SETTLE_MS);
    assert.equal(calls, 0);
    assert.equal(channel.size, 0);
  });
});

describe("changesCell", () => {
  it("is the font, its size and the line height, not the cursor", () => {
    assert.equal(changesCell(base, { ...base, lineHeight: 1.2 }), true);
    assert.equal(changesCell(base, { ...base, fontFamily: "Consolas" }), true);
    assert.equal(changesCell(base, { ...base, cursorBlink: false }), false);
    assert.equal(changesCell(null, base), true);
  });
});
