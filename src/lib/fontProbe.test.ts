import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { availableChoices, hasFamily, type FontProbe } from "./fontProbe.ts";

/** A machine with these families, each a different width. */
function machine(installed: string[], options: { check?: "honest" | "always" | "none" } = {}): FontProbe {
  const widths: Record<string, number> = { monospace: 600, serif: 520 };
  installed.forEach((family, index) => {
    widths[family] = 610 + index * 7;
  });
  const first = (font: string) => {
    const families = font.replace(/^\d+px /, "").split(",").map((part) => part.trim().replace(/"/g, ""));
    return families.find((family) => family in widths) ?? "serif";
  };
  const mode = options.check ?? "honest";
  return {
    check:
      mode === "none"
        ? null
        : mode === "always"
          ? () => true
          : (font) => installed.includes(font.replace(/^\d+px /, "").replace(/"/g, "")),
    width: (font) => widths[first(font)]!,
  };
}

describe("hasFamily", () => {
  it("finds an installed family and not a missing one", () => {
    const probe = machine(["Cascadia Code"]);
    assert.equal(hasFamily("Cascadia Code", probe), true);
    assert.equal(hasFamily("Fira Code", probe), false);
  });

  it("does not take a check that says yes to everything at its word", () => {
    const probe = machine(["Consolas"], { check: "always" });
    assert.equal(hasFamily("Consolas", probe), true);
    assert.equal(hasFamily("Iosevka", probe), false);
  });

  it("measures alone where there is no check", () => {
    const probe = machine(["Hack"], { check: "none" });
    assert.equal(hasFamily("Hack", probe), true);
    assert.equal(hasFamily("Fira Code", probe), false);
  });

  it("finds a face as wide as the default monospace by the serif reading", () => {
    const probe: FontProbe = {
      check: null,
      width: (font) => (font.includes('"Consolas"') || font.endsWith("monospace") ? 600 : 520),
    };
    assert.equal(hasFamily("Consolas", probe), true);
  });

  it("trusts the check when nothing can measure", () => {
    assert.equal(hasFamily("Hack", { check: () => true, width: () => null }), true);
    assert.equal(hasFamily("Hack", { check: null, width: () => null }), false);
  });
});

describe("availableChoices", () => {
  it("lists the bundled font and those with any face installed, in order", () => {
    const ids = availableChoices(machine(["CaskaydiaCove Nerd Font", "Consolas"])).map((choice) => choice.id);
    assert.deepEqual(ids, ["cascadia-code", "jetbrains-mono", "consolas"]);
  });
});
