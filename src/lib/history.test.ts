import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HISTORY_KEPT,
  emptyHistory,
  resolvePlace,
  step,
  visit,
  type History,
  type Place,
} from "./history.ts";
import type { Project } from "./types.ts";

function at(projectId: string, deckId: string | null, paneId: string | null = null): Place {
  return { projectId, deckId, paneId };
}

/** Everything still exists. */
const keep = (place: Place) => place;

function walk(history: History, delta: -1 | 1, here: Place | null) {
  return step(history, delta, here, keep);
}

describe("visit", () => {
  it("remembers where you jumped from and to", () => {
    const history = visit(emptyHistory(), at("web", "d1", "a"), at("api", "d2", "x"));
    assert.deepEqual(history.entries, [at("web", "d1", "a"), at("api", "d2", "x")]);
    assert.equal(history.index, 1);
  });

  it("remembers where you were when you left, not where you landed", () => {
    let history = visit(emptyHistory(), at("web", "d1", "a"), at("api", "d2", "x"));
    // You clicked another pane on the same deck before jumping on.
    history = visit(history, at("api", "d2", "y"), at("web", "d3", "b"));
    assert.deepEqual(history.entries, [
      at("web", "d1", "a"),
      at("api", "d2", "y"),
      at("web", "d3", "b"),
    ]);
  });

  it("keeps a place you reached some other way", () => {
    let history = visit(emptyHistory(), at("web", "d1", "a"), at("api", "d2", "x"));
    // A notification took you to docs; then you jumped from there.
    history = visit(history, at("docs", "d9", "n"), at("web", "d1", "a"));
    assert.deepEqual(
      history.entries.map((place) => place.projectId),
      ["web", "api", "docs", "web"],
    );
  });

  it("forgets going forward once you jump somewhere new", () => {
    let history = visit(emptyHistory(), at("web", "d1"), at("api", "d2"));
    history = walk(history, -1, at("api", "d2"))!.history;
    history = visit(history, at("web", "d1"), at("docs", "d3"));
    assert.deepEqual(
      history.entries.map((place) => place.projectId),
      ["web", "docs"],
    );
  });

  it("does not count jumping to where you already are", () => {
    const history = visit(emptyHistory(), at("web", "d1", "a"), at("web", "d1", "a"));
    assert.equal(history.entries.length, 1);
  });

  it("keeps the latest fifty", () => {
    let history = emptyHistory();
    for (let index = 0; index < HISTORY_KEPT + 10; index += 1) {
      history = visit(history, null, at(`p${index}`, "d"));
    }
    assert.equal(history.entries.length, HISTORY_KEPT);
    assert.equal(history.entries[0]?.projectId, "p10");
    assert.equal(history.index, HISTORY_KEPT - 1);
  });
});

describe("step", () => {
  const start = () => {
    let history = visit(emptyHistory(), at("web", "d1", "a"), at("api", "d2", "x"));
    history = visit(history, at("api", "d2", "x"), at("docs", "d3", "n"));
    return history;
  };

  it("goes back and forward again", () => {
    const back = walk(start(), -1, at("docs", "d3", "n"))!;
    assert.deepEqual(back.place, at("api", "d2", "x"));
    const further = walk(back.history, -1, back.place)!;
    assert.deepEqual(further.place, at("web", "d1", "a"));
    assert.equal(walk(further.history, -1, further.place), null);
    const forward = walk(further.history, 1, further.place)!;
    assert.deepEqual(forward.place, at("api", "d2", "x"));
  });

  it("comes back forward to the pane you had moved to", () => {
    const back = walk(start(), -1, at("docs", "d3", "m"))!;
    const forward = walk(back.history, 1, back.place)!;
    assert.deepEqual(forward.place, at("docs", "d3", "m"));
  });

  it("goes back to the last place history saw after you wandered off", () => {
    // Somewhere new (a notification), without a jump being recorded.
    const back = walk(start(), -1, at("other", "d7", "z"))!;
    assert.deepEqual(back.place, at("docs", "d3", "n"));
    const forward = walk(back.history, 1, back.place)!;
    assert.deepEqual(forward.place, at("other", "d7", "z"));
  });

  it("skips places that are gone and places you are already at", () => {
    const history = start();
    const gone = (place: Place) => (place.projectId === "api" ? null : place);
    const back = step(history, -1, at("docs", "d3", "n"), gone)!;
    assert.deepEqual(back.place, at("web", "d1", "a"));
    // A deck you are on with nothing more specific to go to is no step at all.
    const deckOnly = visit(emptyHistory(), at("web", "d1"), at("web", "d1", "a"));
    assert.equal(walk(deckOnly, -1, at("web", "d1", "a")), null);
  });

  it("has nowhere to go before the first jump", () => {
    assert.equal(walk(emptyHistory(), -1, at("web", "d1")), null);
    assert.equal(walk(emptyHistory(), 1, null), null);
  });
});

describe("resolvePlace", () => {
  const projects: Project[] = [
    {
      id: "web",
      name: "web",
      path: "/web",
      collapsed: false,
      activeDeckId: "d1",
      decks: [
        { id: "d1", name: "1", tree: null, panes: {}, focused: null, zoomed: null },
        {
          id: "d2",
          name: "2",
          tree: { kind: "pane", id: "a" },
          panes: {
            a: {
              id: "a",
              agentId: null,
              accountId: null,
              resumeAgent: false,
              sessionId: null,
              sessionReady: false,
              title: "Shell",
              cwd: null,
            },
          },
          focused: "a",
          zoomed: null,
        },
      ],
    },
  ];

  it("follows a pane to the deck it moved to", () => {
    assert.deepEqual(resolvePlace(at("web", "d1", "a"), projects), at("web", "d2", "a"));
  });

  it("falls back to the deck, then the project, then nothing", () => {
    assert.deepEqual(resolvePlace(at("web", "d1", "gone"), projects), at("web", "d1"));
    assert.deepEqual(resolvePlace(at("web", "gone", "gone"), projects), at("web", null));
    assert.equal(resolvePlace(at("api", "d1"), projects), null);
  });
});
