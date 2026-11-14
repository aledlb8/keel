/**
 * Files carried in a drag, from the file tree or the git changes list to a
 * terminal pane, which types their paths at the prompt.
 *
 * The drag gets a type of its own, holding absolute paths. Nothing that takes
 * text — the editor, an input — mistakes it for something to insert, and a pane
 * can tell it from a tab, a deck or a sidebar row and leave those alone.
 */

import { isImageType } from "./terminalLinks.ts";

export const PATH_DRAG_TYPE = "application/x-keel-paths";

/** Paths in one drag; more is a mistake, not a drag. */
const MAX_PATHS = 200;

/**
 * What this window is dragging, so a pane can say how many paths it will type.
 * A drag that started in another window is not known here, and that is fine:
 * the count is only for the label.
 */
let carried: number | null = null;

/** Put paths on a drag that is starting. */
export function setPathDrag(data: DataTransfer, paths: readonly string[]) {
  if (paths.length === 0) return;
  data.setData(PATH_DRAG_TYPE, JSON.stringify(paths.slice(0, MAX_PATHS)));
  carried = Math.min(paths.length, MAX_PATHS);
  window.addEventListener("dragend", () => (carried = null), { once: true, capture: true });
}

/** The paths a drag carries; nothing that is not a list of absolute paths. */
export function parsePathDrag(raw: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .filter((item) => /^(?:[A-Za-z]:[\\/]|\/)/.test(item) && !/[\u0000-\u001f]/.test(item))
    .slice(0, MAX_PATHS);
}

export function readPathDrag(data: DataTransfer): string[] {
  return parsePathDrag(data.getData(PATH_DRAG_TYPE));
}

/** What a drag over a pane offers to type. */
export type DropOffer =
  | { kind: "paths"; count: number | null }
  | { kind: "files"; images: number; others: number };

/**
 * Read from a drag in flight, when only its types and the kinds of its files
 * can be seen. `null` for every drag a pane leaves alone.
 */
export function dropOfferOf(
  types: readonly string[],
  files: readonly { kind: string; type: string }[],
): DropOffer | null {
  if (types.includes(PATH_DRAG_TYPE)) return { kind: "paths", count: carried };
  if (!types.includes("Files")) return null;
  let images = 0;
  let others = 0;
  for (const item of files) {
    if (item.kind !== "file") continue;
    if (isImageType(item.type)) images += 1;
    else others += 1;
  }
  return { kind: "files", images, others };
}

export function sameOffer(a: DropOffer | null, b: DropOffer | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The words on the drop target. */
export function dropLabel(offer: DropOffer): string {
  if (offer.kind === "paths") {
    return offer.count !== null && offer.count > 1 ? `Insert ${offer.count} paths` : "Insert path";
  }
  if (offer.images > 1) return `Insert ${offer.images} image paths`;
  if (offer.images === 1) return "Insert image path";
  if (offer.others > 0) return "Only images can come in from outside Keel";
  return "Insert path";
}

/** The drop effect a drag allows, preferring a copy: the file stays where it is. */
export function dropEffectFor(allowed: string): "copy" | "move" | "link" {
  if (allowed === "move" || allowed === "linkMove") return "move";
  if (allowed === "link") return "link";
  return "copy";
}
