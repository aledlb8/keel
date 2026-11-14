import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { dialogFace, phonePaired } from "./assistantDialog.ts";

const none = { tokenSet: false, owner: null, pairingCode: null };
const pairing = { tokenSet: true, owner: null, pairingCode: "123456" };
const paired = { tokenSet: true, owner: "Ale", pairingCode: null };

describe("dialogFace", () => {
  it("opens on the chat, which works without a phone", () => {
    assert.equal(dialogFace(none, null), "chat");
    assert.equal(dialogFace({ ...pairing, pairingCode: null }, null), "chat");
    assert.equal(dialogFace(null, null), "loading");
  });

  it("shows setup when asked for, or while a pairing code waits", () => {
    assert.equal(dialogFace(none, true), "setup");
    assert.equal(dialogFace(pairing, null), "setup");
    assert.equal(dialogFace(pairing, false), "chat", "back to the chat mid-pairing");
  });

  it("is always the chat once a phone is paired", () => {
    assert.equal(dialogFace(paired, true), "chat");
    assert.equal(phonePaired(paired), true);
    assert.equal(phonePaired(pairing), false);
    assert.equal(phonePaired(null), false);
  });
});
