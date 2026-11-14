import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_FONT,
  DEFAULT_SETTINGS,
  FONT_CHOICES,
  FONT_SIZE,
  cursorBlinks,
  defaultFaceLabel,
  editorFontSize,
  fontStack,
  mergeSettings,
  nextMorning,
  quietActive,
  resetSection,
  resolveSettings,
  sectionChanged,
  settingsToSave,
  soundOn,
  volumeGain,
  zoomFontSize,
} from "./settings.ts";

describe("resolveSettings", () => {
  it("gives today's behaviour for a file from before there were preferences", () => {
    assert.deepEqual(resolveSettings(undefined), DEFAULT_SETTINGS);
    assert.deepEqual(resolveSettings(null), DEFAULT_SETTINGS);
    assert.deepEqual(resolveSettings({}), DEFAULT_SETTINGS);
    assert.equal(DEFAULT_SETTINGS.terminal.fontSize, 15);
    assert.equal(DEFAULT_SETTINGS.terminal.lineHeight, 1);
    assert.equal(DEFAULT_SETTINGS.terminal.cursorStyle, "bar");
    assert.equal(DEFAULT_SETTINGS.terminal.linkClick, "ctrl");
    assert.equal(DEFAULT_SETTINGS.window.idleDelay, 30);
    assert.equal(DEFAULT_SETTINGS.window.idleOpacity, 0.8);
    assert.equal(editorFontSize(DEFAULT_SETTINGS), 13);
  });

  it("keeps what was saved and fills in the rest", () => {
    const settings = resolveSettings({ terminal: { fontSize: 18 }, alerts: { waitingSound: false } });
    assert.equal(settings.terminal.fontSize, 18);
    assert.equal(settings.terminal.cursorStyle, "bar");
    assert.equal(settings.alerts.waitingSound, false);
    assert.equal(settings.alerts.doneSound, true);
    assert.deepEqual(settings.window, DEFAULT_SETTINGS.window);
  });

  it("clamps numbers into range and onto the steps the controls offer", () => {
    const settings = resolveSettings({
      terminal: { fontSize: 99, lineHeight: 1.12 },
      editor: { fontSize: 3 },
      alerts: { volume: 0 },
      window: { idleDelay: 1, idleOpacity: 0.1 },
    });
    assert.equal(settings.terminal.fontSize, FONT_SIZE.max);
    assert.equal(settings.terminal.lineHeight, 1.1);
    assert.equal(settings.editor.fontSize, 10);
    assert.equal(settings.alerts.volume, 1);
    assert.equal(settings.window.idleDelay, 5);
    assert.equal(settings.window.idleOpacity, 0.5);
    assert.equal(resolveSettings({ terminal: { fontSize: 15.6 } }).terminal.fontSize, 16);
    assert.equal(resolveSettings({ terminal: { lineHeight: 9 } }).terminal.lineHeight, 1.4);
    assert.equal(resolveSettings({ window: { idleOpacity: 2 } }).window.idleOpacity, 0.95);
  });

  it("drops junk: wrong types, unknown keys, unknown fonts and sections that are not objects", () => {
    const settings = resolveSettings({
      terminal: { fontSize: "big", fontFamily: "Comic Sans", cursorStyle: "hollow", cursorBlink: "yes", extra: 1 },
      editor: "nope",
      alerts: { volume: Number.NaN, quiet: 1, doneSound: null },
      window: [1, 2, 3],
      future: { anything: true },
    });
    assert.deepEqual(settings, DEFAULT_SETTINGS);
    assert.equal("extra" in settings.terminal, false);
    assert.equal("future" in settings, false);
    assert.deepEqual(resolveSettings("a string"), DEFAULT_SETTINGS);
    assert.deepEqual(resolveSettings([DEFAULT_SETTINGS]), DEFAULT_SETTINGS);
  });

  it("keeps a known font and an end time only while quiet is on", () => {
    assert.equal(resolveSettings({ terminal: { fontFamily: "hack" } }).terminal.fontFamily, "hack");
    assert.equal(resolveSettings({ alerts: { quiet: false, quietUntil: 5_000 } }).alerts.quietUntil, null);
    assert.equal(resolveSettings({ alerts: { quiet: true, quietUntil: 5_000 } }).alerts.quietUntil, 5_000);
    assert.equal(resolveSettings({ alerts: { quiet: true, quietUntil: -1 } }).alerts.quietUntil, null);
  });

  it("reads an editor that follows the terminal as null", () => {
    assert.equal(resolveSettings({ editor: { fontSize: null } }).editor.fontSize, null);
    assert.equal(resolveSettings({ editor: { fontSize: 14 } }).editor.fontSize, 14);
  });
});

describe("settingsToSave", () => {
  it("saves nothing while everything is a default", () => {
    assert.equal(settingsToSave(DEFAULT_SETTINGS), undefined);
  });

  it("saves only what differs, and it reads back the same", () => {
    const settings = mergeSettings(DEFAULT_SETTINGS, {
      terminal: { fontSize: 17, cursorStyle: "block" },
      window: { idleFade: false },
    });
    const saved = settingsToSave(settings);
    assert.deepEqual(saved, {
      terminal: { fontSize: 17, cursorStyle: "block" },
      window: { idleFade: false },
    });
    assert.deepEqual(resolveSettings(JSON.parse(JSON.stringify(saved))), settings);
  });

  it("forgets a setting changed back to its default", () => {
    const changed = mergeSettings(DEFAULT_SETTINGS, { terminal: { fontSize: 17 } });
    const back = mergeSettings(changed, { terminal: { fontSize: 15 } });
    assert.equal(settingsToSave(back), undefined);
  });
});

describe("mergeSettings", () => {
  it("applies a change through the same rules as a file", () => {
    const next = mergeSettings(DEFAULT_SETTINGS, { terminal: { fontSize: 40 } });
    assert.equal(next.terminal.fontSize, FONT_SIZE.max);
  });

  it("returns the same object when nothing changed, so nothing re-renders", () => {
    assert.equal(mergeSettings(DEFAULT_SETTINGS, {}), DEFAULT_SETTINGS);
    assert.equal(mergeSettings(DEFAULT_SETTINGS, { terminal: { fontSize: 15 } }), DEFAULT_SETTINGS);
    assert.equal(mergeSettings(DEFAULT_SETTINGS, "junk"), DEFAULT_SETTINGS);
  });

  it("turning quiet off clears its end time", () => {
    const quiet = mergeSettings(DEFAULT_SETTINGS, { alerts: { quiet: true, quietUntil: 9_000 } });
    assert.equal(quiet.alerts.quietUntil, 9_000);
    const loud = mergeSettings(quiet, { alerts: { quiet: false } });
    assert.equal(loud.alerts.quietUntil, null);
  });

  it("resets one section and leaves the others", () => {
    const changed = mergeSettings(DEFAULT_SETTINGS, {
      terminal: { fontSize: 20 },
      alerts: { volume: 4 },
    });
    assert.equal(sectionChanged(changed, "terminal"), true);
    assert.equal(sectionChanged(changed, "window"), false);
    const reset = mergeSettings(changed, resetSection("terminal"));
    assert.deepEqual(reset.terminal, DEFAULT_SETTINGS.terminal);
    assert.equal(reset.alerts.volume, 4);
  });
});

describe("zoomFontSize", () => {
  it("steps by one, stops at the ends, and 0 goes back to the default", () => {
    assert.equal(zoomFontSize(15, 1), 16);
    assert.equal(zoomFontSize(15, -1), 14);
    assert.equal(zoomFontSize(FONT_SIZE.max, 1), FONT_SIZE.max);
    assert.equal(zoomFontSize(FONT_SIZE.min, -1), FONT_SIZE.min);
    assert.equal(zoomFontSize(22, 0), 15);
  });
});

describe("editorFontSize", () => {
  it("follows the terminal two pixels smaller, within its range", () => {
    const at = (fontSize: number) =>
      editorFontSize(mergeSettings(DEFAULT_SETTINGS, { terminal: { fontSize } }));
    assert.equal(at(15), 13);
    assert.equal(at(20), 18);
    assert.equal(at(10), 10);
  });

  it("keeps its own size when it has one", () => {
    const settings = mergeSettings(DEFAULT_SETTINGS, { terminal: { fontSize: 20 }, editor: { fontSize: 12 } });
    assert.equal(editorFontSize(settings), 12);
  });
});

describe("quiet mode", () => {
  it("is on until its end time, and for good without one", () => {
    const forever = { ...DEFAULT_SETTINGS.alerts, quiet: true };
    assert.equal(quietActive(forever, Date.now()), true);
    const hour = { ...forever, quietUntil: 10_000 };
    assert.equal(quietActive(hour, 9_999), true);
    assert.equal(quietActive(hour, 10_000), false);
    assert.equal(quietActive(DEFAULT_SETTINGS.alerts, 0), false);
  });

  it("until morning means the next eight o'clock", () => {
    const evening = new Date(2026, 10, 14, 22, 30).getTime();
    assert.equal(nextMorning(evening), new Date(2026, 10, 15, 8, 0).getTime());
    const night = new Date(2026, 10, 15, 2, 0).getTime();
    assert.equal(nextMorning(night), new Date(2026, 10, 15, 8, 0).getTime());
    const eight = new Date(2026, 10, 15, 8, 0).getTime();
    assert.equal(nextMorning(eight), new Date(2026, 10, 16, 8, 0).getTime());
  });
});

describe("sounds", () => {
  it("switches each tone on its own and scales by the volume step", () => {
    const alerts = { ...DEFAULT_SETTINGS.alerts, waitingSound: false };
    assert.equal(soundOn(alerts, "done"), true);
    assert.equal(soundOn(alerts, "waiting"), false);
    assert.equal(soundOn(alerts, "failed"), true);
    assert.equal(volumeGain(DEFAULT_SETTINGS.alerts.volume), 1);
    assert.ok(volumeGain(1) < 1 && volumeGain(4) > volumeGain(3));
    assert.equal(volumeGain(99), 1);
  });
});

describe("fonts", () => {
  const stack = '"Hack Nerd Font", "JetBrains Mono Variable", monospace';

  it("puts the chosen faces in front of the whole default stack, for Nerd Font icons", () => {
    const hack = fontStack("fira-code", stack);
    assert.ok(hack.startsWith('"FiraCode Nerd Font", "Fira Code", '));
    assert.ok(hack.endsWith(stack));
  });

  it("uses the default stack for the default and for anything unknown", () => {
    assert.equal(fontStack(DEFAULT_FONT, stack), stack);
    assert.equal(fontStack("not-a-font", stack), stack);
  });

  it("offers only plain family names, and JetBrains Mono always", () => {
    for (const choice of FONT_CHOICES) {
      for (const family of choice.families) assert.match(family, /^[A-Za-z0-9 ]+$/);
    }
    assert.ok(FONT_CHOICES.find((choice) => choice.id === "jetbrains-mono")?.bundled);
  });

  it("names the face the default lands on", () => {
    assert.equal(defaultFaceLabel((family) => family === "Hack Nerd Font"), "Hack");
    assert.equal(defaultFaceLabel(() => false), "JetBrains Mono");
  });
});

describe("cursorBlinks", () => {
  it("never blinks with motion reduced", () => {
    assert.equal(cursorBlinks(DEFAULT_SETTINGS.terminal, false), true);
    assert.equal(cursorBlinks(DEFAULT_SETTINGS.terminal, true), false);
    assert.equal(cursorBlinks({ ...DEFAULT_SETTINGS.terminal, cursorBlink: false }, false), false);
  });
});

describe("performance", () => {
  it("lowers agents in the background and keeps turn checkpoints, by default", () => {
    assert.deepEqual(DEFAULT_SETTINGS.performance, {
      agentPriority: "background",
      turnCheckpoints: true,
    });
    assert.deepEqual(resolveSettings({}).performance, DEFAULT_SETTINGS.performance);
  });

  it("reads each choice and drops anything else", () => {
    for (const agentPriority of ["background", "always", "never"] as const) {
      assert.equal(resolveSettings({ performance: { agentPriority } }).performance.agentPriority, agentPriority);
    }
    assert.equal(resolveSettings({ performance: { turnCheckpoints: false } }).performance.turnCheckpoints, false);
    const junk = resolveSettings({ performance: { agentPriority: "idle", turnCheckpoints: "no" } });
    assert.deepEqual(junk.performance, DEFAULT_SETTINGS.performance);
    assert.deepEqual(resolveSettings({ performance: "fast" }).performance, DEFAULT_SETTINGS.performance);
  });

  it("saves only what was changed, and resets on its own", () => {
    const changed = mergeSettings(DEFAULT_SETTINGS, {
      performance: { agentPriority: "never", turnCheckpoints: false },
      terminal: { fontSize: 18 },
    });
    assert.deepEqual(settingsToSave(changed)?.performance, {
      agentPriority: "never",
      turnCheckpoints: false,
    });
    assert.equal(sectionChanged(changed, "performance"), true);
    const reset = mergeSettings(changed, resetSection("performance"));
    assert.deepEqual(reset.performance, DEFAULT_SETTINGS.performance);
    assert.equal(reset.terminal.fontSize, 18);
  });
});
