import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Agent, AgentAccount, Pane, Project } from "./types.ts";
import {
  USAGE_STALE_MS,
  aheadOfPace,
  buildUsageQueries,
  foldUsage,
  formatPercent,
  formatReset,
  isReady,
  isStale,
  liveLogins,
  profileLabel,
  tightestWindow,
  usageKey,
  usageLevel,
  usageQueryKey,
  usageRouteChanged,
  windowElapsed,
  windowName,
  windowNow,
  windowShortName,
  windowsNow,
  type AgentUsage,
  type LoginUsage,
  type UsageWindow,
} from "./usage.ts";

function reading(
  agentId: string,
  accountId: string | null,
  extra: Partial<AgentUsage> = {},
): AgentUsage {
  return {
    agentId,
    accountId,
    short: agentId.slice(0, 2).toUpperCase(),
    name: agentId,
    accent: "#fff",
    plan: null,
    windows: [window(40, "5h")],
    status: "ok",
    error: null,
    updatedAt: 0,
    ...extra,
  };
}

describe("isReady", () => {
  it("wants an answer with at least one window", () => {
    assert.equal(isReady(reading("claude", null)), true);
    assert.equal(isReady(reading("claude", null, { windows: [] })), false);
    assert.equal(
      isReady(reading("claude", null, { status: "error", error: "401" })),
      false,
    );
  });
});

describe("foldUsage", () => {
  const live = new Set([usageKey("claude", null), usageKey("codex", "cx")]);
  const failing = (agentId: string, accountId: string | null, error: string, at = 0) =>
    reading(agentId, accountId, { status: "error", windows: [], error, updatedAt: at });

  it("gives each login its own as-of time and its own error", () => {
    const kept = foldUsage(
      new Map(),
      [
        reading("claude", null, { updatedAt: 1_000 }),
        failing("codex", "cx", "Sign-in expired. Run Codex to renew it."),
      ],
      live,
    );
    assert.equal(kept.get("claude:")?.asOf, 1_000);
    assert.equal(kept.get("claude:")?.error, null);
    // A failing login stays, with its reason, instead of vanishing.
    assert.equal(kept.get("codex:cx")?.asOf, null);
    assert.equal(kept.get("codex:cx")?.error, "Sign-in expired. Run Codex to renew it.");
  });

  it("keeps the last numbers through a failed poll, with the reason, and their own time", () => {
    const first = foldUsage(new Map(), [reading("claude", null, { updatedAt: 1_000 })], live);
    const after = foldUsage(first, [failing("claude", null, "Couldn't reach the usage service.", 9_000)], live);
    const login = after.get("claude:");
    assert.equal(login?.asOf, 1_000);
    assert.equal(login?.usage.windows[0]?.usedPercent, 40);
    assert.equal(login?.error, "Couldn't reach the usage service.");
    // The next good poll clears the reason.
    const healed = foldUsage(after, [reading("claude", null, { updatedAt: 12_000 })], live);
    assert.equal(healed.get("claude:")?.error, null);
    assert.equal(healed.get("claude:")?.asOf, 12_000);
  });

  it("never lets an older saved reading replace newer numbers", () => {
    const live1 = foldUsage(new Map(), [reading("claude", null, { updatedAt: 5_000, windows: [window(70, "5h")] })], live);
    const saved = reading("claude", null, {
      updatedAt: 2_000,
      windows: [window(30, "5h")],
      error: "Sign-in expired. Run Claude to renew it.",
      saved: true,
    });
    const after = foldUsage(live1, [saved], live);
    assert.equal(after.get("claude:")?.usage.windows[0]?.usedPercent, 70);
    assert.equal(after.get("claude:")?.asOf, 5_000);
    assert.equal(after.get("claude:")?.error, "Sign-in expired. Run Claude to renew it.");
  });

  it("always takes a live reading, even after the clock was set back", () => {
    // Read at 5 000 before the clock was corrected; the next poll says 2 000.
    const ahead = foldUsage(new Map(), [reading("claude", null, { updatedAt: 5_000, windows: [window(70, "5h")] })], live);
    const after = foldUsage(ahead, [reading("claude", null, { updatedAt: 2_000, windows: [window(75, "5h")] })], live);
    assert.equal(after.get("claude:")?.usage.windows[0]?.usedPercent, 75);
    assert.equal(after.get("claude:")?.asOf, 2_000);
    assert.equal(after.get("claude:")?.error, null);
  });

  it("dates a saved reading by when it was written, not when it was read", () => {
    const saved = reading("claude", null, { updatedAt: 2_000, error: "Not signed in." });
    const kept = foldUsage(new Map(), [saved], live);
    assert.equal(kept.get("claude:")?.asOf, 2_000);
    assert.equal(isStale(kept.get("claude:")!, 2_000 + USAGE_STALE_MS + 1), true);
  });

  it("drops a login the backend no longer reports, or no longer asked about", () => {
    const kept = new Map<string, LoginUsage>([
      ["claude:", { key: "claude:", usage: reading("claude", null), asOf: 0, error: null }],
      ["grok:", { key: "grok:", usage: reading("grok", null), asOf: 0, error: null }],
    ]);
    assert.deepEqual([...foldUsage(kept, [], live).keys()], []);
  });

  it("changes nothing when the whole poll failed", () => {
    const kept = new Map<string, LoginUsage>([
      ["claude:", { key: "claude:", usage: reading("claude", null), asOf: 7, error: null }],
      ["grok:", { key: "grok:", usage: reading("grok", null), asOf: 7, error: null }],
    ]);
    const after = foldUsage(kept, null, live);
    assert.deepEqual([...after.keys()], ["claude:"]);
    assert.equal(after.get("claude:"), kept.get("claude:"));
  });
});

describe("liveLogins", () => {
  function pane(id: string, extra: Partial<Pane>): Pane {
    return {
      id,
      agentId: null,
      accountId: null,
      resumeAgent: false,
      sessionId: null,
      sessionReady: false,
      title: id,
      cwd: null,
      ...extra,
    };
  }

  function project(panes: Pane[]): Project {
    return {
      id: "web",
      name: "web",
      path: "/code/web",
      collapsed: false,
      activeDeckId: "deck",
      decks: [
        {
          id: "deck",
          name: "Deck 1",
          tree: null,
          focused: null,
          zoomed: null,
          panes: Object.fromEntries(panes.map((item) => [item.id, item])),
        },
      ],
    };
  }

  it("names each login whose CLI a pane is running, the default login as accountId null", () => {
    const projects = [
      project([
        pane("a", { agentId: "claude", resumeAgent: true }),
        pane("b", { agentId: "claude", accountId: "work", resumeAgent: true }),
        pane("c", { agentId: "codex", accountId: "cx", resumeAgent: true }),
      ]),
    ];
    assert.deepEqual([...liveLogins(projects, {})].sort(), ["claude:", "claude:work", "codex:cx"]);
  });

  it("leaves out panes whose agent has quit, whose shell has exited, plain shells and editors", () => {
    const projects = [
      project([
        pane("quit", { agentId: "claude", resumeAgent: false }),
        pane("dead", { agentId: "codex", resumeAgent: true }),
        pane("shell", {}),
        pane("editor", {
          agentId: "grok",
          resumeAgent: true,
          editor: { tabs: [], active: null },
        }),
      ]),
    ];
    assert.deepEqual([...liveLogins(projects, { dead: true })], []);
  });

  it("leaves out the panes of a parked project, which run nothing", () => {
    const parked: Project = {
      ...project([pane("asleep", { agentId: "claude", accountId: "work", resumeAgent: true })]),
      id: "old",
      parked: { at: 1 },
    };
    const awake = project([pane("a", { agentId: "codex", resumeAgent: true })]);
    assert.deepEqual([...liveLogins([parked, awake], {})], ["codex:"]);
  });

  it("counts the Telegram assistant's turn when it is running one", () => {
    const live = liveLogins([], {}, [
      { agentId: "claude", accountId: "work" },
      { agentId: null, accountId: null },
    ]);
    assert.deepEqual([...live], ["claude:work"]);
  });
});

describe("staleness and resets", () => {
  const now = 1_000_000_000;
  const login = (asOf: number | null): LoginUsage => ({
    key: "claude:",
    usage: reading("claude", null),
    asOf,
    error: null,
  });

  it("calls numbers stale once they are older than the threshold", () => {
    assert.equal(isStale(login(now - 60_000), now), false);
    assert.equal(isStale(login(now - USAGE_STALE_MS - 1), now), true);
    assert.equal(isStale(login(null), now), false);
  });

  it("shows a window whose reset has passed as reset, not at its old percentage", () => {
    const passed = windowNow({ ...window(88, "5h"), resetsAt: now - 1 }, now);
    assert.equal(passed.reset, true);
    assert.equal(passed.usedPercent, 0);
    assert.equal(passed.resetsAt, null);
    assert.equal(formatReset(passed.resetsAt, now), "");
    const running = windowNow({ ...window(88, "5h"), resetsAt: now + 1 }, now);
    assert.equal(running.reset, false);
    assert.equal(running.usedPercent, 88);
  });

  it("does not let a reset window decide the footer ring", () => {
    const windows = windowsNow(
      [
        { ...window(95, "5h"), resetsAt: now - 1 },
        { ...window(40, "wk"), resetsAt: now + 3_600_000 },
      ],
      now,
    );
    assert.equal(tightestWindow(windows)?.label, "wk");
  });
});

describe("windowElapsed", () => {
  const now = 1_000_000_000;
  const hours = (count: number) => count * 3_600_000;

  it("is unknown without a reset time", () => {
    assert.equal(windowElapsed(window(10, "5h"), now), null);
  });

  it("measures how far through the window we are", () => {
    const half = { ...window(10, "5h"), resetsAt: now + hours(2.5) };
    assert.equal(windowElapsed(half, now), 0.5);
    assert.equal(windowElapsed({ ...half, resetsAt: now - 1 }, now), 1);
    assert.equal(windowElapsed({ ...half, resetsAt: now + hours(9) }, now), 0);
  });

  it("calls it ahead of pace only when usage clearly outruns time", () => {
    const early = { ...window(60, "5h"), resetsAt: now + hours(4) };
    assert.equal(aheadOfPace(early, now), true);
    assert.equal(aheadOfPace({ ...early, usedPercent: 20 }, now), false);
    assert.equal(aheadOfPace({ ...early, resetsAt: now + hours(1) }, now), false);
  });
});

function window(used: number, label: string): UsageWindow {
  return { usedPercent: used, windowMinutes: 300, resetsAt: null, label };
}

describe("formatReset", () => {
  const now = Date.parse("2026-09-14T12:00:00Z");

  it("returns empty when the reset is unknown", () => {
    assert.equal(formatReset(null, now), "");
  });

  it("says now once the window has elapsed", () => {
    assert.equal(formatReset(now - 1_000, now), "now");
  });

  it("uses minutes under an hour", () => {
    assert.equal(formatReset(now + 5 * 60_000, now), "5m");
  });

  it("uses hours and leftover minutes", () => {
    assert.equal(formatReset(now + (3 * 60 + 12) * 60_000, now), "3h 12m");
  });

  it("uses days past 24 hours", () => {
    assert.equal(formatReset(now + (2 * 24 + 4) * 60 * 60_000, now), "2d 4h");
  });
});

describe("formatPercent", () => {
  it("rounds and clamps", () => {
    assert.equal(formatPercent(32.4), "32%");
    assert.equal(formatPercent(150), "100%");
    assert.equal(formatPercent(-4), "0%");
  });
});

describe("usageLevel", () => {
  it("bands by used percent", () => {
    assert.equal(usageLevel(10), "ok");
    assert.equal(usageLevel(75), "warn");
    assert.equal(usageLevel(90), "hot");
  });
});

describe("windowName", () => {
  it("spells out known tags and passes model buckets through", () => {
    assert.equal(windowName("5h"), "5-hour");
    assert.equal(windowName("wk"), "Weekly");
    assert.equal(windowName("Opus"), "Opus");
  });
});

describe("windowShortName", () => {
  it("shortens known windows and clips model buckets", () => {
    assert.equal(windowShortName("5h"), "5h");
    assert.equal(windowShortName("wk"), "Wk");
    assert.equal(windowShortName("Sonnet"), "Sonn");
  });
});

describe("tightestWindow", () => {
  it("returns null when there are no windows", () => {
    assert.equal(tightestWindow([]), null);
  });

  it("picks the highest used percent", () => {
    const picked = tightestWindow([
      window(12, "5h"),
      window(81, "wk"),
      window(40, "mo"),
    ]);
    assert.equal(picked?.label, "wk");
    assert.equal(picked?.usedPercent, 81);
  });
});

function agent(id: string, extra: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id,
    command: id,
    short: id.slice(0, 2).toUpperCase(),
    accent: "#fff",
    bins: [id],
    paths: [],
    path: null,
    installed: true,
    builtin: true,
    accountEnv: extra.accountEnv,
    hidden: extra.hidden,
    ...extra,
  };
}

describe("buildUsageQueries", () => {
  it("asks for the default login of each usage-capable agent", () => {
    const query = buildUsageQueries(
      [agent("claude", { accountEnv: "CLAUDE_CONFIG_DIR" }), agent("aider")],
      [],
    );
    assert.deepEqual(
      query.map((item) => `${item.id}:${item.accountId ?? ""}`),
      ["claude:"],
    );
  });

  it("adds a query for every named profile of an isolating agent", () => {
    const accounts: AgentAccount[] = [
      { id: "work", agentId: "claude", name: "Work" },
      { id: "home", agentId: "claude", name: "Home" },
      { id: "cx", agentId: "codex", name: "Plus" },
    ];
    const query = buildUsageQueries(
      [
        agent("claude", { accountEnv: "CLAUDE_CONFIG_DIR" }),
        agent("codex", { accountEnv: "CODEX_HOME" }),
      ],
      accounts,
    );
    assert.deepEqual(
      query.map((item) => `${item.id}:${item.accountId ?? ""}`),
      ["claude:", "claude:work", "claude:home", "codex:", "codex:cx"],
    );
  });

  it("does not query named profiles when the agent cannot isolate them", () => {
    const query = buildUsageQueries(
      [agent("grok")],
      [{ id: "g1", agentId: "grok", name: "Work" }],
    );
    assert.deepEqual(
      query.map((item) => `${item.id}:${item.accountId ?? ""}`),
      ["grok:"],
    );
  });

  it("queries AGY's normal login and never reuses Gemini or named profiles", () => {
    const queries = buildUsageQueries(
      [agent("agy", { accountEnv: "UNVERIFIED_HOME" }), agent("gemini")],
      [{ id: "old", agentId: "gemini", name: "Old login" }, { id: "work", agentId: "agy", name: "Work" }],
    );
    assert.deepEqual(queries.map((query) => [query.id, query.accountId]), [["agy", null]]);
  });

  it("skips hidden agents", () => {
    const query = buildUsageQueries(
      [agent("claude", { accountEnv: "CLAUDE_CONFIG_DIR", hidden: true })],
      [{ id: "work", agentId: "claude", name: "Work" }],
    );
    assert.equal(query.length, 0);
  });
});

describe("profileLabel", () => {
  const accounts: AgentAccount[] = [
    { id: "work", agentId: "claude", name: "Work" },
  ];

  it("calls the default slot Default", () => {
    assert.equal(profileLabel(null, accounts), "Default");
  });

  it("uses the profile's given name", () => {
    assert.equal(profileLabel("work", accounts), "Work");
  });
});

describe("usageQueryKey", () => {
  it("is stable regardless of query order", () => {
    const a = buildUsageQueries(
      [agent("claude", { accountEnv: "CLAUDE_CONFIG_DIR" })],
      [{ id: "work", agentId: "claude", name: "Work" }],
    );
    const b = [...a].reverse();
    assert.equal(usageQueryKey(a), usageQueryKey(b));
  });
});

describe("usageRouteChanged", () => {
  it("asks again once the tunnel settles onto a new route", () => {
    assert.equal(usageRouteChanged("connecting", "connected"), true);
    assert.equal(usageRouteChanged("connecting", "error"), true);
    assert.equal(usageRouteChanged("connected", "idle"), true);
    assert.equal(usageRouteChanged("connected", "error"), true);
    assert.equal(usageRouteChanged("idle", "error"), true);
  });

  it("waits while the tunnel is still coming up, or when nothing moved", () => {
    assert.equal(usageRouteChanged("idle", "connecting"), false);
    assert.equal(usageRouteChanged("connected", "connecting"), false);
    assert.equal(usageRouteChanged("connected", "connected"), false);
    assert.equal(usageRouteChanged("idle", "idle"), false);
  });
});
