import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Recency, recentPanes } from "./recency.ts";

function ref(paneId: string, projectId = "web") {
  return { paneId, projectId };
}

describe("Recency", () => {
  it("orders by the last visit, keeping the unvisited in place after", () => {
    const recency = new Recency();
    recency.touch("project", ["b"], 100);
    recency.touch("project", ["d"], 200);
    const order = recency.order("project", ["a", "b", "c", "d"], (id) => id);
    assert.deepEqual(order, ["d", "b", "a", "c"]);
  });

  it("tells apart two visits in the same millisecond", () => {
    const recency = new Recency();
    recency.touch("pane", ["x"], 100);
    recency.touch("pane", ["y"], 100);
    assert.ok(recency.at("pane", "y") > recency.at("pane", "x"));
  });

  it("keeps panes, decks and projects apart", () => {
    const recency = new Recency();
    recency.touch("deck", ["same"], 100);
    assert.equal(recency.at("pane", "same"), 0);
    assert.ok(recency.at("deck", "same") > 0);
  });
});

describe("recentPanes", () => {
  const refs = [ref("a1"), ref("a2"), ref("a3"), ref("b1", "api"), ref("b2", "api")];

  it("leads with where you were, across projects", () => {
    const recency = new Recency();
    recency.touch("pane", ["a2"], 1);
    recency.touch("pane", ["b2"], 2);
    recency.touch("pane", ["a1"], 3);
    assert.deepEqual(
      recentPanes(refs, recency, { skip: new Set(["a1"]), projectId: "web", limit: 3 }).map(
        (item) => item.paneId,
      ),
      ["b2", "a2", "a3"],
    );
  });

  it("opens on the project in front when nothing has been visited yet", () => {
    assert.deepEqual(
      recentPanes(refs, new Recency(), { skip: new Set(), projectId: "api", limit: 6 }).map(
        (item) => item.paneId,
      ),
      ["b1", "b2"],
    );
  });

  it("leaves out what is listed elsewhere", () => {
    const recency = new Recency();
    recency.touch("pane", ["b1", "b2"], 1);
    assert.deepEqual(
      recentPanes(refs, recency, { skip: new Set(["b1"]), projectId: null, limit: 6 }).map(
        (item) => item.paneId,
      ),
      ["b2"],
    );
  });
});
