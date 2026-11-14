import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TIP_OPEN_DELAY, TIP_SKIP_WINDOW, focusWantsTip, tipDelay } from "./tips.ts";

describe("tipDelay", () => {
  it("waits the full delay for a first tip", () => {
    assert.equal(tipDelay(false, 0, 10_000), TIP_OPEN_DELAY);
  });

  it("shows at once while another tip is up", () => {
    assert.equal(tipDelay(true, 0, 10_000), 0);
  });

  it("shows at once right after one closed, so walking a toolbar is quick", () => {
    assert.equal(tipDelay(false, 10_000, 10_000 + TIP_SKIP_WINDOW - 1), 0);
  });

  it("waits again once the moment has passed", () => {
    assert.equal(tipDelay(false, 10_000, 10_000 + TIP_SKIP_WINDOW), TIP_OPEN_DELAY);
  });
});

describe("focusWantsTip", () => {
  it("shows for keyboard focus", () => {
    assert.equal(focusWantsTip(true, false), true);
  });

  it("never shows for focus a click caused", () => {
    // A click into a text field matches :focus-visible, but the click is what
    // puts tips away.
    assert.equal(focusWantsTip(true, true), false);
    assert.equal(focusWantsTip(false, true), false);
  });

  it("never shows where the platform draws no focus ring", () => {
    assert.equal(focusWantsTip(false, false), false);
  });
});
