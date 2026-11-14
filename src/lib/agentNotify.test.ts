import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  alertCopy,
  forgetPaneAlerts,
  notifyAgent,
  pruneAlertMap,
  REWAIT_MS,
  shouldAlert,
  SOUND_WINDOW_MS,
  SoundGate,
  WAIT_HOLD_MS,
  WaitAlerts,
  type AgentAlert,
} from "./agentNotify.ts";
import { DEFAULT_SETTINGS } from "./settings.ts";

const ready: AgentAlert = {
  kind: "done",
  paneId: "pane_1",
  title: "Claude",
  projectName: "keel",
  muted: false,
  windowFocused: false,
  paneFocused: false,
  restoring: false,
  silentPane: false,
};

const yes = { notify: true, chime: true };
const no = { notify: false, chime: false };

describe("shouldAlert", () => {
  it("fires when an unfocused agent pane finishes or dies", () => {
    assert.deepEqual(shouldAlert(ready), yes);
    assert.deepEqual(shouldAlert({ ...ready, kind: "exited" }), yes);
  });

  it("chimes while Keel has focus somewhere else, without an OS toast", () => {
    assert.deepEqual(shouldAlert({ ...ready, windowFocused: true }), { notify: false, chime: true });
    assert.deepEqual(shouldAlert({ ...ready, kind: "exited", windowFocused: true }), { notify: false, chime: true });
  });

  it("is silent while the specific terminal has focus", () => {
    assert.deepEqual(shouldAlert({ ...ready, windowFocused: true, paneFocused: true }), no);
    assert.deepEqual(shouldAlert({ ...ready, kind: "exited", windowFocused: true, paneFocused: true }), no);
  });

  it("plays sound for a muted pane, while suppressing its desktop notification", () => {
    assert.deepEqual(shouldAlert({ ...ready, muted: true }), { notify: false, chime: true });
    assert.deepEqual(shouldAlert({ ...ready, kind: "exited", muted: true }), { notify: false, chime: true });
    for (const kind of ["waiting", "failed"] as const) {
      assert.deepEqual(shouldAlert({ ...ready, kind }), yes);
      assert.deepEqual(shouldAlert({ ...ready, kind, muted: true }), { notify: false, chime: true });
      assert.deepEqual(shouldAlert({ ...ready, kind, windowFocused: true, paneFocused: true }), no);
    }
    assert.deepEqual(shouldAlert({ ...ready, muted: true, windowFocused: true, paneFocused: true }), no);
  });

  it("is silent during restore", () => {
    assert.deepEqual(shouldAlert({ ...ready, restoring: true }), no);
    assert.deepEqual(shouldAlert({ ...ready, kind: "exited", restoring: true }), no);
  });

  it("is silent for an editor or a pane with no agent", () => {
    assert.deepEqual(shouldAlert({ ...ready, silentPane: true }), no);
    assert.deepEqual(shouldAlert({ ...ready, kind: "exited", silentPane: true }), no);
  });

  it("says nothing at all in quiet mode, until it ends", () => {
    const quiet = { ...DEFAULT_SETTINGS.alerts, quiet: true };
    for (const kind of ["done", "waiting", "failed", "exited"] as const) {
      assert.deepEqual(shouldAlert({ ...ready, kind }, quiet, 0), no);
    }
    const hour = { ...quiet, quietUntil: 1_000 };
    assert.deepEqual(shouldAlert(ready, hour, 999), no);
    assert.deepEqual(shouldAlert(ready, hour, 1_000), yes);
  });

  it("skips a tone that is switched off, and still raises its toast", () => {
    const noQuestions = { ...DEFAULT_SETTINGS.alerts, waitingSound: false };
    assert.deepEqual(shouldAlert({ ...ready, kind: "waiting" }, noQuestions), { notify: true, chime: false });
    assert.deepEqual(shouldAlert(ready, noQuestions), yes);
    // A process exiting sounds like a finish, so it follows that switch.
    const noDone = { ...DEFAULT_SETTINGS.alerts, doneSound: false };
    assert.deepEqual(shouldAlert({ ...ready, kind: "exited" }, noDone), { notify: true, chime: false });
    assert.deepEqual(shouldAlert({ ...ready, kind: "failed" }, noDone), yes);
  });

  it("keeps a muted pane's meaning whatever the preferences: no toast, sound as set", () => {
    assert.deepEqual(shouldAlert({ ...ready, muted: true }, DEFAULT_SETTINGS.alerts), {
      notify: false,
      chime: true,
    });
  });

  it("any suppressor wins", () => {
    assert.deepEqual(
      shouldAlert({
        ...ready,
        muted: true,
        windowFocused: true,
        restoring: true,
        silentPane: true,
      }),
      no,
    );
  });
});

describe("alertCopy", () => {
  it("names a finished pane and where it is waiting", () => {
    assert.deepEqual(alertCopy(ready), {
      title: "Claude finished",
      body: "Waiting in keel",
    });
  });

  it("drops the body when the project is unknown", () => {
    assert.deepEqual(alertCopy({ ...ready, projectName: "" }), {
      title: "Claude finished",
      body: "",
    });
  });

  it("says an agent needs input, or stopped on an error", () => {
    assert.deepEqual(alertCopy({ ...ready, kind: "waiting" }), {
      title: "Claude needs input",
      body: "Waiting in keel",
    });
    assert.deepEqual(alertCopy({ ...ready, kind: "failed" }), {
      title: "Claude stopped on an error",
      body: "In keel",
    });
    assert.deepEqual(alertCopy({ ...ready, kind: "failed", projectName: "" }), {
      title: "Claude stopped on an error",
      body: "",
    });
  });

  it("says the process stopped when a pane exits", () => {
    assert.deepEqual(alertCopy({ ...ready, kind: "exited" }), {
      title: "Claude exited",
      body: "The agent process stopped",
    });
  });

  it("strips controls out of toast copy", () => {
    assert.deepEqual(
      alertCopy({
        ...ready,
        title: "Claude\nKeel",
        projectName: "keel\x07",
      }),
      {
        title: "Claude Keel finished",
        body: "Waiting in keel",
      },
    );
  });
});

describe("notifyAgent", () => {
  it("does not throw without a notification plugin or audio device", () => {
    const previous = {
      window: (globalThis as { window?: unknown }).window,
      document: (globalThis as { document?: unknown }).document,
    };
    Object.assign(globalThis, {
      window: {},
      document: { hasFocus: () => false },
    });
    try {
      assert.doesNotThrow(() => notifyAgent(ready));
      assert.doesNotThrow(() => notifyAgent({ ...ready, kind: "exited" }));
      assert.doesNotThrow(() => notifyAgent({ ...ready, windowFocused: true }));
      assert.doesNotThrow(() => forgetPaneAlerts(ready.paneId));
    } finally {
      Object.assign(globalThis, previous);
    }
  });
});

describe("SoundGate", () => {
  it("makes one sound for alerts landing within three seconds", () => {
    const gate = new SoundGate();
    assert.equal(gate.allow("done", 1_000), true);
    assert.equal(gate.allow("done", 1_500), false);
    assert.equal(gate.allow("exited", 3_999), false);
    assert.equal(gate.allow("done", 1_000 + SOUND_WINDOW_MS), true);
  });

  it("still sounds once for something more urgent inside the window", () => {
    const gate = new SoundGate();
    assert.equal(gate.allow("done", 0), true);
    assert.equal(gate.allow("failed", 500), true);
    assert.equal(gate.allow("failed", 600), false);
    assert.equal(gate.allow("waiting", 700), true);
    assert.equal(gate.allow("waiting", 800), false);
    assert.equal(gate.allow("done", 900), false);
    // The window did not stretch for the louder ones.
    assert.equal(gate.allow("done", SOUND_WINDOW_MS), true);
  });

  it("a question first leaves nothing quieter to say", () => {
    const gate = new SoundGate();
    assert.equal(gate.allow("waiting", 0), true);
    assert.equal(gate.allow("failed", 100), false);
    assert.equal(gate.allow("done", 200), false);
  });

  it("does not stay shut if the clock goes backwards", () => {
    const gate = new SoundGate();
    assert.equal(gate.allow("done", 10_000), true);
    assert.equal(gate.allow("done", 5_000), true);
  });
});

describe("WaitAlerts", () => {
  const step = 350;
  function run(waits: WaitAlerts, readings: boolean[], from: number, screenRead: boolean): number[] {
    const alerts: number[] = [];
    readings.forEach((waiting, index) => {
      const at = from + index * step;
      if (waits.observe("pane", waiting, at, screenRead)) alerts.push(at);
    });
    return alerts;
  }

  it("alerts once a wait has held for the hold time, then never again for it", () => {
    const waits = new WaitAlerts();
    const alerts = run(waits, Array(20).fill(true), 0, false);
    assert.deepEqual(alerts, [Math.ceil(WAIT_HOLD_MS / step) * step]);
  });

  it("a wait shorter than the hold never alerts", () => {
    const waits = new WaitAlerts();
    const blink = [true, true, true, false, true, true, false, true, false];
    assert.deepEqual(run(waits, blink, 0, true), []);
    assert.deepEqual(run(waits, blink, 0, false), []);
  });

  it("a screen-read wait that flickers back soon after is the same wait", () => {
    const waits = new WaitAlerts();
    assert.equal(run(waits, Array(6).fill(true), 0, true).length, 1);
    assert.deepEqual(run(waits, [false, false, ...Array(20).fill(true)], 10_000, true), []);
    // Gone for longer than REWAIT_MS: a new question.
    const gone = Math.ceil((REWAIT_MS + step) / step);
    const later = run(waits, [...Array(gone).fill(false), ...Array(6).fill(true)], 30_000, true);
    assert.equal(later.length, 1);
  });

  it("a hook-reported wait after an answer is always a new question", () => {
    const waits = new WaitAlerts();
    assert.equal(run(waits, Array(6).fill(true), 0, false).length, 1);
    assert.equal(run(waits, [false, ...Array(6).fill(true)], 5_000, false).length, 1);
  });

  it("forgets panes that are gone", () => {
    const waits = new WaitAlerts();
    run(waits, Array(6).fill(true), 0, true);
    waits.retain(new Set());
    assert.equal(run(waits, [false, ...Array(6).fill(true)], 2_100, true).length, 1);
  });
});

describe("pruneAlertMap", () => {
  it("drops debounce entries older than two seconds", () => {
    const map = new Map<string, number>([
      ["old:done", 0],
      ["fresh:done", 1500],
    ]);
    pruneAlertMap(map, 2000);
    assert.equal(map.has("old:done"), false);
    assert.equal(map.has("fresh:done"), true);
  });

  it("caps the map at 200, keeping the newest keys", () => {
    const map = new Map<string, number>();
    for (let i = 0; i < 250; i++) map.set(`p${i}:done`, i);
    pruneAlertMap(map, 0);
    assert.equal(map.size, 200);
    assert.equal(map.has("p0:done"), false);
    assert.equal(map.has("p49:done"), false);
    assert.equal(map.has("p50:done"), true);
    assert.equal(map.has("p249:done"), true);
  });
});
