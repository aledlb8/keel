/**
 * Moving through a list with the keyboard: where an arrow, Home or End goes
 * from the row that has focus. Pure, so the dock's rows and anything else
 * that is a column of rows agree on it.
 */

/**
 * The index `key` moves to from `at` in a list of `count`, or null when the
 * key is not a list key or there is nowhere to go. Up from the first row is
 * -1: the list hands focus back to whatever sits above it (a filter field).
 */
export function moveInList(at: number, count: number, key: string): number | null {
  if (count === 0) return null;
  switch (key) {
    case "ArrowDown":
      return at < count - 1 ? at + 1 : null;
    case "ArrowUp":
      return at > 0 ? at - 1 : -1;
    case "Home":
      return at === 0 ? null : 0;
    case "End":
      return at === count - 1 ? null : count - 1;
    default:
      return null;
  }
}
