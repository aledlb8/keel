/**
 * Parking a project: keep everything, run nothing.
 *
 * Keel starts a process for every terminal of every deck of every project and
 * resumes every agent's conversation at launch, whether or not you will touch
 * that project today. A parked project keeps its decks, layouts, pane names,
 * folders, editor tabs and captured conversations exactly — only none of its
 * terminals has a process. Waking it starts them the way a launch does: each
 * agent on the conversation it had.
 *
 * A parked pane is invisible to everything that acts on running terminals:
 * the supervisor, the status tracker, F8 and the waiting lists, the board, the
 * Telegram agent. Anything that picks panes to type into, follow or count asks
 * `isAwakePane`, and lists built on `paneRefs` leave parked projects out.
 *
 * A project nobody has opened for a long time is left asleep at launch rather
 * than resumed blindly (`atLaunch`). Only a recorded time counts: a project
 * whose last visit was never written down is treated as opened now.
 *
 * Pure: the store parks and wakes; this decides, counts and words it.
 */

import { closedPaneOf } from "./closedPanes.ts";
import { listPanes } from "./tree.ts";
import type { Deck, LayoutNode, Pane, ParkedState, Project } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A project unopened this long is left asleep at launch. */
export const AUTO_PARK_AFTER_MS = 14 * DAY_MS;

/**
 * How stale a project's last-opened time may get before being in it again is
 * written down. Coarse on purpose: it is judged against two weeks, and a write
 * on every project switch would rewrite the project list for nothing.
 */
export const OPENED_RESOLUTION_MS = 60 * 60 * 1000;

export function isParked(
  project: Project | null | undefined,
): project is Project & { parked: ParkedState } {
  return Boolean(project?.parked);
}

/** The projects whose terminals run. */
export function awakeProjects<T extends Project>(projects: readonly T[]): T[] {
  return projects.filter((project) => !isParked(project));
}

/**
 * A terminal that runs, or may: on a deck of a project that is not parked.
 * The one test for anything that picks panes to type into, follow, count or
 * report on — a parked pane has no process and must never be chosen. Editor
 * panes run nothing and are never awake.
 */
export function isAwakePane(projects: readonly Project[], paneId: string): boolean {
  for (const project of projects) {
    for (const deck of project.decks) {
      const pane = deck.panes[paneId];
      if (pane) return !pane.editor && !isParked(project);
    }
  }
  return false;
}

/** Every terminal of a project — the panes parking stops. Editors run nothing. */
export function terminalIds(project: Project): string[] {
  return project.decks.flatMap((deck) =>
    Object.values(deck.panes)
      .filter((pane) => !pane.editor)
      .map((pane) => pane.id),
  );
}

/** Its terminals in the order the sidebar lists them. */
function terminalsInOrder(project: Project): Pane[] {
  return project.decks.flatMap((deck) =>
    listPanes(deck.tree).flatMap((id) => {
      const pane = deck.panes[id];
      return pane && !pane.editor ? [pane] : [];
    }),
  );
}

/** An agent that starts again when its pane does, rather than a plain shell. */
function isAgent(pane: Pane): boolean {
  return pane.agentId !== null && pane.resumeAgent && !pane.editor;
}

/** Keel has the conversation, so waking resumes it rather than starting anew. */
function captured(pane: Pane): boolean {
  return Boolean(closedPaneOf(pane)?.sessionId);
}

export interface ParkedCounts {
  terminals: number;
  agents: number;
  /** Decks holding at least one terminal. */
  decks: number;
  /** Agents that wake into a new conversation: theirs was never captured. */
  fresh: number;
}

export function parkedCounts(project: Project): ParkedCounts {
  const terminals = terminalsInOrder(project);
  const agents = terminals.filter(isAgent);
  return {
    terminals: terminals.length,
    agents: agents.length,
    decks: project.decks.filter((deck) =>
      listPanes(deck.tree).some((id) => {
        const pane = deck.panes[id];
        return pane !== undefined && !pane.editor;
      }),
    ).length,
    fresh: agents.filter((pane) => !captured(pane)).length,
  };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** "A", "A and B", "A, B and C", "A, B, C and 2 more". */
export function nameList(names: readonly string[], most = 3): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length > most) {
    return `${names.slice(0, most).join(", ")} and ${names.length - most} more`;
  }
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What is asleep in a parked project, in a line: "4 terminals in 2 decks, 3 of them agents." */
export function parkedSummary(counts: ParkedCounts): string {
  if (counts.terminals === 0) return "There are no terminals in it.";
  const where = counts.decks > 1 ? ` in ${counts.decks} decks` : "";
  const agents =
    counts.agents === 0
      ? ""
      : counts.agents === counts.terminals
        ? counts.terminals === 1
          ? ", an agent"
          : ", all agents"
        : `, ${counts.agents} of them ${counts.agents === 1 ? "an agent" : "agents"}`;
  return `${plural(counts.terminals, "terminal")}${where}${agents}.`;
}

/**
 * What the dialog says before a project is parked, or null when nothing in it
 * is running and there is nothing to ask. It only promises a conversation
 * back when Keel has it, and names every agent that will start a new one.
 */
export function parkWarning(
  project: Project,
  exited: Readonly<Record<string, true>>,
): string | null {
  const running = terminalsInOrder(project).filter((pane) => !(pane.id in exited));
  if (running.length === 0) return null;
  const agents = running.filter(isAgent);
  const shells = running.length - agents.length;
  if (agents.length === 0) {
    return `Parking ${project.name} stops ${plural(shells, "terminal")}. ${
      shells === 1 ? "It starts" : "They start"
    } again when you wake it.`;
  }
  const stops = `${plural(agents.length, "agent")}${shells ? ` and ${plural(shells, "shell")}` : ""}`;
  const fresh = agents.filter((pane) => !captured(pane)).map((pane) => pane.title || "an agent");
  let back: string;
  if (fresh.length === 0) {
    back = `${agents.length === 1 ? "Its conversation resumes" : "Their conversations resume"} when you wake it.`;
  } else if (fresh.length === agents.length) {
    back =
      agents.length === 1
        ? `${fresh[0]}'s conversation was never captured, so it starts a new one when you wake it.`
        : `Their conversations were never captured, so ${nameList(fresh, Infinity)} start new ones when you wake it.`;
  } else {
    back = `Their conversations resume when you wake it, except ${nameList(fresh, Infinity)}: ${
      fresh.length === 1 ? "its conversation was" : "theirs were"
    } never captured, so ${fresh.length === 1 ? "it starts a new one" : "they start new ones"}.`;
  }
  return `Parking ${project.name} stops ${stops}. ${back}`;
}

// ---- Launch ------------------------------------------------------------------

export interface LaunchInput {
  now: number;
  /** The project in front when Keel quit. Never left asleep. */
  activeProjectId: string | null;
  /** Projects with a deck in a window of its own: on screen when Keel quit. */
  onScreen?: ReadonlySet<string> | undefined;
}

/**
 * Which projects to leave asleep at launch: ones with terminals to start whose
 * last-opened time was recorded and is at least `AUTO_PARK_AFTER_MS` old.
 * Never the project in front when Keel quit, never one with a window of its
 * own, and never one whose last-opened time is unknown — a project is not
 * judged on a clock that never started. One already parked is left out: it
 * stays parked anyway.
 */
export function autoParkIds(projects: readonly Project[], input: LaunchInput): string[] {
  return projects
    .filter(
      (project) =>
        !isParked(project) &&
        project.id !== input.activeProjectId &&
        !input.onScreen?.has(project.id) &&
        typeof project.openedAt === "number" &&
        input.now - project.openedAt >= AUTO_PARK_AFTER_MS &&
        terminalIds(project).length > 0,
    )
    .map((project) => project.id);
}

/**
 * The projects as a launch restores them: any without a last-opened time are
 * stamped `now`, so the clock starts here, and the ones `autoParkIds` picks
 * are parked. Also returns those, in sidebar order, for telling you.
 */
export function atLaunch(
  projects: readonly Project[],
  input: LaunchInput,
): { projects: Project[]; parked: string[] } {
  const parked = autoParkIds(projects, input);
  const asleep = new Set(parked);
  return {
    parked,
    projects: projects.map((project) => {
      const stamped =
        project.openedAt === undefined ? { ...project, openedAt: input.now } : project;
      return asleep.has(project.id)
        ? { ...stamped, parked: { at: input.now, auto: true } }
        : stamped;
    }),
  };
}

/** What the launch says about the projects it left asleep, or null for none. */
export function leftAsleepNote(names: readonly string[]): { title: string; description: string } | null {
  if (names.length === 0) return null;
  const days = Math.round(AUTO_PARK_AFTER_MS / DAY_MS);
  if (names.length === 1) {
    return {
      title: `Left ${names[0]} asleep`,
      description: `It hadn't been opened in ${days} days, so its terminals weren't started. Select it and press Enter to wake it.`,
    };
  }
  return {
    title: `Left ${names.length} projects asleep`,
    description: `${nameList(names)} hadn't been opened in ${days} days, so their terminals weren't started. Select one and press Enter to wake it.`,
  };
}

// ---- Saved data --------------------------------------------------------------

/** A saved project with its parking fields kept only when they make sense. */
export function withParking(project: Project): Project {
  const { parked: rawParked, openedAt: rawOpened, ...rest } = project;
  const raw = rawParked as unknown;
  let parked: ParkedState | null = null;
  if (raw && typeof raw === "object") {
    const at = (raw as Record<string, unknown>).at;
    if (typeof at === "number" && Number.isFinite(at) && at >= 0) {
      parked = {
        at,
        ...((raw as Record<string, unknown>).auto === true ? { auto: true as const } : {}),
      };
    }
  }
  const opened = rawOpened as unknown;
  const openedAt =
    typeof opened === "number" && Number.isFinite(opened) && opened > 0 ? opened : null;
  return {
    ...rest,
    ...(parked ? { parked } : {}),
    ...(openedAt !== null ? { openedAt } : {}),
  };
}

// ---- What the canvas draws ---------------------------------------------------

/**
 * `tree` with only the leaves `keep` accepts. A split that lost children is a
 * new split under a new id: its seams are not the saved split's seams, so
 * dragging one must not move a boundary in the layout that is kept.
 */
export function pruneTree(
  tree: LayoutNode | null,
  keep: (paneId: string) => boolean,
): LayoutNode | null {
  if (!tree) return null;
  if (tree.kind === "pane") return keep(tree.id) ? tree : null;
  let same = true;
  const kept: { node: LayoutNode; size: number }[] = [];
  tree.children.forEach((child, index) => {
    const pruned = pruneTree(child, keep);
    if (pruned !== child) same = false;
    if (pruned) kept.push({ node: pruned, size: tree.sizes[index] ?? 0 });
  });
  if (same) return tree;
  const [first] = kept;
  if (!first) return null;
  if (kept.length === 1) return first.node;
  const total = kept.reduce((sum, item) => sum + item.size, 0);
  return {
    kind: "split",
    id: `${tree.id}~asleep`,
    direction: tree.direction,
    children: kept.map((item) => item.node),
    sizes: kept.map((item) => (total > 0 ? item.size / total : 1 / kept.length)),
  };
}

/**
 * `tree` evened out as `pruneTree(tree, keep)` draws it. In every split the
 * children holding a leaf `keep` accepts share what they had between them
 * equally, and the rest keep their sizes: the drawn layout comes out exactly
 * as `balance` would make it, and the leaves left out — a parked project's
 * terminals — come back exactly where they were.
 */
export function balanceKept(tree: LayoutNode, keep: (paneId: string) => boolean): LayoutNode {
  if (tree.kind === "pane") return tree;
  const kept = tree.children.map((child) => listPanes(child).some(keep));
  const count = kept.filter(Boolean).length;
  const share = tree.sizes.reduce((sum, size, index) => sum + (kept[index] ? size : 0), 0);
  return {
    ...tree,
    sizes: tree.sizes.map((size, index) => (kept[index] ? share / count : size)),
    children: tree.children.map((child) => balanceKept(child, keep)),
  };
}

function editorsOnly(deck: Deck): Deck {
  const editor = (paneId: string) => Boolean(deck.panes[paneId]?.editor);
  const ids = Object.keys(deck.panes).filter(editor);
  if (ids.length === Object.keys(deck.panes).length) return deck;
  const tree = pruneTree(deck.tree, editor);
  const left = listPanes(tree);
  const panes: Record<string, Pane> = {};
  for (const id of ids) {
    const pane = deck.panes[id];
    if (pane) panes[id] = pane;
  }
  return {
    ...deck,
    tree,
    panes,
    focused: deck.focused && left.includes(deck.focused) ? deck.focused : (left[0] ?? null),
    zoomed: deck.zoomed && left.includes(deck.zoomed) ? deck.zoomed : null,
  };
}

/**
 * One deck as the canvas draws it: a parked project's with its terminals
 * taken out, focused and zoomed only on what is left. Anything that acts on
 * "the focused pane" or moves focus by layout goes by this, never by the
 * saved deck, so it cannot land on a terminal that is not on screen.
 */
export function drawnDeck(project: Project, deck: Deck): Deck {
  return isParked(project) ? editorsOnly(deck) : deck;
}

/**
 * What the canvas may draw: parked projects with their terminals taken out,
 * so nothing attaches to a process that is not there. Editor panes run
 * nothing and stay, laid out among themselves. The same array when nothing
 * is parked.
 */
export function asleepView(projects: Project[]): Project[] {
  if (!projects.some(isParked)) return projects;
  return projects.map((project) =>
    isParked(project) ? { ...project, decks: project.decks.map(editorsOnly) } : project,
  );
}
