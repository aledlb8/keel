/**
 * What an agent is doing, in words a person reads at a glance.
 *
 * Rust follows each live agent's own record of its conversation and sends a
 * small summary per pane (`src-tauri/src/trail.rs`): the tool call in flight,
 * the last thing the agent said, how full its context window is, and the
 * files it wrote this turn. This turns that into "Editing src/state/store.ts",
 * "Reading 3 files", "Thinking", "64%".
 *
 * A pane has a trail only while its agent runs, its conversation is linked,
 * and its CLI keeps a file Keel can follow (Claude Code, Codex, Grok). Every
 * function here returns null without one, so a pane with no trail reads
 * exactly as it did before there were trails.
 */

import type { PaneStatus } from "./types.ts";

export type TrailAct =
  | "edit"
  | "write"
  | "read"
  | "run"
  | "search"
  | "find"
  | "list"
  | "fetch"
  | "web"
  | "agent"
  | "ask"
  | "plan"
  | "wait"
  | "tool";

export interface TrailNow {
  act: TrailAct;
  /** What it acts on, when one call of this act is running. */
  target: string | null;
  /** How many calls of this act are running at once. */
  count: number;
}

export interface TrailContext {
  /** Tokens in the context window after the latest request. */
  used: number;
  /** The window's size, or null when nothing the CLI keeps says it. */
  window: number | null;
}

export interface PaneTrail {
  /** The conversation this was read from. */
  sessionId: string;
  /** The tool call in flight; null while the model is thinking. */
  now: TrailNow | null;
  /** The first line of the last thing the agent said. */
  said: string | null;
  context: TrailContext | null;
  /** Written or edited this turn, relative to the project, oldest first. */
  files: string[];
}

/** A path keeps its end: "…/sidebar/ProjectList.tsx". */
export const PATH_CHARS = 40;
/** A command, a pattern, a subagent's task. */
const TARGET_CHARS = 48;
/** What the agent said: a row's width, more or less. */
export const SAID_CHARS = 120;

/**
 * Context this full reads loud in the pane header. Grok compacts itself at
 * 80% (its own `auto_compact_started` records say so), Codex and Claude Code
 * later; at 70% there is still room to choose — `/compact` at a good moment,
 * or hand the conversation off — before the CLI does it mid-task.
 */
export const CONTEXT_HIGH = 0.7;

/** Cut from the left, at a folder boundary when that leaves a name. */
export function truncateLeft(path: string, max = PATH_CHARS): string {
  if (path.length <= max) return path;
  const tail = path.slice(path.length - (max - 1));
  const slash = tail.indexOf("/");
  return `…${slash >= 0 && slash < tail.length - 1 ? tail.slice(slash) : tail}`;
}

export function truncateRight(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** How each act reads: with its target, several at once, and bare. */
const PHRASES: Record<TrailAct, {
  one: (target: string) => string;
  many: (n: number) => string;
  bare: string;
  path?: true;
}> = {
  edit: { one: (t) => `Editing ${t}`, many: (n) => `Editing ${count(n, "file", "files")}`, bare: "Editing a file", path: true },
  write: { one: (t) => `Writing ${t}`, many: (n) => `Writing ${count(n, "file", "files")}`, bare: "Writing a file", path: true },
  read: { one: (t) => `Reading ${t}`, many: (n) => `Reading ${count(n, "file", "files")}`, bare: "Reading a file", path: true },
  list: { one: (t) => `Listing ${t}`, many: (n) => `Listing ${count(n, "folder", "folders")}`, bare: "Listing a folder", path: true },
  run: { one: (t) => `Running ${t}`, many: (n) => `Running ${count(n, "command", "commands")}`, bare: "Running a command" },
  search: { one: (t) => `Searching for ${t}`, many: (n) => `Running ${count(n, "search", "searches")}`, bare: "Searching" },
  find: { one: (t) => `Finding ${t}`, many: (n) => `Running ${count(n, "file search", "file searches")}`, bare: "Finding files" },
  fetch: { one: (t) => `Fetching ${t}`, many: (n) => `Fetching ${count(n, "page", "pages")}`, bare: "Fetching a page" },
  web: { one: (t) => `Searching the web for ${t}`, many: (n) => `Running ${count(n, "web search", "web searches")}`, bare: "Searching the web" },
  agent: { one: (t) => `Running a subagent: ${t}`, many: (n) => `Running ${count(n, "subagent", "subagents")}`, bare: "Running a subagent" },
  ask: { one: () => "Asking you a question", many: () => "Asking you a question", bare: "Asking you a question" },
  plan: { one: () => "Updating its plan", many: () => "Updating its plan", bare: "Updating its plan" },
  wait: { one: () => "Waiting on a background task", many: (n) => `Waiting on ${count(n, "background task", "background tasks")}`, bare: "Waiting on a background task" },
  tool: { one: (t) => `Using ${t}`, many: (n) => `Using ${count(n, "tool", "tools")}`, bare: "Using a tool" },
};

/** "Editing src/state/store.ts", "Reading 3 files", or "Thinking" between calls. */
export function nowLine(now: TrailNow | null): string {
  if (!now) return "Thinking";
  const phrase = PHRASES[now.act] ?? PHRASES.tool;
  if (now.count > 1) return phrase.many(now.count);
  if (!now.target) return phrase.bare;
  return phrase.one(phrase.path ? truncateLeft(now.target) : truncateRight(now.target, TARGET_CHARS));
}

/**
 * The line a row shows beside its status: what a working agent is doing,
 * and what a waiting, finished or failed one last said. A waiting agent that
 * has said nothing this turn is asking about the call it is on.
 */
export function trailLine(status: PaneStatus, trail: PaneTrail | null | undefined): string | null {
  if (!trail) return null;
  const said = trail.said ? truncateRight(trail.said, SAID_CHARS) : null;
  switch (status) {
    case "working":
      return nowLine(trail.now);
    case "waiting":
      return said ?? (trail.now ? nowLine(trail.now) : null);
    case "done":
    case "failed":
      return said;
    default:
      return null;
  }
}

/** A status dot's tooltip with the trail under it, one line each. */
export function withTrail(
  head: string | null,
  status: PaneStatus,
  trail: PaneTrail | null | undefined,
): string | null {
  const line = trailLine(status, trail);
  if (!line) return head;
  return head ? `${head}\n${line}` : line;
}

/** "950", "12k", "318k", "1M", "1.2M". */
export function tokenCount(n: number): string {
  if (n < 1_000) return String(Math.max(0, Math.round(n)));
  const thousands = Math.round(n / 1_000);
  if (thousands < 1_000) return `${thousands}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export interface ContextFill {
  /** "64%", or "412k" when the window is unknown. */
  label: string;
  title: string;
  /** Full enough that a compact or hand-off is near (`CONTEXT_HIGH`). */
  high: boolean;
}

export function contextFill(context: TrailContext | null | undefined): ContextFill | null {
  if (!context || !(context.used > 0)) return null;
  const used = tokenCount(context.used);
  if (!context.window || context.window <= 0) {
    return {
      label: used,
      title: `${used} tokens in context. Window size unknown.`,
      high: false,
    };
  }
  const fraction = context.used / context.window;
  const percent = Math.min(100, Math.round(fraction * 100));
  const high = fraction >= CONTEXT_HIGH;
  return {
    label: `${percent}%`,
    title: `Context ${percent}% full: ${used} of ${tokenCount(context.window)} tokens.${
      high ? " A compact or hand-off is near." : ""
    }`,
    high,
  };
}
