/**
 * Finding a file by a few letters of its name, as the switcher does.
 *
 * The listing comes from Rust once (see `workspace_files`) and every keystroke
 * ranks it here, in memory. That keeps typing instant on a large repo: no
 * round trip and no walk per letter, and a repo of fifty thousand files is a
 * few milliseconds of string scanning. Pure, so the order can be tested.
 *
 * What wins, strongest first:
 *
 *  1. **The name over the path.** `store` finds `src/state/store.ts` before
 *     `src/store-helpers/index.ts`, because that is the file called store.
 *  2. **Letters together over letters apart**, and letters that start a word
 *     (after `/`, `.`, `-`, `_`, or a capital) over letters in the middle.
 *  3. **What you are working on.** A file touched in the last few minutes or
 *     changed in git rises above an otherwise equal match — never above a
 *     clearly better one.
 *
 * Words separated by spaces must each match somewhere: `state store` finds
 * `src/state/store.ts`.
 */

/** A file, ready to be matched quickly against every keystroke. */
export interface IndexedFile {
  rel: string;
  /** `rel` in lower case, letter for letter. */
  lower: string;
  /** Where the file's own name starts in `rel`. */
  nameAt: number;
}

export interface FileBoosts {
  /** When a file was last touched (epoch ms), or 0. */
  touchedAt?: ((rel: string) => number) | undefined;
  /** How long a touch keeps counting. */
  recentMs?: number | undefined;
  /** Files with changes in git. */
  changed?: ReadonlySet<string> | undefined;
  now?: number | undefined;
}

export interface FileMatch {
  rel: string;
  /** The file's own name. */
  name: string;
  /** The folder it is in, `""` at the project root. */
  folder: string;
  score: number;
}

/** The fewest letters that search files at all; one letter matches everything. */
export const FILE_QUERY_MIN = 2;

export function indexFile(rel: string): IndexedFile {
  let lower = rel.toLowerCase();
  // A few letters grow when lowered (İ); keep positions lined up with `rel`.
  if (lower.length !== rel.length) {
    lower = Array.from(rel, (char) => {
      const low = char.toLowerCase();
      return low.length === char.length ? low : char;
    }).join("");
  }
  return { rel, lower, nameAt: rel.lastIndexOf("/") + 1 };
}

export function indexFiles(rels: readonly string[]): IndexedFile[] {
  return rels.map(indexFile);
}

/** `/`, `\`, `.`, `-`, `_` and space end a word. */
function isSeparator(code: number): boolean {
  return code === 47 || code === 92 || code === 46 || code === 45 || code === 95 || code === 32;
}

/** Position `at` starts a word: after a separator, or a capital after a small letter. */
function startsWord(file: IndexedFile, at: number): boolean {
  if (at === 0) return true;
  const before = file.rel.charCodeAt(at - 1);
  if (isSeparator(before)) return true;
  const capital = file.rel.charCodeAt(at) !== file.lower.charCodeAt(at);
  return capital && before === file.lower.charCodeAt(at - 1);
}

/** Every letter of `needle` appears in `text`, in order. */
function hasInOrder(text: string, needle: string, from = 0): boolean {
  let at = from;
  for (let index = 0; index < needle.length; index += 1) {
    at = text.indexOf(needle.charAt(index), at);
    if (at < 0) return false;
    at += 1;
  }
  return true;
}

const CHAR = 1;
const START = 8;
const RUN = 5;

/** Rows for `bestInOrder`, reused across files so a keystroke allocates nothing. */
let rowA = new Float64Array(64);
let rowB = new Float64Array(64);

/**
 * The best way to find `needle`'s letters in order in `text[from…]`: each
 * letter scores, more when it starts a word or follows the letter before it.
 * Dynamic programming over a short string — a file's name.
 */
function bestInOrder(file: IndexedFile, needle: string, from: number): number | null {
  const text = file.lower;
  const length = text.length - from;
  const size = needle.length;
  if (size === 0) return 0;
  if (size > length) return null;
  if (rowA.length < length) {
    rowA = new Float64Array(length * 2);
    rowB = new Float64Array(length * 2);
  }
  // previous[j]: the best score with the latest letter matched at from + j.
  let previous = rowA;
  let current = rowB;
  const first = needle.charCodeAt(0);
  for (let j = 0; j < length; j += 1) {
    previous[j] =
      text.charCodeAt(from + j) === first
        ? CHAR + (startsWord(file, from + j) ? START : 0)
        : -Infinity;
  }
  for (let i = 1; i < size; i += 1) {
    const letter = needle.charCodeAt(i);
    current[0] = -Infinity;
    let bestBefore = -Infinity;
    for (let j = 1; j < length; j += 1) {
      // Any match two or more back; the one just before also earns a run bonus.
      if (j >= 2 && previous[j - 2]! > bestBefore) bestBefore = previous[j - 2]!;
      if (text.charCodeAt(from + j) !== letter) {
        current[j] = -Infinity;
        continue;
      }
      const reach = Math.max(bestBefore, previous[j - 1]! + RUN);
      current[j] =
        reach === -Infinity
          ? -Infinity
          : reach + CHAR + (startsWord(file, from + j) ? START : 0);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  let best = -Infinity;
  for (let j = 0; j < length; j += 1) if (previous[j]! > best) best = previous[j]!;
  return best === -Infinity ? null : best;
}

/** Letters in order across the whole path, taken greedily: the last resort. */
function looseInOrder(file: IndexedFile, needle: string): number | null {
  let score = 0;
  let at = 0;
  let last = -2;
  for (let index = 0; index < needle.length; index += 1) {
    const found = file.lower.indexOf(needle.charAt(index), at);
    if (found < 0) return null;
    score += CHAR + (startsWord(file, found) ? START : 0) + (found === last + 1 ? RUN : 0);
    last = found;
    at = found + 1;
  }
  return score;
}

/** A word found whole: more if it starts the text, or at least a word in it. */
function wholeBonus(file: IndexedFile, at: number, from: number): number {
  if (at === from) return 300;
  return startsWord(file, at) ? 200 : 0;
}

/** How well one word of the query names this file, or null if it does not. */
function scoreWord(file: IndexedFile, word: string): number | null {
  if (!hasInOrder(file.lower, word)) return null;
  const nameLength = file.rel.length - file.nameAt;

  const inName = file.lower.indexOf(word, file.nameAt);
  if (inName >= 0) return 4000 + wholeBonus(file, inName, file.nameAt) - nameLength;

  const inPath = file.lower.indexOf(word);
  if (inPath >= 0) return 3000 + wholeBonus(file, inPath, 0) - file.rel.length / 2;

  if (hasInOrder(file.lower, word, file.nameAt)) {
    const name = bestInOrder(file, word, file.nameAt);
    if (name !== null) return 2000 + name * 10 - nameLength;
  }

  const loose = looseInOrder(file, word);
  return loose === null ? null : 1000 + loose * 10 - file.rel.length / 4;
}

function wordsOf(query: string): string[] {
  return query
    .replace(/\\/g, "/")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** True when the query is long enough to search files with. */
export function searchesFiles(query: string): boolean {
  return wordsOf(query).join("").length >= FILE_QUERY_MIN;
}

function scoreWords(file: IndexedFile, words: readonly string[]): number | null {
  if (words.length === 0) return null;
  let total = 0;
  for (const word of words) {
    const score = scoreWord(file, word);
    if (score === null) return null;
    total += score;
  }
  return total;
}

/** How well the query names this file, with nothing for being recent. */
export function scoreFile(file: IndexedFile, query: string): number | null {
  return scoreWords(file, wordsOf(query));
}

function boostOf(rel: string, boosts: FileBoosts): number {
  let boost = 0;
  if (boosts.changed?.has(rel)) boost += 100;
  const touched = boosts.touchedAt?.(rel) ?? 0;
  const window = boosts.recentMs ?? 0;
  if (touched > 0 && window > 0) {
    const age = (boosts.now ?? Date.now()) - touched;
    if (age >= 0 && age < window) boost += 60 + 90 * (1 - age / window);
  }
  return boost;
}

interface Scored {
  file: IndexedFile;
  score: number;
}

/** Higher score first; then the shorter path; then by path, so the order is stable. */
function ahead(a: Scored, b: Scored): boolean {
  if (a.score !== b.score) return a.score > b.score;
  if (a.file.rel.length !== b.file.rel.length) return a.file.rel.length < b.file.rel.length;
  return a.file.rel < b.file.rel;
}

/**
 * Score `candidates` (indices into `files`), keeping only the best `limit` as
 * they come — a short query matches most of a large repo, and sorting all of
 * it on every keystroke is what would make typing lag. Also returns every
 * index that matched, for narrowing the next keystroke.
 */
function rankWithin(
  files: readonly IndexedFile[],
  candidates: readonly number[] | null,
  words: readonly string[],
  boosts: FileBoosts,
  limit: number,
): { matches: FileMatch[]; hits: number[] } {
  const top: Scored[] = [];
  const hits: number[] = [];
  const count = candidates ? candidates.length : files.length;
  for (let at = 0; at < count; at += 1) {
    const index = candidates ? candidates[at]! : at;
    const file = files[index];
    if (!file) continue;
    const base = scoreWords(file, words);
    if (base === null) continue;
    hits.push(index);
    const entry = { file, score: base + boostOf(file.rel, boosts) };
    if (top.length === limit && !ahead(entry, top[top.length - 1]!)) continue;
    let slot = top.length;
    while (slot > 0 && ahead(entry, top[slot - 1]!)) slot -= 1;
    top.splice(slot, 0, entry);
    if (top.length > limit) top.pop();
  }
  const matches = top.map(({ file, score }) => ({
    rel: file.rel,
    name: file.rel.slice(file.nameAt),
    folder: file.nameAt > 0 ? file.rel.slice(0, file.nameAt - 1) : "",
    score,
  }));
  return { matches, hits };
}

/** The files the query names, best first, at most `limit`. */
export function rankFiles(
  files: readonly IndexedFile[],
  query: string,
  boosts: FileBoosts = {},
  limit = 50,
): FileMatch[] {
  if (!searchesFiles(query) || limit <= 0) return [];
  return rankWithin(files, null, wordsOf(query), boosts, limit).matches;
}

/**
 * True when every file matching `next` also matches `previous`: the same
 * words, with the last one only grown or more words after it. A file matches
 * a word when the word's letters appear in its path in order, so typing more
 * can only ever narrow.
 */
export function narrows(previous: readonly string[], next: readonly string[]): boolean {
  if (previous.length === 0 || next.length < previous.length) return false;
  const last = previous.length - 1;
  for (let index = 0; index < last; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return next[last]!.startsWith(previous[last]!);
}

/**
 * Ranking one listing as you type. Each keystroke that only adds letters
 * searches what the last one found rather than the whole repo.
 */
export class FileSearch {
  readonly files: readonly IndexedFile[];
  private last: { words: string[]; hits: number[] } | null = null;

  constructor(files: readonly IndexedFile[]) {
    this.files = files;
  }

  rank(query: string, boosts: FileBoosts = {}, limit = 50): FileMatch[] {
    if (!searchesFiles(query) || limit <= 0) {
      this.last = null;
      return [];
    }
    const words = wordsOf(query);
    const candidates = this.last && narrows(this.last.words, words) ? this.last.hits : null;
    const { matches, hits } = rankWithin(this.files, candidates, words, boosts, limit);
    this.last = { words, hits };
    return matches;
  }
}
