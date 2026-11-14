import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dropEffectFor,
  dropLabel,
  dropOfferOf,
  parsePathDrag,
  PATH_DRAG_TYPE,
  sameOffer,
} from "./pathDrag.ts";

describe("parsePathDrag", () => {
  it("reads the absolute paths a drag carries", () => {
    assert.deepEqual(parsePathDrag(JSON.stringify(["C:\\code\\a.ts", "/home/dev/b.ts"])), [
      "C:\\code\\a.ts",
      "/home/dev/b.ts",
    ]);
  });

  it("refuses anything that is not a list of absolute paths", () => {
    assert.deepEqual(parsePathDrag(""), []);
    assert.deepEqual(parsePathDrag("not json"), []);
    assert.deepEqual(parsePathDrag(JSON.stringify({ path: "C:\\a" })), []);
    assert.deepEqual(parsePathDrag(JSON.stringify(["src/a.ts", 3, null, "C:\\ok.ts", "C:\\x\u001b"])), [
      "C:\\ok.ts",
    ]);
  });

  it("caps a runaway list", () => {
    const many = Array.from({ length: 500 }, (_, index) => `/x/${index}.ts`);
    assert.equal(parsePathDrag(JSON.stringify(many)).length, 200);
  });
});

describe("dropOfferOf", () => {
  it("takes Keel's own file drags", () => {
    assert.deepEqual(dropOfferOf(["application/x-keel-file", PATH_DRAG_TYPE], []), {
      kind: "paths",
      count: null,
    });
  });

  it("counts images among files from outside", () => {
    assert.deepEqual(
      dropOfferOf(
        ["Files"],
        [
          { kind: "file", type: "image/png" },
          { kind: "file", type: "application/pdf" },
          { kind: "file", type: "image/jpeg" },
          { kind: "string", type: "text/uri-list" },
        ],
      ),
      { kind: "files", images: 2, others: 1 },
    );
  });

  it("leaves every other drag alone", () => {
    assert.equal(dropOfferOf(["text/keel-sidebar"], []), null);
    assert.equal(dropOfferOf(["application/x-keel-change"], []), null);
    assert.equal(dropOfferOf(["text/keel-pane"], []), null);
    assert.equal(dropOfferOf(["text/plain", "text/html"], []), null);
  });

  it("compares offers by what they say", () => {
    assert.equal(sameOffer({ kind: "paths", count: 2 }, { kind: "paths", count: 2 }), true);
    assert.equal(sameOffer({ kind: "paths", count: 2 }, { kind: "paths", count: 3 }), false);
    assert.equal(sameOffer(null, { kind: "paths", count: null }), false);
  });
});

describe("dropLabel", () => {
  it("says what a drop will type", () => {
    assert.equal(dropLabel({ kind: "paths", count: null }), "Insert path");
    assert.equal(dropLabel({ kind: "paths", count: 1 }), "Insert path");
    assert.equal(dropLabel({ kind: "paths", count: 3 }), "Insert 3 paths");
    assert.equal(dropLabel({ kind: "files", images: 1, others: 0 }), "Insert image path");
    assert.equal(dropLabel({ kind: "files", images: 2, others: 1 }), "Insert 2 image paths");
    assert.equal(
      dropLabel({ kind: "files", images: 0, others: 2 }),
      "Only images can come in from outside Keel",
    );
  });
});

describe("dropEffectFor", () => {
  it("copies when it may, and moves when that is all a drag allows", () => {
    assert.equal(dropEffectFor("all"), "copy");
    assert.equal(dropEffectFor("copyMove"), "copy");
    assert.equal(dropEffectFor("uninitialized"), "copy");
    assert.equal(dropEffectFor("move"), "move");
    assert.equal(dropEffectFor("linkMove"), "move");
    assert.equal(dropEffectFor("link"), "link");
  });
});
