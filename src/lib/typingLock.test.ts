import assert from "node:assert/strict";
import { it } from "node:test";

import { typingFor, withTypingLock } from "./typingLock.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("two typers reaching one pane at once take turns, paste to Enter", async () => {
  const pane: string[] = [];
  // Each types the way terminalType does: paste, a pause, then Enter.
  const type = (text: string, submit = true) =>
    withTypingLock("p", { submit }, async () => {
      pane.push(text);
      await pause(20);
      if (submit) pane.push("\r");
      return text;
    });
  const [first, second, other] = await Promise.all([
    type("queued follow-up"),
    type("from Telegram"),
    withTypingLock("q", { submit: true }, async () => "another pane"),
  ]);
  assert.deepEqual(pane, ["queued follow-up", "\r", "from Telegram", "\r"]);
  assert.deepEqual([first, second, other], ["queued follow-up", "from Telegram", "another pane"]);
});

it("says who holds a pane, and lets go even when the typer fails", async () => {
  assert.equal(typingFor("p"), null);
  await assert.rejects(
    withTypingLock("p", { submit: false }, async () => {
      assert.deepEqual(typingFor("p"), { submit: false });
      throw new Error("terminal gone");
    }),
  );
  assert.equal(typingFor("p"), null);
  assert.equal(await withTypingLock("p", { submit: true }, async () => typingFor("p")?.submit), true);
});
