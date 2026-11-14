import assert from "node:assert/strict";
import { beforeEach, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import { confirmUnsaved } from "./closeGuard.ts";
import { fileTabId, useWorkspace } from "../state/workspace.ts";

const state = useWorkspace.getState;
const contents = { text: "hello", size: 5, binary: false, truncated: false, mtimeMs: 1 };
let asked: string[] = [];
let answer = false;

beforeEach(() => {
  asked = [];
  answer = false;
  Object.assign(globalThis, {
    window: {
      confirm: (text: string) => {
        asked.push(text);
        return answer;
      },
    },
  });
  state().setRoot(null);
  mockIPC((cmd) => (cmd === "workspace_read" ? contents : cmd === "git_status" ? null : []));
});

it("asks before quitting over unsaved edits in a project you are not looking at", async () => {
  state().setRoot("project-a");
  await state().openFile("a.ts");
  state().setBuffer(fileTabId("a.ts"), "unsaved");
  state().setRoot("project-b");

  assert.equal(await confirmUnsaved("Quit"), false);
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /a\.ts/);
  answer = true;
  assert.equal(await confirmUnsaved("Quit"), true);
});

it("quits without asking when nothing anywhere is unsaved", async () => {
  state().setRoot("project-a");
  await state().openFile("a.ts");
  state().setRoot("project-b");
  assert.equal(await confirmUnsaved("Quit"), true);
  assert.deepEqual(asked, []);
});
