/**
 * When you were last at each pane, deck and project.
 *
 * The switcher opens on where you have just been rather than on a fixed list,
 * and breaks ties between equally good matches the same way. Kept in memory
 * only: it describes this session's work, not a layout worth saving.
 *
 * Pure apart from the clock it is handed, so the order can be tested.
 */

export type Place = "pane" | "deck" | "project";

export class Recency {
  private readonly stamps = new Map<string, number>();
  private clock = 0;

  /** Mark these as visited now. Later calls win ties, even within a millisecond. */
  touch(kind: Place, ids: readonly (string | null | undefined)[], now: number): void {
    // Strictly increasing, so two touches in one millisecond still have an order.
    this.clock = Math.max(this.clock + 1, now);
    for (const id of ids) {
      if (id) this.stamps.set(`${kind}:${id}`, this.clock);
    }
  }

  /** When it was last visited, or 0 for never. */
  at(kind: Place, id: string): number {
    return this.stamps.get(`${kind}:${id}`) ?? 0;
  }

  /**
   * `items` most recently visited first. Items never visited keep their order
   * and come after, so an empty history changes nothing.
   */
  order<T>(kind: Place, items: readonly T[], idOf: (item: T) => string): T[] {
    return items
      .map((item, index) => ({ item, index, at: this.at(kind, idOf(item)) }))
      .sort((a, b) => b.at - a.at || a.index - b.index)
      .map((entry) => entry.item);
  }
}

/**
 * The panes to offer before anything is typed: the ones you were at most
 * recently, anywhere, then — while there is room — the rest of the project in
 * front, so a fresh session still opens on something. `skip` leaves out the
 * pane you are at and any listed elsewhere (waiting agents).
 */
export function recentPanes<T extends { paneId: string; projectId: string }>(
  refs: readonly T[],
  recency: Recency,
  options: { skip: ReadonlySet<string>; projectId: string | null; limit: number },
): T[] {
  const candidates = refs.filter((ref) => !options.skip.has(ref.paneId));
  const visited = recency
    .order("pane", candidates, (ref) => ref.paneId)
    .filter((ref) => recency.at("pane", ref.paneId) > 0)
    .slice(0, options.limit);
  if (visited.length >= options.limit) return visited;
  const taken = new Set(visited.map((ref) => ref.paneId));
  const nearby = candidates.filter(
    (ref) => ref.projectId === options.projectId && !taken.has(ref.paneId),
  );
  return [...visited, ...nearby].slice(0, options.limit);
}
