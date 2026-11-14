import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { toast } from "sonner";

import { ask, setAsker } from "./ask.ts";

function withConfirm(confirm: ((text: string) => unknown) | undefined) {
  Object.assign(globalThis, { window: confirm ? { confirm } : {} });
}

/** What the toasts said since `from`. */
function toastsSince(from: number): string[] {
  return toast
    .getHistory()
    .slice(from)
    .map((item) => ("title" in item ? String(item.title) : ""));
}

describe("ask", () => {
  beforeEach(() => mock.method(console, "error", () => {}));
  afterEach(() => {
    setAsker(null);
    mock.restoreAll();
  });

  it("uses the mounted dialog and its answer", async () => {
    let asked = "";
    setAsker(async (message) => {
      asked = message;
      return false;
    });
    withConfirm(() => true);
    assert.equal(await ask("Discard?"), false);
    assert.equal(asked, "Discard?");
  });

  it("never reads a pending promise as yes", async () => {
    // Tauri's dialog plugin makes window.confirm async; when it is not
    // allowed the promise rejects. That must be a no, not a truthy object.
    withConfirm(() => Promise.reject(new Error("dialog.confirm not allowed")));
    assert.equal(await ask("Discard?"), false);
    withConfirm(() => Promise.resolve(true));
    assert.equal(await ask("Discard?"), true);
  });

  it("says no when there is nothing to ask with", async () => {
    withConfirm(undefined);
    assert.equal(await ask("Discard?"), false);
  });

  it("says so out loud when no dialog could ask", async () => {
    // What a window without the dialog got: the plugin's confirm, refused.
    const before = toast.getHistory().length;
    withConfirm(() => Promise.reject(new Error("dialog.confirm not allowed")));
    assert.equal(await ask("Closing it stops what is running.", { title: "Close?" }), false);
    withConfirm(undefined);
    assert.equal(await ask("Discard?"), false);
    assert.deepEqual(toastsSince(before), [
      "Couldn't ask first, so nothing changed",
      "Couldn't ask first, so nothing changed",
    ]);
  });

  it("stays quiet when someone was asked", async () => {
    const before = toast.getHistory().length;
    withConfirm(() => false);
    assert.equal(await ask("Discard?"), false);
    setAsker(async () => false);
    assert.equal(await ask("Discard?"), false);
    assert.deepEqual(toastsSince(before), []);
  });
});

describe("every window can ask", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("mounts the dialog in each window main.tsx renders", () => {
    // A screen once had none, and could not close a busy pane: the question
    // went to a fallback Keel may not call, which answered no.
    const main = read("../main.tsx");
    const windows = [...main.matchAll(/^import (\w*App) from "\.\/(\w+)";$/gm)];
    assert.deepEqual(windows.map((found) => found[1]).sort(), ["App", "BoardApp", "ScreenApp"]);
    for (const [, name, file] of windows) {
      assert.ok(main.includes(`<${name}`), `main.tsx renders ${name}`);
      assert.ok(read(`../${file}.tsx`).includes("<AskHost />"), `${name} mounts <AskHost />`);
    }
  });
});
