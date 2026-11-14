import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { contrast, luminance, over, parseColor, type Rgb } from "./contrast.ts";

describe("contrast arithmetic", () => {
  it("reads the colour forms the tokens use", () => {
    assert.deepEqual(parseColor("#808080"), { rgb: [128, 128, 128], alpha: 1 });
    assert.deepEqual(parseColor("#fff"), { rgb: [255, 255, 255], alpha: 1 });
    assert.deepEqual(parseColor("rgba(255, 255, 255, 0.45)"), {
      rgb: [255, 255, 255],
      alpha: 0.45,
    });
    assert.throws(() => parseColor("var(--keel-text)"));
  });

  it("matches WCAG's reference points", () => {
    assert.equal(contrast([0, 0, 0], [255, 255, 255]), 21);
    assert.equal(contrast([119, 119, 119], [119, 119, 119]), 1);
    // #767676 on white is the classic "just passes AA" grey.
    assert.ok(Math.abs(contrast([118, 118, 118], [255, 255, 255]) - 4.54) < 0.01);
  });

  it("blends a translucent colour over its ground", () => {
    assert.deepEqual(over(parseColor("rgba(255, 255, 255, 0.5)"), [0, 0, 0]), [127.5, 127.5, 127.5]);
  });
});

/*
 * The palette, held to the numbers its comments promise. Tokens are read out
 * of index.css itself, so these fail the moment someone nudges a grey under
 * the line rather than when a user squints at it.
 */
const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");

/** A token's value as `:root` declares it (its first declaration), with `var()` followed. */
function token(name: string): string {
  const match = new RegExp(`^\\s*${name}:\\s*([^;]+);`, "m").exec(css);
  assert.ok(match, `${name} is declared in index.css`);
  const value = match[1]!.trim();
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  return ref ? token(ref[1]!) : value;
}

function solid(name: string): Rgb {
  const colour = parseColor(token(name));
  assert.equal(colour.alpha, 1, `${name} is opaque`);
  return colour.rgb;
}

function veil(name: string, ground: Rgb): Rgb {
  return over(parseColor(token(name)), ground);
}

const AA = 4.5;
const NON_TEXT = 3;

const voidGround = solid("--keel-void");
const slab = solid("--keel-term-solid");
const chrome = solid("--keel-chrome");
const strong = solid("--keel-chrome-strong");
const GROUNDS: Record<string, Rgb> = {
  void: voidGround,
  "term-solid": slab,
  chrome,
  "chrome-strong": strong,
};

describe("the focus ring", () => {
  for (const [name, ground] of Object.entries(GROUNDS)) {
    it(`shows at 3:1 or better on ${name}`, () => {
      assert.ok(contrast(veil("--keel-focus", ground), ground) >= NON_TEXT);
    });
  }

  it("still shows drawn inside the brightest veil (a lit menu row, the island)", () => {
    const lit = veil("--keel-veil-3", strong);
    assert.ok(contrast(veil("--keel-focus", lit), lit) >= NON_TEXT);
  });
});

describe("faint text", () => {
  const faint = solid("--keel-text-faint");
  const raised = solid("--keel-text-faint-raised");
  const dim = solid("--keel-text-dim");

  it("clears AA on the chrome and on a terminal slab", () => {
    assert.ok(contrast(faint, chrome) >= AA);
    assert.ok(contrast(faint, slab) >= AA);
  });

  it("is lifted to clear AA on menus and dialogs, still a step under dim", () => {
    assert.ok(contrast(faint, strong) < AA, "the lift is still needed");
    assert.ok(contrast(raised, strong) >= AA);
    assert.ok(luminance(raised) < luminance(dim));
  });

  it("borrows dim on a lit row, where dim clears AA", () => {
    // A selected dock row, the island at rest, a lit menu row, the island
    // while it says something.
    for (const ground of [
      veil("--keel-veil-2", chrome),
      veil("--keel-veil-2", strong),
      veil("--keel-veil-3", strong),
      veil("--keel-veil-3", chrome),
    ]) {
      assert.ok(contrast(dim, ground) >= AA);
    }
  });

  it("leaves an unfocused pane's header icons readable at 75%", () => {
    // PaneHeader and EditorPane draw them at opacity-75 on the slab.
    const icon = over({ rgb: faint, alpha: 0.75 }, slab);
    assert.ok(contrast(icon, slab) >= NON_TEXT);
  });
});

describe("the terminal palette", () => {
  const black = solid("--keel-ansi-black");
  const brightBlack = solid("--keel-ansi-bright-black");
  const white = solid("--keel-ansi-white");
  const text = solid("--keel-term-fg");

  it("puts bright-black, the CLIs' hint grey, at AA on the slab and on a black bar", () => {
    assert.ok(contrast(brightBlack, slab) >= AA);
    assert.ok(contrast(brightBlack, black) >= AA);
  });

  it("keeps bright-black clearly dimmer than white and plain text", () => {
    assert.ok(contrast(white, brightBlack) >= 2);
    assert.ok(contrast(text, brightBlack) >= 2.5);
  });

  it("makes black a visible block that is still unreadable as text", () => {
    const step = contrast(black, slab);
    assert.ok(luminance(black) > luminance(slab), "black sits above the slab");
    assert.ok(step >= contrast(slab, voidGround), "at least the slab's own lift");
    assert.ok(step < 1.5, "never a readable grey");
  });

  it("keeps editor comments (bright-black) at AA on the active line", () => {
    const activeLine = over(parseColor("rgba(255, 255, 255, 0.03)"), slab);
    assert.ok(contrast(brightBlack, activeLine) >= AA);
  });
});
