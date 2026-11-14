import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FileSearch,
  indexFile,
  indexFiles,
  narrows,
  rankFiles,
  scoreFile,
  searchesFiles,
} from "./fileRank.ts";

const FILES = indexFiles([
  "src/state/store.ts",
  "src/store-helpers/index.ts",
  "src/lib/restore.ts",
  "src/components/Island.tsx",
  "src/lib/island.ts",
  "src/lib/island.test.ts",
  "docs/screens.md",
  "src/ScreenApp.tsx",
  "src/lib/screens.ts",
  "src-tauri/src/workspace.rs",
  "src/lib/workspace.ts",
  "README.md",
]);

function ranked(query: string, boosts = {}): string[] {
  return rankFiles(FILES, query, boosts).map((match) => match.rel);
}

describe("rankFiles", () => {
  it("puts the file called that before files with it in their path", () => {
    const order = ranked("store");
    assert.equal(order[0], "src/state/store.ts");
    assert.ok(order.indexOf("src/store-helpers/index.ts") > 0);
  });

  it("prefers a name that starts with the letters over one that merely holds them", () => {
    const order = ranked("store");
    assert.ok(order.indexOf("src/state/store.ts") < order.indexOf("src/lib/restore.ts"));
  });

  it("finds letters that start words, across a camel-cased name", () => {
    assert.equal(ranked("sa")[0], "src/ScreenApp.tsx");
    assert.equal(ranked("scrapp")[0], "src/ScreenApp.tsx");
  });

  it("matches each word separately, path and name alike", () => {
    assert.equal(ranked("state store")[0], "src/state/store.ts");
    assert.equal(ranked("tauri workspace")[0], "src-tauri/src/workspace.rs");
    assert.deepEqual(ranked("state nothing"), []);
  });

  it("follows a folder typed with either slash", () => {
    assert.equal(ranked("lib/island")[0], "src/lib/island.ts");
    assert.equal(ranked("lib\\island")[0], "src/lib/island.ts");
  });

  it("lifts what you are working on over an equal match, not over a better one", () => {
    const now = 1_000_000;
    const changed = new Set(["src/lib/island.test.ts"]);
    // island.ts and island.test.ts tie on the name; the changed one rises.
    assert.equal(ranked("island.t", { changed })[0], "src/lib/island.test.ts");
    const touched = (rel: string) => (rel === "src/lib/restore.ts" ? now - 1000 : 0);
    // A recent file that only holds the letters stays under the file named them.
    assert.equal(
      ranked("store", { touchedAt: touched, recentMs: 300_000, now })[0],
      "src/state/store.ts",
    );
    // A touch long ago counts for nothing.
    const stale = (rel: string) => (rel === "src/lib/island.test.ts" ? now - 400_000 : 0);
    assert.equal(
      ranked("island.t", { touchedAt: stale, recentMs: 300_000, now })[0],
      "src/lib/island.ts",
    );
  });

  it("needs two letters, and matches nothing that is not there", () => {
    assert.equal(searchesFiles("s"), false);
    assert.equal(searchesFiles(" s t "), true);
    assert.deepEqual(ranked("s"), []);
    assert.deepEqual(ranked("zzq"), []);
  });

  it("names the file and its folder separately", () => {
    const [first] = rankFiles(FILES, "readme");
    assert.deepEqual(
      first && { name: first.name, folder: first.folder },
      { name: "README.md", folder: "" },
    );
    const [nested] = rankFiles(FILES, "workspace.rs");
    assert.equal(nested?.folder, "src-tauri/src");
  });

  it("stops at the limit", () => {
    assert.equal(rankFiles(FILES, "src", {}, 3).length, 3);
  });
});

describe("narrows", () => {
  it("knows when more typing can only find fewer files", () => {
    assert.equal(narrows(["st"], ["sto"]), true);
    assert.equal(narrows(["st"], ["st", "x"]), true);
    assert.equal(narrows(["state", "st"], ["state", "store"]), true);
    assert.equal(narrows(["sto"], ["st"]), false);
    assert.equal(narrows(["state", "st"], ["stat", "st"]), false);
    assert.equal(narrows([], ["st"]), false);
  });
});

describe("FileSearch", () => {
  it("ranks the same as a fresh search while you type, backspace and retype", () => {
    const search = new FileSearch(FILES);
    for (const query of ["sc", "scr", "scre", "scr", "scra", "lib i", "lib is", "is", "isl"]) {
      assert.deepEqual(
        search.rank(query).map((match) => match.rel),
        ranked(query),
        query,
      );
    }
    assert.deepEqual(search.rank("x"), []);
  });
});

describe("scoreFile", () => {
  it("ranks a whole word over scattered letters", () => {
    const file = indexFile("src/components/Island.tsx");
    const whole = scoreFile(file, "island")!;
    const scattered = scoreFile(file, "ilnd")!;
    assert.ok(whole > scattered);
  });

  it("is case-blind", () => {
    const file = indexFile("src/ScreenApp.tsx");
    assert.equal(scoreFile(file, "SCREENAPP"), scoreFile(file, "screenapp"));
  });
});
