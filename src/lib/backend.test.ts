import assert from "node:assert/strict";
import { it } from "node:test";

import { nextTrailCall } from "./backend.ts";

it("numbers trail calls so a later one always counts as later", () => {
  const first = nextTrailCall(1_000);
  const second = nextTrailCall(1_000);
  const third = nextTrailCall(900);
  assert.ok(second > first, "two calls in the same millisecond");
  assert.ok(third > second, "the clock stepping back");
  // A window that reloads starts again from the clock, past what it sent before.
  assert.ok(nextTrailCall(Date.now()) > third);
});
