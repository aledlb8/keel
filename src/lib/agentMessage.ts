/**
 * What "Send to agent…" types: what you want done, then where to look.
 *
 * A reference is a file, a folder, some lines of a file, or a change from a
 * diff. It is written the way people write them in a chat — `src/lib/tree.ts`,
 * `src/lib/tree.ts:120-134` — because that is the one form every agent CLI
 * reads as plain text. No `@` mentions: Claude Code and Codex parse those into
 * attachments of their own, and the rest would take the `@` literally.
 *
 * Paths are relative to the folder the receiving agent runs in, with forward
 * slashes, the way the agent itself prints them. The agent can read a file
 * itself, so a plain reference carries no text unless asked. A change is
 * different: the lines in a diff may not be what is on disk any more (it may
 * be staged, from a commit, or already edited again), so it goes with its
 * lines as a fenced diff, `+` and `-` and all.
 *
 * Pure, so the whole message can be tested without a terminal.
 */

import type { DiffLine } from "./workspace.ts";

/** Where a change comes from, which decides what it is called. */
export type ChangeSource =
  | { kind: "working" }
  | { kind: "staged" }
  | { kind: "commit"; rev: string }
  /**
   * What happened to a file during one agent turn: start to end, or start
   * to now (`untilNow`) while it runs or when its end has no checkpoint. Told
   * by agent and clock time, never by checkpoint: those commits are Keel's,
   * and `git show` of one shows everything uncommitted, not the turn.
   * `from` and `to` are times as the clock reads them; null when the turn is
   * no longer known (one from before a restart).
   */
  | { kind: "turn"; agent: string | null; from: string | null; to: string | null; untilNow: boolean }
  /** Unsaved edits in the editor against the file on disk. */
  | { kind: "unsaved" };

export interface ChangeHunk {
  /** Git's `@@ -a,b +c,d @@` line. Left out for lines picked out of a hunk. */
  header?: string | undefined;
  lines: DiffLine[];
}

export type AgentRef =
  /** A file, or a folder. */
  | { kind: "path"; rel: string; folder?: boolean | undefined }
  /** Lines of a file, 1-based and inclusive, and what they say when known. */
  | { kind: "lines"; rel: string; from: number; to: number; text?: string | undefined }
  /** A hunk, lines picked from one, or (`whole`) every hunk of a file's diff. */
  | {
      kind: "change";
      rel: string;
      source: ChangeSource;
      hunks: ChangeHunk[];
      whole?: boolean | undefined;
    };

/** Where the receiving agent is, so paths can be written from there. */
export interface RefBase {
  /** The project folder, absolute. */
  root: string;
  /**
   * The agent's folder relative to the project, forward slashes, `""` for the
   * project folder itself; `null` when it is outside the project.
   */
  cwdRel: string | null;
  /** Folder names compare without case. */
  windows: boolean;
}

/**
 * How much quoted text one message carries. Agents take far more, but a
 * prompt that is mostly pasted code buries the request; past this the agent
 * is better off reading the file itself.
 */
export const MESSAGE_TEXT_LIMIT = 20_000;

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function segments(path: string): string[] {
  return path.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
}

/** `rel` (project-relative) as the agent at `base` would write it. */
export function refPath(rel: string, base: RefBase, folder = false): string {
  const target = segments(rel);
  if (base.cwdRel === null) {
    const absolute = [base.root.replace(/\\/g, "/").replace(/\/+$/, ""), ...target].join("/");
    return folder ? `${absolute}/` : absolute;
  }
  const from = segments(base.cwdRel);
  const same = (a: string, b: string) =>
    base.windows ? a.toLowerCase() === b.toLowerCase() : a === b;
  let shared = 0;
  while (
    shared < from.length &&
    shared < target.length &&
    same(from[shared]!, target[shared]!)
  ) {
    shared += 1;
  }
  const parts = [...from.slice(shared).map(() => ".."), ...target.slice(shared)];
  const path = parts.join("/");
  if (!path) return folder ? "./" : ".";
  return folder ? `${path}/` : path;
}

function sourceWords(source: ChangeSource, many: boolean): string {
  const s = many ? "s" : "";
  switch (source.kind) {
    case "working":
      return `uncommitted change${s}`;
    case "staged":
      return `staged change${s}`;
    case "commit":
      return `change${s} from commit ${source.rev.slice(0, 7)}`;
    case "turn":
      return turnWords(source, s);
    case "unsaved":
      return `unsaved edit${s}`;
  }
}

/** "changes Claude made in one turn, 14:02 to 14:09", "change since Codex's turn began at 9:15". */
function turnWords(source: Extract<ChangeSource, { kind: "turn" }>, s: string): string {
  const whose = source.agent ? `${source.agent}'s` : "an agent's";
  if (source.untilNow) {
    return source.from
      ? `change${s} since ${whose} turn began at ${source.from}`
      : `change${s} since ${whose} turn began`;
  }
  const who = source.agent ?? "an agent";
  return source.from && source.to
    ? `change${s} ${who} made in one turn, ${source.from} to ${source.to}`
    : `change${s} ${who} made in one turn`;
}

function span(from: number, to: number): string {
  return from === to ? String(from) : `${from}-${to}`;
}

function bounds(numbers: number[]): { from: number; to: number } | null {
  if (numbers.length === 0) return null;
  return { from: Math.min(...numbers), to: Math.max(...numbers) };
}

/**
 * The lines a selection covers, 1-based. One that ends at the very start of a
 * line — what dragging down over whole lines leaves — does not take that line.
 */
export function selectedLines(
  from: { line: number },
  to: { line: number; column: number },
): { from: number; to: number } {
  if (to.column === 0 && to.line > from.line) return { from: from.line, to: to.line - 1 };
  return { from: from.line, to: Math.max(from.line, to.line) };
}

/** The reference itself, as one line of plain text. */
export function refLabel(ref: AgentRef, base: RefBase): string {
  switch (ref.kind) {
    case "path":
      return refPath(ref.rel, base, ref.folder === true);
    case "lines":
      return `${refPath(ref.rel, base)}:${span(ref.from, Math.max(ref.from, ref.to))}`;
    case "change": {
      const path = refPath(ref.rel, base);
      if (ref.whole) return `${path} (${sourceWords(ref.source, true)})`;
      const lines = ref.hunks.flatMap((hunk) => hunk.lines);
      // Where the change sits in the file as it is now; a change that only
      // removed lines has no lines now, so say where they were.
      const now = bounds(
        lines.flatMap((line) =>
          line.kind !== "del" && line.kind !== "meta" && line.newNo !== null ? [line.newNo] : [],
        ),
      );
      const words = sourceWords(ref.source, false);
      if (now) return `${path}:${span(now.from, now.to)} (${words})`;
      const before = bounds(
        lines.flatMap((line) => (line.kind === "del" && line.oldNo !== null ? [line.oldNo] : [])),
      );
      return before
        ? `${path} (${words}: removed what was line${before.from === before.to ? "" : "s"} ${span(before.from, before.to)})`
        : `${path} (${words})`;
    }
  }
}

/** A diff as `git diff` prints it: `+`, `-` and a space in front of each line. */
export function diffText(hunks: ChangeHunk[]): string {
  const out: string[] = [];
  for (const hunk of hunks) {
    if (hunk.header) out.push(hunk.header);
    for (const line of hunk.lines) {
      if (line.kind === "add") out.push(`+${line.text}`);
      else if (line.kind === "del") out.push(`-${line.text}`);
      else if (line.kind === "ctx") out.push(` ${line.text}`);
      else out.push(line.text);
    }
  }
  return out.join("\n");
}

/** The text a reference can carry, and the fence language for it. */
export function refText(ref: AgentRef): { body: string; lang: string } | null {
  if (ref.kind === "change") {
    return ref.hunks.some((hunk) => hunk.lines.length > 0)
      ? { body: diffText(ref.hunks), lang: "diff" }
      : null;
  }
  if (ref.kind === "lines" && ref.text !== undefined && ref.text !== "") {
    return { body: ref.text.replace(/\r\n?/g, "\n"), lang: languageOf(ref.rel) };
  }
  return null;
}

/** The file's extension as a fence language, or "" when it has none worth naming. */
export function languageOf(rel: string): string {
  const name = segments(rel).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9+#-]{1,12}$/.test(ext) ? ext : "";
}

/**
 * Whether the text goes along unless you say otherwise: yes for a change,
 * whose lines may not match the disk, no for a plain reference, whose file
 * the agent can read for itself.
 */
export function includeTextByDefault(refs: AgentRef[]): boolean {
  return refs.some((ref) => ref.kind === "change");
}

/** Some reference has text it could carry. */
export function anyText(refs: AgentRef[]): boolean {
  return refs.some((ref) => refText(ref) !== null);
}

/** A fence the body cannot close early: longer than any run of backticks in it. */
export function fenced(body: string, lang: string): string {
  let longest = 0;
  for (const run of body.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

/** As many whole lines of `body` as fit in `budget` characters. */
export function fitLines(body: string, budget: number): { text: string; left: number } {
  const lines = body.split("\n");
  if (body.length <= budget) return { text: body, left: 0 };
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  return { text: kept.join("\n"), left: lines.length - kept.length };
}

export interface ComposeInput {
  /** What to do with it. Optional. */
  note: string;
  refs: AgentRef[];
  /** Quote each reference's text (a change's diff, the lines' code). */
  includeText: boolean;
  base: RefBase;
  /** Characters of quoted text in all, `MESSAGE_TEXT_LIMIT` unless said. */
  limit?: number;
}

export interface Composed {
  text: string;
  /** Some quoted text was left out to stay under the limit. */
  cut: boolean;
}

/**
 * The whole message: the note, a blank line, then the references — one per
 * line, or each followed by its text when that goes too. Text over the limit
 * is cut at a line, and a line after it says how much is missing.
 */
export function composeMessage(input: ComposeInput): Composed {
  const paragraphs: string[] = [];
  const note = input.note.replace(/\r\n?/g, "\n").trim();
  if (note) paragraphs.push(note);

  let budget = input.limit ?? MESSAGE_TEXT_LIMIT;
  let cut = false;
  let plain: string[] = [];
  const flushPlain = () => {
    if (plain.length) paragraphs.push(plain.join("\n"));
    plain = [];
  };

  for (const ref of input.refs) {
    const label = refLabel(ref, input.base);
    const text = input.includeText ? refText(ref) : null;
    if (!text) {
      plain.push(label);
      continue;
    }
    flushPlain();
    const total = text.body.split("\n").length;
    const fit = fitLines(text.body, budget);
    if (!fit.text) {
      cut = true;
      paragraphs.push(`${label}\n(Its text was left out to keep this message short: ${plural(total, "line")}.)`);
      continue;
    }
    budget -= fit.text.length;
    let paragraph = `${label}\n${fenced(fit.text, text.lang)}`;
    if (fit.left > 0) {
      cut = true;
      paragraph += `\n(Cut short here: ${plural(fit.left, "more line")} not included.)`;
    }
    paragraphs.push(paragraph);
  }
  flushPlain();
  return { text: paragraphs.join("\n\n"), cut };
}
