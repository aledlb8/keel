import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AgentUsage, LoginUsage, UsageWindow } from "./usage.ts";
import {
  alertMessage,
  alertNotice,
  formatResetAt,
  noticeWindow,
  usageAlerts,
  type AlertMemory,
  type UsageAlert,
} from "./usageAlerts.ts";

const HOUR = 3_600_000;
const now = Date.parse("2026-11-14T12:00:00Z");
const clock = { locale: "en-GB", timeZone: "UTC" };

function win(used: number, resetsAt: number | null, label = "5h", windowMinutes = 300): UsageWindow {
  return { usedPercent: used, windowMinutes, resetsAt, label };
}

function login(windows: UsageWindow[], accountId: string | null = null, asOf: number | null = now): LoginUsage {
  const usage: AgentUsage = {
    agentId: "claude",
    accountId,
    short: "CL",
    name: "Claude",
    accent: "#fff",
    plan: null,
    windows,
    status: "ok",
    error: null,
    updatedAt: asOf ?? 0,
  };
  return { key: `claude:${accountId ?? ""}`, usage, asOf, error: null };
}

/** Run polls in order, carrying the memory, and collect what each one raised. */
function polls(readings: { logins: LoginUsage[]; at: number }[]): UsageAlert[][] {
  let memory: AlertMemory = new Map();
  return readings.map(({ logins, at }) => {
    const result = usageAlerts(memory, logins, at);
    memory = result.memory;
    return result.alerts;
  });
}

describe("usageAlerts", () => {
  it("warns once when a window crosses 90%, and never again on later polls", () => {
    const reset = now + 2 * HOUR;
    const raised = polls([
      { logins: [login([win(70, reset)])], at: now },
      { logins: [login([win(91, reset)])], at: now + 120_000 },
      { logins: [login([win(93, reset)])], at: now + 240_000 },
      { logins: [login([win(99, reset + 20_000)])], at: now + 360_000 },
    ]);
    assert.deepEqual(raised.map((alerts) => alerts.length), [0, 1, 0, 0]);
    assert.equal(raised[1]?.[0]?.kind, "hot");
  });

  it("warns once on first load for a window already past the line", () => {
    const reset = now + HOUR;
    const raised = polls([
      { logins: [login([win(95, reset)])], at: now },
      { logins: [login([win(95, reset)])], at: now + 120_000 },
    ]);
    assert.deepEqual(raised.map((alerts) => alerts.length), [1, 0]);
  });

  it("warns when usage runs far enough ahead of the clock to run out before the reset", () => {
    // Four hours of a five-hour window still to go, and 60% used.
    const raised = polls([{ logins: [login([win(60, now + 4 * HOUR)])], at: now }]);
    assert.equal(raised[0]?.[0]?.kind, "pace");
  });

  it("is one warning per window: being ahead of pace and then nearly out says it once", () => {
    const reset = now + 4 * HOUR;
    const raised = polls([
      { logins: [login([win(60, reset)])], at: now },
      { logins: [login([win(92, reset)])], at: now + 600_000 },
    ]);
    assert.deepEqual(raised.map((alerts) => alerts.length), [1, 0]);
  });

  it("warns again for the next window once the old one has reset", () => {
    const first = now + HOUR;
    const raised = polls([
      { logins: [login([win(95, first)])], at: now },
      // Polls failed; the kept reading's reset has passed, so it reads as reset.
      { logins: [login([win(95, first)])], at: first + 60_000 },
      { logins: [login([win(92, first + 5 * HOUR)])], at: first + 3 * HOUR },
    ]);
    assert.deepEqual(raised.map((alerts) => alerts.length), [1, 0, 1]);
  });

  it("tells logins and windows apart", () => {
    const reset = now + 2 * HOUR;
    const raised = polls([
      {
        logins: [
          login([win(95, reset), win(91, now + 3 * 24 * HOUR, "wk", 10_080)]),
          login([win(96, reset)], "work"),
        ],
        at: now,
      },
    ]);
    assert.deepEqual(
      raised[0]?.map((alert) => `${alert.key} ${alert.window.label}`),
      ["claude: 5h", "claude: wk", "claude:work 5h"],
    );
  });

  it("says nothing for a login with no numbers, or a window below the line", () => {
    const raised = polls([
      { logins: [login([win(95, now + HOUR)], null, null), login([win(30, now + 4 * HOUR)], "work")], at: now },
    ]);
    assert.deepEqual(raised[0], []);
  });
});

describe("alertMessage", () => {
  const alert = (kind: "hot" | "pace", window: UsageWindow): UsageAlert => ({
    key: "claude:work",
    agentId: "claude",
    accountId: "work",
    name: "Claude",
    window,
    kind,
  });

  it("names the agent, the login, the limit and when it resets", () => {
    const message = alertMessage(alert("hot", win(92.4, now + 2.5 * HOUR)), "Work", now, clock);
    assert.equal(message.title, "Claude (Work) has used 92% of its 5-hour limit");
    assert.equal(message.description, "Resets today at 14:30.");
  });

  it("explains a pace warning in numbers", () => {
    const message = alertMessage(
      alert("pace", win(78, now + 2 * 24 * HOUR, "wk", 10_080)),
      "Default",
      now,
      clock,
    );
    assert.equal(message.title, "Claude (Default) is on course to run out of its weekly limit");
    assert.match(message.description, /^78% used with 71% of the window gone\. Resets on Mon at 12:00\.$/);
  });

  it("keeps a model's own name and admits an unknown reset", () => {
    const message = alertMessage(alert("hot", win(95, null, "Opus", 10_080)), "Work", now, clock);
    assert.equal(message.title, "Claude (Work) has used 95% of its Opus limit");
    assert.equal(message.description, "Its reset time isn't known.");
  });

  it("reads as one line for the phone", () => {
    assert.equal(
      alertNotice(alert("hot", win(92.4, now + 2.5 * HOUR)), "Work", now, clock),
      "Claude (Work) has used 92% of its 5-hour limit. Resets today at 14:30.",
    );
  });

  it("names the login and window the phone notice is about, for sending it once", () => {
    assert.deepEqual(noticeWindow(alert("pace", win(78, now + 2 * HOUR, "wk", 10_080))), {
      login: "claude:work",
      window: "wk",
      resetsAt: now + 2 * HOUR,
      windowMinutes: 10_080,
    });
  });
});

describe("formatResetAt", () => {
  it("reads as a time of day, a weekday, or a date", () => {
    assert.equal(formatResetAt(now + HOUR, now, clock), "today at 13:00");
    assert.equal(formatResetAt(now + 20 * HOUR, now, clock), "tomorrow at 08:00");
    assert.equal(formatResetAt(now + 3 * 24 * HOUR, now, clock), "on Tue at 12:00");
    assert.equal(formatResetAt(now + 20 * 24 * HOUR, now, clock), "on 4 Dec");
  });
});
