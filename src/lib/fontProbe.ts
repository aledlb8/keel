/**
 * Which of the offered terminal fonts this machine actually has.
 *
 * Two readings, because neither is enough alone. `document.fonts.check` is the
 * platform's answer, and in Chromium (WebView2) it is false for a family the
 * system does not have. By the letter of the spec, though, it may say yes to
 * any family that needs no download — which is every missing one — so a yes
 * is confirmed by measuring: a sample set in the family, falling back to a
 * generic, against the generic alone, for two generics of different widths.
 * A missing family measures exactly like its fallback both times.
 *
 * The answers are kept for the session, and asked again whenever the
 * preferences open (`forgetFonts`), so a font installed meanwhile turns up.
 */

import { FONT_CHOICES, type FontChoice } from "./settings.ts";

export interface FontProbe {
  /** `document.fonts.check`, or null where there is none. */
  check: ((font: string) => boolean) | null;
  /** How wide the sample is set in `font`, or null where nothing can measure. */
  width: (font: string) => number | null;
}

/** Wide and narrow letters both, so a different face cannot measure the same by luck. */
export const FONT_SAMPLE = "mmmmmmmmmmlli10OO@#WW";
const GENERICS = ["monospace", "serif"] as const;

export function hasFamily(family: string, probe: FontProbe): boolean {
  const quoted = `"${family.replace(/["\\]/g, "")}"`;
  let checked = false;
  try {
    if (probe.check) {
      if (!probe.check(`16px ${quoted}`)) return false;
      checked = true;
    }
  } catch {
    // An unreadable font string: measuring decides.
  }
  let measured = false;
  for (const generic of GENERICS) {
    const own = probe.width(`72px ${quoted}, ${generic}`);
    const fallback = probe.width(`72px ${generic}`);
    if (own === null || fallback === null) continue;
    measured = true;
    if (Math.abs(own - fallback) > 0.01) return true;
  }
  // Nothing could measure: a yes from the check is all there is.
  return !measured && checked;
}

/** The choices this machine can show: the bundled one, and any with a face installed. */
export function availableChoices(probe: FontProbe): FontChoice[] {
  return FONT_CHOICES.filter(
    (choice) => choice.bundled || choice.families.some((family) => hasFamily(family, probe)),
  );
}

let probe: FontProbe | null | undefined;
const known = new Map<string, boolean>();

function browserProbe(): FontProbe | null {
  if (typeof document === "undefined") return null;
  const context = document.createElement("canvas").getContext("2d");
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  return {
    check: fonts && typeof fonts.check === "function" ? (font) => fonts.check(font) : null,
    width: (font) => {
      if (!context) return null;
      context.font = font;
      return context.measureText(FONT_SAMPLE).width;
    },
  };
}

/** Whether this machine has a font family installed. Remembered until `forgetFonts`. */
export function familyInstalled(family: string): boolean {
  const cached = known.get(family);
  if (cached !== undefined) return cached;
  if (probe === undefined) probe = browserProbe();
  const answer = probe ? hasFamily(family, probe) : false;
  known.set(family, answer);
  return answer;
}

/** Whether a choice can be shown here. */
export function choiceInstalled(choice: FontChoice): boolean {
  return Boolean(choice.bundled) || choice.families.some(familyInstalled);
}

/** The offered fonts this machine has, in the order they are offered. */
export function installedChoices(): FontChoice[] {
  return FONT_CHOICES.filter(choiceInstalled);
}

/** Ask again next time: a font may have been installed or removed. */
export function forgetFonts(): void {
  known.clear();
}
