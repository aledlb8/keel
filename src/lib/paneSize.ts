/**
 * How big a pane's terminal would be, from the box the layout gives it.
 *
 * A process is started before any window draws it, so it needs a size before
 * an xterm can say. The canvas measures every deck's boxes whether or not they
 * are on screen; this turns a box into columns and rows with the terminal
 * font's cell, near enough that an agent started on a hidden deck draws at
 * almost its real width. The first window to draw it resizes it exactly.
 */

/** The pane's header and the terminal's inset, which the grid does not get. */
const HEADER = 30;
const INSET = 20;

const hints = new Map<string, { cols: number; rows: number }>();
let cell: { width: number; height: number } | null = null;
/** The terminals' font, as the preferences set it. `family` empty: the default. */
let font = { family: "", size: 15, lineHeight: 1 };

/** The terminals' font changed: measure the next box with the new cell. */
export function setPaneFont(family: string, size: number, lineHeight: number): void {
  if (family === font.family && size === font.size && lineHeight === font.lineHeight) return;
  font = { family, size, lineHeight };
  cell = null;
}

function cellSize(): { width: number; height: number } {
  if (cell) return cell;
  const { size, lineHeight } = font;
  const fallback = { width: size * 0.6, height: size * 1.2 * lineHeight };
  if (typeof document === "undefined") return fallback;
  const context = document.createElement("canvas").getContext("2d");
  const family =
    font.family ||
    getComputedStyle(document.documentElement).getPropertyValue("--keel-font-term").trim();
  if (!context || !family) return fallback;
  context.font = `${size}px ${family}`;
  const metrics = context.measureText("W");
  const height = metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
  cell = {
    width: metrics.width || fallback.width,
    height:
      Number.isFinite(height) && height > 0 ? Math.ceil(height * lineHeight) : fallback.height,
  };
  return cell;
}

export function notePaneBox(paneId: string, width: number, height: number): void {
  if (width <= 0 || height <= 0) return;
  const { width: cellWidth, height: cellHeight } = cellSize();
  hints.set(paneId, {
    cols: Math.max(20, Math.floor((width - INSET) / cellWidth)),
    rows: Math.max(5, Math.floor((height - HEADER - INSET) / cellHeight)),
  });
}

/** Columns and rows for a pane about to start, or a sensible default. */
export function paneSizeHint(paneId: string): { cols: number; rows: number } {
  return hints.get(paneId) ?? { cols: 100, rows: 30 };
}
