import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readClipboardPaste, type ClipboardSource } from "./clipboardPaste.ts";

/** A clipboard holding these entries, each a map of type to contents. */
function clipboard(
  entries: Record<string, string | Uint8Array<ArrayBuffer>>[],
  text = "",
): ClipboardSource {
  return {
    read: async () =>
      entries.map((entry) => ({
        types: Object.keys(entry),
        getType: async (type: string) => {
          const value = entry[type];
          if (value === undefined) throw new Error(`no ${type}`);
          return new Blob([value], { type });
        },
      })),
    readText: async () => text,
  };
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("readClipboardPaste", () => {
  it("takes the image when the clipboard holds only a screenshot", async () => {
    // What the menu's Paste used to ignore, and Ctrl+V pasted as a path.
    const got = await readClipboardPaste(clipboard([{ "image/png": PNG }]));
    assert.ok(got && "files" in got);
    assert.equal(got.files.length, 1);
    assert.equal(got.files[0]?.type, "image/png");
    assert.equal(got.files[0]?.name, "image.png");
    assert.deepEqual(new Uint8Array(await got.files[0]!.arrayBuffer()), PNG);
  });

  it("takes the text first, as Ctrl+V does", async () => {
    const got = await readClipboardPaste(
      clipboard([{ "text/plain": "npm test", "image/png": PNG }]),
    );
    assert.deepEqual(got, { text: "npm test" });
  });

  it("leaves what no agent reads, and an empty clipboard, alone", async () => {
    assert.equal(await readClipboardPaste(clipboard([{ "text/html": "<b>x</b>" }])), null);
    assert.equal(await readClipboardPaste(clipboard([])), null);
  });

  it("falls back to the text where the full read is refused or missing", async () => {
    const refused: ClipboardSource = {
      read: async () => {
        throw new Error("NotAllowedError");
      },
      readText: async () => "ls",
    };
    assert.deepEqual(await readClipboardPaste(refused), { text: "ls" });
    assert.deepEqual(await readClipboardPaste({ readText: async () => "pwd" }), { text: "pwd" });
    assert.equal(
      await readClipboardPaste({
        readText: async () => {
          throw new Error("denied");
        },
      }),
      null,
    );
  });
});
