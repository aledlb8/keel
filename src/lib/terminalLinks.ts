/**
 * Paths and links in terminal output: finding them, and deciding what they
 * name.
 *
 * Agents print paths all day — `src/lib/tree.ts:42:7`, `C:\app\Foo.cs(12,3)`,
 * `Update(src/main.rs)`, `File "x.py", line 3` — and a pane turns the ones that
 * exist into links that open the file at that line. Finding is generous on
 * purpose: what looks like a path here is only a candidate, and nothing becomes
 * a link until the disk says the file is there (`terminalFiles.ts`). What this
 * module must not do is cut a real path in the wrong place, or hand the disk so
 * many candidates that hovering a row gets expensive — so things that are
 * plainly not files (times, version numbers, URLs, dates) never get that far.
 *
 * Also here, because they share the same idea of a path: what a dropped file
 * is typed as, and what an OSC 8 hyperlink points at.
 */

import { cwdFromOsc7, pathWithin } from "./terminalCwd.ts";

/** A path found in a run of text. */
export interface PathMatch {
  /** Where the link starts in the text. */
  start: number;
  /** Where it ends (exclusive). Covers a `:12:3`, `(12,3)` or `#L12` written onto the path. */
  end: number;
  /** The path as printed, without its location or anything wrapped round it. */
  path: string;
  line?: number | undefined;
  column?: number | undefined;
}

/** A logical line longer than this is not read for links. */
const MAX_TEXT = 8192;
/** Candidates kept per scan, so one row never costs more than one small probe. */
const MAX_MATCHES = 48;
/** The longest path worth considering. */
const MAX_PATH = 512;

const SPACE = /\s/;
const WORD = /\w/;

/** Ends a path wherever it appears: blanks, quotes, characters no file name has, controls. */
function hardStop(ch: string): boolean {
  return SPACE.test(ch) || "\"'`<>|*?".includes(ch) || ch < " " || ch === "\u007f";
}

/** Ends a path unless it sits inside brackets, as in tsc's `a.ts(12,3)`. */
function softStop(ch: string): boolean {
  return ch === "," || ch === ";" || ch === "=";
}

/** `C:\` or `C:/` at the very start. */
const DRIVE = /^[A-Za-z]:[\\/]/;

/** `:12` or `:12:3` straight after a path; the trailing `:` of `a.ts:12:3:` is left alone. */
const AFTER_COLON = /^:(\d{1,7})(?::(\d{1,7}))?(?!\w)/;
/** .NET stack traces: `in C:\x\Foo.cs:line 42`. */
const DOTNET_LINE = /^:line (\d{1,7})/;
/** Python tracebacks: `File "x.py", line 12`. */
const PYTHON_LINE = /^["']?,\s?line (\d{1,7})/;
/** tsc and MSBuild: `a.ts(12,3)`, `Foo.cs(12,3,12,9)`. */
const PARENS_AT_END = /\((\d{1,7})(?:,(\d{1,7}))?(?:,\d{1,7}){0,2}\)$/;
/** GitHub style: `a.ts#L12`, `a.ts#L12C3`, `a.ts#L12-L20`. */
const GITHUB_AT_END = /#L(\d{1,7})(?:C(\d{1,7}))?(?:-L?\d{1,7}(?:C\d{1,7})?)?$/;

/** `scheme://…`: a URL, which is the web-link provider's, or a `file:` URL, which is ours. */
const URL_PATTERN = /\b[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s"'`<>]*/g;

/** A path with spaces in it only counts when it is quoted. */
const QUOTED = /(["'`])([^"'`\r\n]{3,400}?)\1/g;

/** A file with no folder in front of it needs an extension to be worth asking about. */
const BARE_FILE = /^(?:[^\\/]*[^\\/.]\.[A-Za-z][A-Za-z0-9_+-]{0,15}|\.[A-Za-z][\w.+-]*)$/;
/** Dates and fractions — `2026/11/14`, `1/2` — are made of these. */
const NUMERIC_SEGMENT = /^[\d.,:+-]*$/;

/** `Read(src/a.ts)`, `Update(src/a.ts)`: an agent naming the file it touched. */
const CALL_PREFIX = /^[A-Za-z_][\w.]*\(/;

const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function count(text: string, ch: string): number {
  let total = 0;
  for (const item of text) if (item === ch) total += 1;
  return total;
}

function num(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return parsed > 0 ? parsed : undefined;
}

/** Sentence punctuation and closing brackets that were never opened inside the path. */
function peelTail(path: string): string {
  let out = path;
  for (;;) {
    const last = out[out.length - 1];
    if (last === undefined) return out;
    if (last === "." || last === "!") {
      out = out.slice(0, -1);
      continue;
    }
    const opener = CLOSERS[last];
    if (opener && count(out, last) > count(out, opener)) {
      out = out.slice(0, -1);
      continue;
    }
    return out;
  }
}

/** Whether `path` is shaped like a file worth asking the disk about. */
export function plausiblePath(path: string): boolean {
  if (!path || path.length > MAX_PATH) return false;
  if (!/[A-Za-z0-9]/.test(path)) return false;
  // A network share is never touched: looking one up hands your credentials to
  // whoever named it.
  if (/^[\\/]{2}/.test(path)) return false;
  // A folder: only files are links.
  if (/[\\/]$/.test(path)) return false;
  if (/[<>|*?\u0000-\u001f]/.test(path)) return false;
  // A colon belongs to the drive and nowhere else.
  if (path.replace(DRIVE, "").includes(":")) return false;
  if (!/[\\/]/.test(path)) return BARE_FILE.test(path);
  const segments = path.split(/[\\/]+/).filter(Boolean);
  return !segments.every((segment) => NUMERIC_SEGMENT.test(segment));
}

function push(
  out: PathMatch[],
  start: number,
  end: number,
  path: string,
  line: number | undefined,
  column: number | undefined,
) {
  if (!plausiblePath(path) || end <= start) return;
  if (out.some((item) => item.start === start && item.end === end && item.path === path)) return;
  out.push({
    start,
    end,
    path,
    ...(line !== undefined ? { line } : {}),
    ...(line !== undefined && column !== undefined ? { column } : {}),
  });
}

/**
 * Other readings of one token, for the shapes agents and markdown wrap paths
 * in. Each is only a candidate; whichever exists wins (`pickLinks`).
 */
function pushAlternatives(
  out: PathMatch[],
  start: number,
  spanEnd: number,
  path: string,
  line: number | undefined,
  column: number | undefined,
) {
  const inner = (offset: number) => {
    const rest = path.slice(offset);
    const kept = peelTail(rest);
    const end = kept.length === rest.length ? spanEnd : start + offset + kept.length;
    push(out, start + offset, end, kept, line, column);
  };
  // Claude Code's `@src/a.ts`.
  if (path.startsWith("@")) inner(1);
  // `Read(src/a.ts)`.
  const call = CALL_PREFIX.exec(path);
  if (call) inner(call[0].length);
  // A markdown link: `[src/a.ts](src/a.ts)`.
  const link = path.indexOf("](");
  if (link > 0) {
    const before = peelTail(path.slice(0, link));
    push(out, start, start + before.length, before, undefined, undefined);
    inner(link + 2);
  }
}

/** One token from `from`: the path, where it is going, and whatever location follows. */
function scanToken(text: string, from: number, out: PathMatch[]): number {
  let p = from;
  while (p < text.length && "([{".includes(text[p]!)) p += 1;
  const start = p;
  if (DRIVE.test(text.slice(p, p + 3))) p += 3;
  let depth = 0;
  for (; p < text.length; p += 1) {
    const ch = text[p]!;
    if (hardStop(ch) || ch === ":") break;
    if (softStop(ch) && depth === 0) break;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth -= 1;
  }
  const end = p;
  if (end <= start) return end;

  const raw = text.slice(start, end);
  const after = text.slice(end, end + 32);
  let path = peelTail(raw);
  let spanEnd = start + path.length;
  let line: number | undefined;
  let column: number | undefined;
  let next = end;

  const colon = path === raw ? AFTER_COLON.exec(after) : null;
  if (colon) {
    line = num(colon[1]);
    column = num(colon[2]);
    spanEnd = end + colon[0].length;
    next = spanEnd;
  } else {
    const written = PARENS_AT_END.exec(path) ?? GITHUB_AT_END.exec(path);
    if (written) {
      line = num(written[1]);
      column = num(written[2]);
      path = peelTail(path.slice(0, written.index));
    } else if (path === raw) {
      const spoken = DOTNET_LINE.exec(after) ?? PYTHON_LINE.exec(after);
      if (spoken) line = num(spoken[1]);
    }
  }
  push(out, start, spanEnd, path, line, column);
  pushAlternatives(out, start, spanEnd, path, line, column);
  return next;
}

/** A `file:` URL as a local path, with a `:12:3` or `#L12` it carries. */
export function fileUrlTarget(
  url: string,
): { path: string; line?: number | undefined; column?: number | undefined } | null {
  let text = url.trim();
  let line: number | undefined;
  let column: number | undefined;
  const hash = /#L?(\d{1,7})(?:C(\d{1,7}))?$/.exec(text);
  if (hash) {
    line = num(hash[1]);
    column = num(hash[2]);
    text = text.slice(0, hash.index);
  } else {
    // Node prints ESM frames as `file:///C:/x/a.mjs:10:5`.
    const colon = /:(\d{1,7})(?::(\d{1,7}))?$/.exec(text);
    if (colon && colon.index > "file:///".length) {
      line = num(colon[1]);
      column = num(colon[2]);
      text = text.slice(0, colon.index);
    }
  }
  const path = cwdFromOsc7(text);
  if (!path || /^[\\/]{2}/.test(path)) return null;
  return { path, ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) };
}

/**
 * Every path-shaped run in `text`, in order. Candidates can overlap — a token
 * and the path inside it, say — and only the disk decides between them.
 */
export function findPaths(input: string): PathMatch[] {
  const text = input.length > MAX_TEXT ? input.slice(0, MAX_TEXT) : input;
  const out: PathMatch[] = [];
  const masked: [number, number][] = [];

  for (const found of text.matchAll(URL_PATTERN)) {
    const at = found.index ?? 0;
    const url = peelTail(found[0]);
    masked.push([at, at + found[0].length]);
    if (!/^file:/i.test(url)) continue;
    const target = fileUrlTarget(url);
    if (target) push(out, at, at + url.length, target.path, target.line, target.column);
  }

  for (const found of text.matchAll(QUOTED)) {
    const at = (found.index ?? 0) + 1;
    const quote = found[1]!;
    const inner = found[2]!;
    // Without a space the token scan below finds it anyway.
    if (!SPACE.test(inner) || /^\s|\s$/.test(inner) || !/[\\/]/.test(inner)) continue;
    // An apostrophe is not a quote.
    if (
      quote === "'" &&
      (WORD.test(text[at - 2] ?? "") || WORD.test(text[at + inner.length + 1] ?? ""))
    ) {
      continue;
    }
    if (masked.some(([from, to]) => at >= from && at < to)) continue;
    let path = inner;
    let line: number | undefined;
    let column: number | undefined;
    const written = /:(\d{1,7})(?::(\d{1,7}))?$/.exec(inner);
    if (written && written.index > 1) {
      path = inner.slice(0, written.index);
      line = num(written[1]);
      column = num(written[2]);
    } else {
      const after = text.slice(at + inner.length + 1, at + inner.length + 32);
      const spoken = AFTER_COLON.exec(after) ?? PYTHON_LINE.exec(after);
      if (spoken) {
        line = num(spoken[1]);
        column = num(spoken[2]);
      }
    }
    push(out, at, at + inner.length, path, line, column);
  }

  let i = 0;
  while (i < text.length && out.length < MAX_MATCHES * 2) {
    const inUrl = masked.find(([from, to]) => i >= from && i < to);
    if (inUrl) {
      i = inUrl[1];
      continue;
    }
    const ch = text[i]!;
    if (hardStop(ch) || softStop(ch) || ch === ":") {
      i += 1;
      continue;
    }
    i = Math.max(scanToken(text, i, out), i + 1);
  }

  return out
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .slice(0, MAX_MATCHES);
}

/**
 * The links to draw: of the candidates whose target exists, the longest wins
 * wherever two overlap, so `Read(src/a.ts)` links `src/a.ts` and a quoted path
 * with spaces beats the words inside it.
 */
export function pickLinks<T>(
  found: readonly { match: PathMatch; target: T | null | undefined }[],
): { match: PathMatch; target: T }[] {
  const ranked = found
    .filter((item): item is { match: PathMatch; target: T } => item.target != null)
    .sort(
      (a, b) =>
        b.match.end - b.match.start - (a.match.end - a.match.start) ||
        a.match.start - b.match.start,
    );
  const kept: { match: PathMatch; target: T }[] = [];
  for (const item of ranked) {
    const overlaps = kept.some(
      (other) => other.match.start < item.match.end && item.match.start < other.match.end,
    );
    if (!overlaps) kept.push(item);
  }
  return kept.sort((a, b) => a.match.start - b.match.start);
}

/**
 * Collapse `.` and `..` and use one separator. Lexical only; the disk has the
 * last word. `~` stays at the front for Rust to expand.
 */
export function normalizePath(path: string, windows: boolean): string {
  const sep = windows ? "\\" : "/";
  let prefix = "";
  let rest = path;
  if (windows && DRIVE.test(path)) {
    prefix = `${path.slice(0, 2)}\\`;
    rest = path.slice(3);
  } else if (/^~(?:[\\/]|$)/.test(path)) {
    prefix = `~${sep}`;
    rest = path.slice(2);
  } else if (/^[\\/]/.test(path)) {
    prefix = sep;
    rest = path.slice(1);
  }
  const parts: string[] = [];
  for (const segment of rest.split(/[\\/]+/)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!prefix) parts.push("..");
      continue;
    }
    parts.push(segment);
  }
  return prefix + parts.join(sep);
}

export function joinPath(base: string, rel: string, windows: boolean): string {
  return normalizePath(`${base}${windows ? "\\" : "/"}${rel}`, windows);
}

function isAbsolute(path: string, windows: boolean): boolean {
  return windows ? DRIVE.test(path) : path.startsWith("/");
}

/** Where a pane is looking, for resolving what it prints. */
export interface PathContext {
  /** The folder the shell last reported. */
  cwd: string | null;
  /** The project it belongs to; agents often print paths from there. */
  root: string | null;
  windows: boolean;
}

/**
 * The absolute spellings of a printed path worth asking the disk about, most
 * likely first. Empty when it cannot name a local file.
 */
export function pathCandidates(path: string, { cwd, root, windows }: PathContext): string[] {
  if (/^[\\/]{2}/.test(path)) return [];
  if (DRIVE.test(path)) return windows ? [normalizePath(path, true)] : [];
  if (/^~[\\/]/.test(path)) return [normalizePath(path, windows)];
  if (/^[\\/]/.test(path)) {
    if (!windows) return path.startsWith("/") ? [normalizePath(path, false)] : [];
    // Git Bash's `/c/Users/…` and WSL's `/mnt/c/Users/…` name a drive.
    const drive = /^\/(?:mnt\/)?([A-Za-z])(?:\/(.*))?$/.exec(path);
    return drive ? [normalizePath(`${drive[1]!.toUpperCase()}:\\${drive[2] ?? ""}`, true)] : [];
  }
  const out: string[] = [];
  for (const base of [cwd, root]) {
    if (!base || !isAbsolute(base, windows)) continue;
    const joined = joinPath(base, path, windows);
    if (!out.includes(joined)) out.push(joined);
  }
  return out;
}

function segmentsOf(path: string): string[] {
  return path.split(/[\\/]+/).filter((part) => part !== "");
}

/**
 * `path` relative to `base` with the platform's separator, `""` for `base`
 * itself, or `null` when it is not inside.
 */
export function relativeTo(path: string, base: string, windows: boolean): string | null {
  if (!pathWithin(path, base)) return null;
  return segmentsOf(path).slice(segmentsOf(base).length).join(windows ? "\\" : "/");
}

/** What a dropped file is typed as: Windows Terminal's rule, quoted only when it has a space. */
export function quotePath(path: string): string {
  return SPACE.test(path) ? `"${path}"` : path;
}

/**
 * Dropped paths as typed at a prompt: relative to the shell's folder when they
 * are inside it, absolute otherwise, separated by spaces.
 */
export function formatDroppedPaths(paths: readonly string[], cwd: string | null, windows: boolean): string {
  return paths
    .map((path) => {
      const rel = cwd ? relativeTo(path, cwd, windows) : null;
      return quotePath(rel === null ? normalizePath(path, windows) : rel || ".");
    })
    .join(" ");
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
const IMAGE_NAME = /\.(?:png|jpe?g|webp|gif)$/i;

/** The images a pane is handed as files: the kinds every agent CLI can read. */
export function isImageType(type: string): boolean {
  return IMAGE_TYPES.has(type.toLowerCase());
}

export function isImageFile(file: { type: string; name: string }): boolean {
  return isImageType(file.type) || (!file.type && IMAGE_NAME.test(file.name));
}

/**
 * The files outside every open project that a link opens with the system's
 * default program: text, documents, pictures, sound and video. Everything
 * else is shown in its folder instead.
 *
 * An allow-list, because what a link points at is decided by text an agent
 * printed, and the list of things Windows will run, install, mount or apply
 * when asked to open them (.exe and .lnk, but also .chm, .xll, .msix, .iso,
 * .vhdx, .settingcontent-ms, .search-ms, .theme…) has no end. Left out on
 * purpose: .html, .svg and .xml, which open in a browser that runs their
 * script.
 */
const OPENS_WITH_SYSTEM = new Set([
  "txt", "text", "md", "markdown", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml",
  "pdf",
  "png", "jpg", "jpeg", "gif", "webp", "bmp",
  "mp3", "wav", "ogg", "flac", "m4a", "mp4", "mov", "webm", "mkv",
]);

export function opensWithSystem(path: string): boolean {
  const name = segmentsOf(path).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && OPENS_WITH_SYSTEM.has(name.slice(dot + 1).toLowerCase());
}

/** What opening a file a pane pointed at does. */
export type FileOpening = "editor" | "open" | "reveal";

/**
 * Keel's editor for a file in an open project. Anywhere else, the system's
 * default program for a document or a picture (`opensWithSystem`), and its
 * folder for everything else — but only inside the folders the system opener
 * may touch (`openable`, from Rust). Outside them, on another drive or under
 * Program Files, there is nothing to do: null, and no link is drawn, rather
 * than one that underlines and then only says "not allowed".
 */
export function fileOpening(
  path: string,
  where: { inProject: boolean; openable: boolean },
): FileOpening | null {
  if (where.inProject) return "editor";
  if (!where.openable) return null;
  return opensWithSystem(path) ? "open" : "reveal";
}

/**
 * The open project a file is in, the pane's own (`firstId`) before the others,
 * and the file's place in it. `names` are the ways to spell the file, best
 * first: a project opened through a junction or a `subst` drive has real names
 * outside its folder, and is reached by the spelling.
 */
export function projectHolding<P extends { id: string; path: string }>(
  names: readonly string[],
  projects: readonly P[],
  firstId: string | null,
  windows: boolean,
): { project: P; path: string; rel: string } | null {
  const first = projects.find((project) => project.id === firstId);
  const order = first ? [first, ...projects.filter((project) => project !== first)] : projects;
  for (const project of order) {
    for (const path of names) {
      const rel = relativeTo(path, project.path, windows);
      if (rel) return { project, path, rel };
    }
  }
  return null;
}

/** What an OSC 8 hyperlink points at. Anything but the web and local files is ignored. */
export type UriTarget =
  | { kind: "web"; url: string }
  | { kind: "file"; path: string; line?: number | undefined; column?: number | undefined };

export function uriTarget(uri: string): UriTarget | null {
  const text = uri.trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      return url.protocol === "http:" || url.protocol === "https:" ? { kind: "web", url: text } : null;
    } catch {
      return null;
    }
  }
  if (/^file:/i.test(text)) {
    const target = fileUrlTarget(text);
    return target ? { kind: "file", ...target } : null;
  }
  return null;
}

/**
 * Links open on Ctrl+click (Cmd on a Mac), so selecting across one never does.
 * With "click" chosen in the preferences a plain click opens them too — but
 * not one that ends a drag-selection (`selecting`), so text can still be
 * selected over a link.
 */
export function isLinkGesture(
  event: { ctrlKey: boolean; metaKey: boolean },
  mode: "ctrl" | "click" = "ctrl",
  selecting = false,
): boolean {
  if (event.ctrlKey || event.metaKey) return true;
  return mode === "click" && !selecting;
}

export interface ProberOptions {
  /** How long a file that exists is believed to. */
  hitMs: number;
  /** How long a miss is believed: an agent may be about to write that file. */
  missMs: number;
  /** Answers kept; the oldest go first. */
  max: number;
  /** Paths per question to the disk. */
  batch: number;
  now: () => number;
  /** The cache key for a path: case-folded on Windows. */
  key: (path: string) => string;
}

/**
 * Ask the disk about paths, remembering the answers for a while and asking
 * about each path once at a time, however many rows want it.
 */
export function createProber<T>(
  lookup: (paths: string[]) => Promise<(T | null)[]>,
  options: Partial<ProberOptions> = {},
): (paths: readonly string[]) => Promise<Map<string, T | null>> {
  const {
    hitMs = 30_000,
    missMs = 3_000,
    max = 2_000,
    batch = 64,
    now = Date.now,
    key = (path: string) => path,
  } = options;
  const known = new Map<string, { value: T | null; at: number }>();
  const asking = new Map<string, Promise<T | null>>();

  const remember = (id: string, value: T | null) => {
    known.delete(id);
    known.set(id, { value, at: now() });
    while (known.size > max) {
      const oldest = known.keys().next().value;
      if (oldest === undefined) break;
      known.delete(oldest);
    }
  };

  return async (paths) => {
    const result = new Map<string, T | null>();
    const waiting: Promise<void>[] = [];
    const fresh: string[] = [];
    for (const path of new Set(paths)) {
      const id = key(path);
      const hit = known.get(id);
      if (hit && now() - hit.at < (hit.value === null ? missMs : hitMs)) {
        result.set(path, hit.value);
        continue;
      }
      const pending = asking.get(id);
      if (pending) {
        waiting.push(pending.then((value) => void result.set(path, value)));
        continue;
      }
      fresh.push(path);
    }
    for (let index = 0; index < fresh.length; index += batch) {
      const chunk = fresh.slice(index, index + batch);
      // A failed question is a miss, and asked again once the miss expires.
      const answers = lookup(chunk).catch(() => chunk.map(() => null));
      chunk.forEach((path, at) => {
        const id = key(path);
        const answer = answers.then((values) => values[at] ?? null);
        asking.set(id, answer);
        waiting.push(
          answer.then((value) => {
            asking.delete(id);
            remember(id, value);
            result.set(path, value);
          }),
        );
      });
    }
    await Promise.all(waiting);
    return result;
  };
}

/**
 * The paths a selection could mean, for "Open in editor". Besides what the
 * scan finds, the whole selection counts, since selecting is how a path with
 * spaces in it gets picked out.
 */
export function pathsInSelection(selection: string): PathMatch[] {
  const text = selection.trim();
  if (!text || text.length > 1024 || /[\r\n]/.test(text)) return [];
  const found = findPaths(text);
  const whole = /^(["'`]?)(.+?)\1$/.exec(text);
  if (whole && SPACE.test(whole[2]!)) {
    const inner = whole[2]!;
    const location = /:(\d{1,7})(?::(\d{1,7}))?$/.exec(inner);
    const path = location && location.index > 1 ? inner.slice(0, location.index) : inner;
    push(found, 0, text.length, path, num(location?.[1]), num(location?.[2]));
  }
  return found;
}
