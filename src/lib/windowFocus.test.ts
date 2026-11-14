import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import {
  AWAY_DELAY_MS,
  setAwayDelay,
  startForegroundClock,
  startWindowFocusTracking,
} from "./windowFocus.ts";

let focused = false;
let events: EventTarget;
let dataset: Record<string, string | undefined>;
let stop: (() => void) | undefined;

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
  focused = false;
  events = new EventTarget();
  dataset = {};
  Object.assign(globalThis, {
    window: events,
    document: { hasFocus: () => focused, documentElement: { dataset } },
  });
});

afterEach(() => {
  stop?.();
  stop = undefined;
  mock.timers.reset();
});

function setFocus(next: boolean) {
  focused = next;
  events.dispatchEvent(new Event(next ? "focus" : "blur"));
}

it("starts from the focus the window already has", () => {
  focused = false;
  stop = startWindowFocusTracking();
  assert.equal(dataset.windowInactive, undefined);
  mock.timers.tick(AWAY_DELAY_MS);
  assert.equal(dataset.windowInactive, "true");
});

it("fades only once the window has been away for the full delay", () => {
  focused = true;
  stop = startWindowFocusTracking();
  assert.equal(dataset.windowInactive, undefined);
  setFocus(false);
  mock.timers.tick(AWAY_DELAY_MS - 1);
  assert.equal(dataset.windowInactive, undefined);
  mock.timers.tick(1);
  assert.equal(dataset.windowInactive, "true");
  setFocus(true);
  assert.equal(dataset.windowInactive, undefined);
});

it("a brief trip away never fades, and does not shorten the next one", () => {
  focused = true;
  stop = startWindowFocusTracking();
  setFocus(false);
  mock.timers.tick(AWAY_DELAY_MS - 1);
  setFocus(true);
  setFocus(false);
  mock.timers.tick(AWAY_DELAY_MS - 1);
  assert.equal(dataset.windowInactive, undefined);
  mock.timers.tick(1);
  assert.equal(dataset.windowInactive, "true");
});

describe("startForegroundClock", () => {
  let visibility: "visible" | "hidden";
  let page: EventTarget;

  beforeEach(() => {
    mock.timers.reset();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    visibility = "visible";
    page = new EventTarget();
    Object.assign(page, { hasFocus: () => focused, documentElement: { dataset } });
    Object.defineProperty(page, "visibilityState", { get: () => visibility });
    Object.assign(globalThis, { document: page });
  });

  it("ticks while in front and stops once the window has faded", () => {
    focused = true;
    let ticks = 0;
    stop = startWindowFocusTracking();
    const stopClock = startForegroundClock(() => ticks++, 1_000);
    mock.timers.tick(3_000);
    assert.equal(ticks, 3);
    setFocus(false);
    mock.timers.tick(AWAY_DELAY_MS);
    const whenFaded = ticks;
    mock.timers.tick(60_000);
    // At most the one tick that noticed the fade.
    assert.ok(ticks <= whenFaded + 1);
    const asleep = ticks;
    mock.timers.tick(60_000);
    assert.equal(ticks, asleep);
    setFocus(true);
    assert.equal(ticks, asleep + 1);
    mock.timers.tick(1_000);
    assert.equal(ticks, asleep + 2);
    stopClock();
    mock.timers.tick(5_000);
    assert.equal(ticks, asleep + 2);
  });

  it("a glance window keeps ticking unfocused and stops only while hidden", () => {
    focused = false;
    let ticks = 0;
    stop = startWindowFocusTracking();
    const stopClock = startForegroundClock(() => ticks++, 1_000, true);
    mock.timers.tick(AWAY_DELAY_MS + 5_000);
    assert.equal(dataset.windowInactive, "true");
    assert.equal(ticks, (AWAY_DELAY_MS + 5_000) / 1_000);
    visibility = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    mock.timers.tick(1_000);
    const asleep = ticks;
    mock.timers.tick(10_000);
    assert.equal(ticks, asleep);
    visibility = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    assert.equal(ticks, asleep + 1);
    stopClock();
  });
});

it("waits for the delay the preferences set", () => {
  setAwayDelay(5_000);
  try {
    focused = true;
    stop = startWindowFocusTracking();
    setFocus(false);
    mock.timers.tick(4_999);
    assert.equal(dataset.windowInactive, undefined);
    mock.timers.tick(1);
    assert.equal(dataset.windowInactive, "true");
  } finally {
    setAwayDelay(AWAY_DELAY_MS);
  }
});

it("goes quiet and leaves nothing behind when it stops", () => {
  stop = startWindowFocusTracking();
  const stopNow = stop;
  stop = undefined;

  stopNow();
  mock.timers.tick(AWAY_DELAY_MS);
  assert.equal(dataset.windowInactive, undefined);
  setFocus(false);
  mock.timers.tick(AWAY_DELAY_MS);
  assert.equal(dataset.windowInactive, undefined);
});
