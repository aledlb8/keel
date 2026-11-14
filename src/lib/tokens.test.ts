import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { EASE_FOLD, KEEL_AGENT_FALLBACK, agentAccent } from "./tokens.ts";

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");

function declared(name: string): string {
  const match = new RegExp(`^\\s*${name}:\\s*([^;]+);`, "m").exec(css);
  assert.ok(match, `${name} is declared in index.css`);
  return match[1]!.replace(/\s+/g, " ").trim();
}

describe("agentAccent", () => {
  it("keeps a catalogue colour", () => {
    assert.equal(agentAccent("#d97757"), "#d97757");
    assert.equal(agentAccent("  #d97757 "), "#d97757");
  });

  it("falls back to the token for a missing or blank colour", () => {
    assert.equal(agentAccent(undefined), KEEL_AGENT_FALLBACK);
    assert.equal(agentAccent(null), KEEL_AGENT_FALLBACK);
    assert.equal(agentAccent(""), KEEL_AGENT_FALLBACK);
    assert.equal(agentAccent("   "), KEEL_AGENT_FALLBACK);
  });
});

describe("tokens mirrored for script", () => {
  it("EASE_FOLD is the CSS fold curve", () => {
    assert.equal(declared("--keel-ease-fold"), EASE_FOLD);
  });
});
