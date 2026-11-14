/**
 * The layout tree is the only part of Keel that is pure logic, and it is the part
 * that goes wrong invisibly — a bad move leaves a plausible-looking layout that is
 * simply not what you asked for. These run under Node's built-in test runner:
 * `pnpm test`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  balance,
  besideTree,
  closePane,
  dockPane,
  gridOf,
  gridRows,
  listPanes,
  movePane,
  paneBoxes,
  paneToward,
  relabelPanes,
  splitPane,
  swapPanes,
} from "./tree.ts";
import type { LayoutNode } from "./types.ts";

/** Nested arrays, so an assertion reads like the layout it describes. */
type Shape = string | { row: Shape[] } | { column: Shape[] } | null;

function shape(node: LayoutNode | null): Shape {
  if (!node) return null;
  if (node.kind === "pane") return node.id;
  return node.direction === "row"
    ? { row: node.children.map(shape) }
    : { column: node.children.map(shape) };
}

const SIX = ["a", "b", "c", "d", "e", "f"];

describe("relabelPanes", () => {
  it("swaps terminals without changing the layout's shape", () => {
    const tree = gridOf(["a", "b", "c"])!;
    const next = relabelPanes(tree, ["c", "a", "b"]);
    assert.deepEqual(shape(next), { column: [{ row: ["c", "a"] }, "b"] });
    assert.deepEqual(listPanes(next), ["c", "a", "b"]);
  });

  it("ignores an order that is not a permutation of the tree", () => {
    const tree = gridOf(["a", "b"])!;
    assert.equal(relabelPanes(tree, ["a", "z"]), tree);
    assert.equal(relabelPanes(tree, ["a"]), tree);
  });
});

describe("gridOf", () => {
  it("puts three panes in two rows and four panes in four corners", () => {
    assert.deepEqual(shape(gridOf(["a", "b", "c"])), {
      column: [{ row: ["a", "b"] }, "c"],
    });
    assert.deepEqual(shape(gridOf(["a", "b", "c", "d"])), {
      column: [{ row: ["a", "b"] }, { row: ["c", "d"] }],
    });
  });

  it("covers the canvas without overlap, gaps, or increasingly deep splits", () => {
    function verify(node: LayoutNode, area: number, depth: number): number {
      assert.ok(depth <= 2);
      if (node.kind === "pane") {
        assert.ok(area > 0);
        return area;
      }
      assert.ok(node.children.length >= 2);
      assert.equal(node.children.length, node.sizes.length);
      assert.ok(node.sizes.every((size) => Number.isFinite(size) && size > 0));
      assert.ok(Math.abs(node.sizes.reduce((sum, size) => sum + size, 0) - 1) < 1e-12);
      return node.children.reduce((sum, child, index) =>
        sum + verify(child, area * node.sizes[index]!, depth + 1), 0);
    }

    for (let count = 1; count <= 128; count += 1) {
      const ids = Array.from({ length: count }, (_, index) => `pane-${index}`);
      const tree = gridOf(ids)!;
      assert.deepEqual(listPanes(tree), ids);
      assert.ok(Math.abs(verify(tree, 1, 0) - 1) < 1e-12);
    }
    assert.equal(gridOf([]), null);
  });

  it("lays six panes out as two rows of three", () => {
    assert.deepEqual(shape(gridOf(SIX)), {
      column: [{ row: ["a", "b", "c"] }, { row: ["d", "e", "f"] }],
    });
  });

  it("returns a bare pane rather than a split of one", () => {
    assert.deepEqual(shape(gridOf(["a"])), "a");
  });
});

describe("swapPanes", () => {
  it("trades two panes and keeps the grid's shape", () => {
    assert.deepEqual(shape(swapPanes(gridOf(SIX)!, "a", "f")), {
      column: [{ row: ["f", "b", "c"] }, { row: ["d", "e", "a"] }],
    });
  });
});

describe("dockPane", () => {
  it("drops below a pane by stacking the two", () => {
    assert.deepEqual(shape(dockPane(gridOf(["a", "b"])!, "a", "b", "bottom")), {
      column: ["b", "a"],
    });
  });

  it("joins a row on the left of its target, before it", () => {
    assert.deepEqual(shape(dockPane(gridOf(["a", "b", "c"])!, "c", "a", "left")), {
      row: ["c", "a", "b"],
    });
  });

  it("docks along the edge of the whole layout", () => {
    const four = gridOf(["a", "b", "c", "d"])!;
    const tree = dockPane(four, "d", four.id, "right");
    assert.deepEqual(shape(tree), {
      row: [{ column: [{ row: ["a", "b"] }, "c"] }, "d"],
    });
    assert.ok(tree.kind === "split");
    assert.deepEqual(tree.sizes, [0.75, 0.25]);
  });

  it("joins the end of a group that runs the same way", () => {
    const four = gridOf(["a", "b", "c", "d"])!;
    assert.ok(four.kind === "split");
    const topRow = four.children[0]?.id;
    assert.ok(topRow);
    assert.deepEqual(shape(dockPane(four, "d", topRow, "right")), {
      column: [{ row: ["a", "b", "d"] }, "c"],
    });
  });

  it("leaves the tree alone when a pane is dropped on itself", () => {
    const tree = gridOf(SIX)!;
    assert.equal(dockPane(tree, "a", "a", "right"), tree);
  });
});

describe("besideTree", () => {
  it("keeps both layouts intact and sizes them by pane count", () => {
    const tree = besideTree(gridOf(["a", "b", "c"])!, gridOf(["d"])!);
    assert.deepEqual(shape(tree), {
      row: [{ column: [{ row: ["a", "b"] }, "c"] }, "d"],
    });
    assert.ok(tree.kind === "split");
    assert.deepEqual(tree.sizes, [0.75, 0.25]);
  });
});

describe("gridRows", () => {
  it("puts the longer rows first while preserving reading order", () => {
    assert.deepEqual(gridRows(["a", "b", "c", "d", "e"]), [
      ["a", "b", "c"],
      ["d", "e"],
    ]);
  });

  it("distributes incomplete rows instead of leaving one oversized pane", () => {
    assert.deepEqual(gridRows([1, 2, 3, 4, 5, 6, 7]), [
      [1, 2, 3], [4, 5], [6, 7],
    ]);
    assert.deepEqual(gridRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), [
      [1, 2, 3, 4], [5, 6, 7], [8, 9, 10],
    ]);
  });

  it("keeps rows balanced and preserves every item without mutating the input", () => {
    for (let count = 1; count <= 128; count += 1) {
      const items = Object.freeze(Array.from({ length: count }, (_, index) => index));
      const rows = gridRows(items);
      const lengths = rows.map((row) => row.length);
      assert.deepEqual(rows.flat(), items);
      assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 1);
      assert.ok(lengths.every((length) => length > 0));
      assert.ok(Math.abs(rows.length - Math.max(...lengths)) <= 1);
      assert.deepEqual(lengths, [...lengths].sort((left, right) => right - left));
    }
  });

  it("has no rows for nothing", () => {
    assert.deepEqual(gridRows([]), []);
  });
});

describe("movePane", () => {
  const six = gridOf(SIX)!;

  it("swaps with the pane beside it", () => {
    assert.deepEqual(shape(movePane(six, "a", "right")), {
      column: [{ row: ["b", "a", "c"] }, { row: ["d", "e", "f"] }],
    });
  });

  it("enters the row below at the edge it arrives from", () => {
    assert.deepEqual(shape(movePane(six, "b", "down")), {
      column: [{ row: ["a", "c"] }, { row: ["b", "d", "e", "f"] }],
    });
  });

  it("enters the row above at its far edge", () => {
    assert.deepEqual(shape(movePane(six, "e", "up")), {
      column: [{ row: ["a", "b", "c", "e"] }, { row: ["d", "f"] }],
    });
  });

  // The outermost edge used to wrap the whole root in a new split, which handed
  // one pane half the screen for a single arrow press.
  for (const [pane, direction] of [
    ["a", "left"],
    ["b", "up"],
    ["e", "down"],
    ["f", "right"],
  ] as const) {
    it(`does nothing moving ${pane} ${direction} off the edge`, () => {
      assert.deepEqual(shape(movePane(six, pane, direction)), shape(six));
    });
  }

  it("never loses or duplicates a pane", () => {
    for (const direction of ["left", "right", "up", "down"] as const) {
      for (const pane of SIX) {
        assert.deepEqual(listPanes(movePane(six, pane, direction)).sort(), SIX);
      }
    }
  });
});

describe("splitPane", () => {
  it("keeps repeated same-way splits flat instead of nesting", () => {
    let tree: LayoutNode = { kind: "pane", id: "a" };
    tree = splitPane(tree, "a", "row", "b");
    tree = splitPane(tree, "b", "row", "c");
    assert.deepEqual(shape(tree), { row: ["a", "b", "c"] });
  });

  it("nests when the split runs the other way", () => {
    const tree = splitPane(
      splitPane({ kind: "pane", id: "a" }, "a", "row", "b"),
      "b",
      "column",
      "c",
    );
    assert.deepEqual(shape(tree), { row: ["a", { column: ["b", "c"] }] });
  });

  it("leaves sizes summing to one", () => {
    let tree: LayoutNode = { kind: "pane", id: "a" };
    tree = splitPane(tree, "a", "row", "b");
    tree = splitPane(tree, "b", "row", "c");
    assert.equal(tree.kind, "split");
    if (tree.kind !== "split") return;
    const total = tree.sizes.reduce((sum, size) => sum + size, 0);
    assert.ok(Math.abs(total - 1) < 1e-9, `sizes summed to ${total}`);
  });
});

describe("closePane", () => {
  it("collapses a split down to its last surviving child", () => {
    const tree = splitPane({ kind: "pane", id: "a" }, "a", "column", "b");
    assert.deepEqual(shape(closePane(tree, "b")), "a");
  });

  it("returns null once the last pane goes", () => {
    assert.equal(closePane({ kind: "pane", id: "a" }, "a"), null);
  });
});

describe("paneToward", () => {
  // a | b
  // -----
  //   c
  const tee: LayoutNode = {
    kind: "split",
    id: "outer",
    direction: "column",
    sizes: [0.5, 0.5],
    children: [
      { kind: "split", id: "top", direction: "row", sizes: [0.5, 0.5], children: [
        { kind: "pane", id: "a" },
        { kind: "pane", id: "b" },
      ] },
      { kind: "pane", id: "c" },
    ],
  };

  it("moves to the pane that way on screen", () => {
    assert.equal(paneToward(tee, "a", "right"), "b");
    assert.equal(paneToward(tee, "b", "left"), "a");
    assert.equal(paneToward(tee, "a", "down"), "c");
    assert.equal(paneToward(tee, "b", "down"), "c");
  });

  it("stops at the edge instead of wrapping", () => {
    assert.equal(paneToward(tee, "a", "left"), null);
    assert.equal(paneToward(tee, "a", "up"), null);
    assert.equal(paneToward(tee, "c", "down"), null);
  });

  it("goes up from a wide pane to the one sharing most of it", () => {
    // Top row split 0.3 / 0.7: from c, b covers more of what is above.
    const lopsided: LayoutNode = {
      ...tee,
      children: [
        { ...(tee.children[0] as Extract<LayoutNode, { kind: "split" }>), sizes: [0.3, 0.7] },
        { kind: "pane", id: "c" },
      ],
    } as LayoutNode;
    assert.equal(paneToward(lopsided, "c", "up"), "b");
  });

  it("follows geometry across nested splits, not reading order", () => {
    // a | b       a sits beside b and d alike, so going right takes the first
    //   | d       of them; from d, left reaches a across the nesting.
    const nested: LayoutNode = {
      kind: "split",
      id: "row",
      direction: "row",
      sizes: [0.5, 0.5],
      children: [
        { kind: "pane", id: "a" },
        { kind: "split", id: "col", direction: "column", sizes: [0.5, 0.5], children: [
          { kind: "pane", id: "b" },
          { kind: "pane", id: "d" },
        ] },
      ],
    };
    assert.equal(paneToward(nested, "d", "left"), "a");
    assert.equal(paneToward(nested, "b", "down"), "d");
    assert.equal(paneToward(nested, "a", "right"), "b");
    assert.equal(paneToward(gridOf(["x"]), "x", "right"), null);
    assert.equal(paneToward(nested, "missing", "right"), null);
  });

  it("measures panes from their split sizes", () => {
    const boxes = paneBoxes(gridOf(["a", "b"]));
    assert.deepEqual(boxes.get("a"), { left: 0, top: 0, right: 0.5, bottom: 1 });
    assert.deepEqual(boxes.get("b"), { left: 0.5, top: 0, right: 1, bottom: 1 });
  });
});

describe("balance", () => {
  it("evens out a split that has been dragged around", () => {
    const uneven: LayoutNode = {
      kind: "split",
      id: "s",
      direction: "row",
      children: [
        { kind: "pane", id: "a" },
        { kind: "pane", id: "b" },
        { kind: "pane", id: "c" },
      ],
      sizes: [0.7, 0.2, 0.1],
    };
    const evened = balance(uneven);
    assert.equal(evened.kind, "split");
    if (evened.kind !== "split") return;
    for (const size of evened.sizes) {
      assert.ok(Math.abs(size - 1 / 3) < 1e-9);
    }
  });
});
