import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatSavedAt,
  projectCount,
  recoveryPlan,
  replacedNote,
  savedWhen,
  startEmptyNote,
  type BackupInfo,
  type StateRecovery,
} from "./backups.ts";

function backup(name: string, savedAt: number, projects = 2): BackupInfo {
  return { name, kind: "launch", savedAt, projects };
}

function recovery(extra: Partial<StateRecovery> = {}): StateRecovery {
  return {
    folder: "C:/config/backups",
    present: false,
    broken: null,
    error: null,
    backups: [],
    ...extra,
  };
}

describe("recoveryPlan", () => {
  it("names the file that was moved aside and never offers a retry that would load nothing", () => {
    const plan = recoveryPlan(
      recovery({ broken: "keel.json.broken-1731590000", error: "Saved layout could not be read." }),
    );
    assert.equal(plan.canRetry, false);
    assert.match(plan.detail, /keel\.json\.broken-1731590000/);
  });

  it("does not offer a retry when keel.json is simply missing", () => {
    const plan = recoveryPlan(recovery({ error: "keel.json is missing." }));
    assert.equal(plan.canRetry, false);
    assert.match(plan.problem, /missing/);
  });

  it("offers a retry when the file is still there, with the reason it would not open", () => {
    const plan = recoveryPlan(
      recovery({ present: true, error: "The process cannot access the file (os error 32)" }),
    );
    assert.equal(plan.canRetry, true);
    assert.match(plan.problem, /os error 32\)\.$/);
    assert.match(plan.detail, /hasn't been changed/);
  });

  it("offers the most recently saved backup first, whatever order they came in", () => {
    const plan = recoveryPlan(
      recovery({
        broken: "keel.json.broken-1",
        backups: [backup("keel-day-2026-11-12.json", 100), backup("keel-launch-1.json", 300), backup("keel-launch-2.json", 200)],
      }),
    );
    assert.equal(plan.latest?.name, "keel-launch-1.json");
    assert.deepEqual(plan.older.map((item) => item.name), ["keel-launch-2.json", "keel-day-2026-11-12.json"]);
  });

  it("still lets you choose when Keel could not even ask about backups", () => {
    const plan = recoveryPlan(null);
    assert.equal(plan.latest, null);
    assert.equal(plan.canRetry, true);
  });
});

describe("backup labels", () => {
  const clock = { locale: "en-GB", timeZone: "UTC" };
  const now = Date.parse("2026-11-14T16:00:00Z");

  it("says today and yesterday, and the date further back", () => {
    assert.equal(formatSavedAt(Date.parse("2026-11-14T09:46:00Z"), now, clock), "Today at 09:46");
    assert.equal(formatSavedAt(Date.parse("2026-11-13T18:20:00Z"), now, clock), "Yesterday at 18:20");
    assert.equal(formatSavedAt(Date.parse("2026-11-12T18:20:00Z"), now, clock), "Thu 12 Nov, 18:20");
    assert.match(formatSavedAt(Date.parse("2025-11-12T18:20:00Z"), now, clock), /2025/);
  });

  it("reads after the word saved", () => {
    assert.equal(savedWhen(Date.parse("2026-11-14T09:46:00Z"), now, clock), "today at 09:46");
    assert.equal(savedWhen(Date.parse("2026-11-12T18:20:00Z"), now, clock), "on Thu 12 Nov, 18:20");
  });

  it("counts projects in words", () => {
    assert.equal(projectCount(0), "No projects");
    assert.equal(projectCount(1), "1 project");
    assert.equal(projectCount(4), "4 projects");
  });
});

describe("what a restore or reset says it kept", () => {
  it("says where the replaced layout went", () => {
    assert.match(replacedNote({ backup: "keel-replaced-1.json", broken: null }) ?? "", /kept as a backup/);
    assert.match(replacedNote({ backup: null, broken: "keel.json.broken-9" }) ?? "", /keel\.json\.broken-9/);
    assert.equal(replacedNote({ backup: null, broken: null }), undefined);
  });

  it("tells you after Start empty that nothing is lost", () => {
    const note = startEmptyNote({ backup: null, broken: "keel.json.broken-9" }, 5);
    assert.match(note, /keel\.json\.broken-9/);
    assert.match(note, /Restore a backup… in the Help menu lists 5 earlier layouts/);
    assert.equal(startEmptyNote({ backup: null, broken: null }, 0), "");
  });
});
