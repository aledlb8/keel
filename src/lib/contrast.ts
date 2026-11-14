/**
 * WCAG 2 contrast arithmetic.
 *
 * The palette's greys are chosen by measurement, not by eye (see the token
 * comments in `index.css`), and `contrast.test.ts` reads the tokens out of
 * that file and holds them to the numbers, so a later tweak that sinks a
 * grey under AA fails a test instead of shipping.
 */

export type Rgb = readonly [number, number, number];

export interface Rgba {
  rgb: Rgb;
  alpha: number;
}

/** `#rgb`, `#rrggbb`, `rgb(r, g, b)` or `rgba(r, g, b, a)`. */
export function parseColor(text: string): Rgba {
  const value = text.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value);
  if (hex) {
    const digits =
      hex[1]!.length === 3
        ? [...hex[1]!].map((digit) => digit + digit).join("")
        : hex[1]!;
    const channel = (at: number) => Number.parseInt(digits.slice(at, at + 2), 16);
    return { rgb: [channel(0), channel(2), channel(4)], alpha: 1 };
  }
  const fn = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(value);
  if (fn) {
    return {
      rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])],
      alpha: fn[4] === undefined ? 1 : Number(fn[4]),
    };
  }
  throw new Error(`Not a colour this parser reads: ${text}`);
}

/** `color` painted over an opaque `ground`, blended the way a browser does it. */
export function over(color: Rgba, ground: Rgb): Rgb {
  const mix = (index: 0 | 1 | 2) =>
    color.rgb[index] * color.alpha + ground[index] * (1 - color.alpha);
  return [mix(0), mix(1), mix(2)];
}

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG contrast ratio between two opaque colours, 1 to 21. */
export function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}
