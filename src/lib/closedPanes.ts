/**
 * The panes and decks you closed, so the last few can come back.
 *
 * Closing a terminal ends its process, but an agent's conversation outlives it
 * in the agent's own files. When Keel had captured which conversation the pane
 * owned (`sessionReady`), reopening starts the agent on that conversation
 * again; when it had not, the pane comes back in the same folder under the
 * same name and the agent starts a new one — and says so, rather than letting
 * a blank chat pass for the old one.
 *
 * A closed deck is one entry holding all of its panes and its layout, so it
 * comes back as it was rather than as a pile of separate terminals.
 *
 * Pure: the store records and restores; this decides what is kept, where it
 * goes back to, and what the close dialog can honestly promise.
 */

import { editorRefId, isRev, turnDiffIntact, turnParts } from "./editorRefs.ts";
import { isSessionId } from "./launch.ts";
import {
  ancestorsOf,
  gridOf,
  listPanes,
  paneLeaf,
  splitPane,
  swapPanes,
} from "./tree.ts";
import type {
  Direction,
  EditorRef,
  LayoutNode,
  Pane,
  PaneEditor,
  Project,
} from "./types.ts";

/** How many closed panes and decks are kept. A deck counts once. */
export const CLOSED_KEPT = 15;

/** One pane as it was when it closed: enough to start it again. */
export interface ClosedPane {
  agentId: string | null;
  accountId: string | null;
  /** The captured conversation, or null when there was none to resume. */
  sessionId: string | null;
  title: string;
  titleLocked?: boolean | undefined;
  cwd: string | null;
  /** An editor pane's tabs. Editor panes run nothing and resume nothing. */
  editor?: PaneEditor | undefined;
  muted?: boolean | undefined;
}

interface ClosedBase {
  /** `pane:<id>` or `deck:<id>`, from the pane or deck that closed. */
  id: string;
  projectId: string;
  /** The deck it was on (for a deck, the deck itself), and its name then. */
  deckId: string;
  deckName: string;
  /** Epoch ms. */
  closedAt: number;
}

/** The pane a closed pane sat beside, and on which side of it. */
export interface Beside {
  paneId: string;
  direction: Direction;
  /** The closed pane came first: left of it, or above it. */
  before: boolean;
}

export interface ClosedPaneEntry extends ClosedBase {
  kind: "pane";
  pane: ClosedPane;
  /** Where it sat, to split there again if that pane is still around. */
  beside?: Beside | undefined;
}

export interface ClosedDeckEntry extends ClosedBase {
  kind: "deck";
  /** By the id each pane had, which is also what the leaves of `tree` name. */
  panes: Record<string, ClosedPane>;
  tree: LayoutNode | null;
}

export type ClosedEntry = ClosedPaneEntry | ClosedDeckEntry;

/** What to keep of a pane, or null when there is nothing worth reopening. */
export function closedPaneOf(pane: Pane): ClosedPane | null {
  if (pane.editor && pane.editor.tabs.length === 0) return null;
  const sessionId =
    !pane.editor &&
    pane.agentId &&
    pane.sessionReady &&
    pane.sessionId &&
    isSessionId(pane.sessionId)
      ? pane.sessionId
      : null;
  return {
    agentId: pane.editor ? null : pane.agentId,
    accountId: pane.editor ? null : pane.accountId,
    sessionId,
    title: pane.title,
    ...(pane.titleLocked ? { titleLocked: true } : {}),
    cwd: pane.cwd,
    ...(pane.editor
      ? { editor: { tabs: [...pane.editor.tabs], active: pane.editor.active } }
      : {}),
    ...(pane.muted ? { muted: true } : {}),
  };
}

/**
 * The pane `paneId` sits beside in `tree`: its nearest neighbour in the split
 * that holds it, and which way that split runs. Null for a pane on its own.
 */
export function besideOf(tree: LayoutNode | null, paneId: string): Beside | null {
  if (!tree) return null;
  const parent = ancestorsOf(tree, paneId)[0];
  if (!parent) return null;
  const index = parent.children.findIndex((child) =>
    listPanes(child).includes(paneId),
  );
  const before = index === 0;
  const neighbour = parent.children[before ? index + 1 : index - 1];
  if (!neighbour) return null;
  const leaves = listPanes(neighbour);
  // The leaf of the neighbour that faced this pane.
  const facing = before ? leaves[0] : leaves[leaves.length - 1];
  return facing ? { paneId: facing, direction: parent.direction, before } : null;
}

/** The conversation a closed pane holds, as one comparable string. */
function conversationOf(pane: ClosedPane): string | null {
  return pane.agentId && pane.sessionId ? `${pane.agentId}\n${pane.sessionId}` : null;
}

function conversationsIn(entry: ClosedEntry): Set<string> {
  const panes = entry.kind === "pane" ? [entry.pane] : Object.values(entry.panes);
  const keys = new Set<string>();
  for (const pane of panes) {
    const key = conversationOf(pane);
    if (key) keys.add(key);
  }
  return keys;
}

/** A deck entry without the panes holding these conversations; null once empty. */
function withoutConversations(
  entry: ClosedDeckEntry,
  keys: Set<string>,
): ClosedDeckEntry | null {
  const gone = Object.entries(entry.panes)
    .filter(([, pane]) => {
      const key = conversationOf(pane);
      return key !== null && keys.has(key);
    })
    .map(([id]) => id);
  if (gone.length === 0) return entry;
  const panes = { ...entry.panes };
  for (const id of gone) delete panes[id];
  const left = listPanes(entry.tree).filter((id) => id in panes);
  if (left.length === 0) return null;
  return { ...entry, panes, tree: gridOf(left) };
}

/**
 * Put `entry` at the front, most recent first, keeping at most `cap`. A
 * conversation is only ever listed once: an older entry holding the same one
 * gives it up, so reopening it twice cannot start two copies.
 */
export function pushClosed(
  list: readonly ClosedEntry[],
  entry: ClosedEntry,
  cap = CLOSED_KEPT,
): ClosedEntry[] {
  const keys = conversationsIn(entry);
  const rest: ClosedEntry[] = [];
  for (const item of list) {
    if (item.id === entry.id) continue;
    if (keys.size === 0) {
      rest.push(item);
      continue;
    }
    if (item.kind === "pane") {
      const key = conversationOf(item.pane);
      if (key === null || !keys.has(key)) rest.push(item);
      continue;
    }
    const trimmed = withoutConversations(item, keys);
    if (trimmed) rest.push(trimmed);
  }
  return [entry, ...rest].slice(0, Math.max(0, cap));
}

/** Forget what belonged to projects that are gone. */
export function keepProjects(
  list: readonly ClosedEntry[],
  projectIds: ReadonlySet<string>,
): ClosedEntry[] {
  return list.filter((entry) => projectIds.has(entry.projectId));
}

/**
 * Where an entry goes back to: its own deck when that is still there,
 * otherwise `deckId: null` — the deck the main window shows for the project.
 * A deck always comes back as a new deck. Null when the project is gone.
 */
export function restoreTarget(
  entry: ClosedEntry,
  projects: readonly Project[],
): { projectId: string; deckId: string | null; newDeck: boolean } | null {
  const project = projects.find((item) => item.id === entry.projectId);
  if (!project) return null;
  if (entry.kind === "deck") return { projectId: project.id, deckId: null, newDeck: true };
  const deck = project.decks.find((item) => item.id === entry.deckId);
  return { projectId: project.id, deckId: deck?.id ?? null, newDeck: false };
}

/**
 * A live pane from a closed one. An agent pane starts its agent again, on the
 * captured conversation when there is one. A profile that has since been
 * removed falls back to the CLI's own sign-in.
 */
export function paneFromClosed(
  closed: ClosedPane,
  id: string,
  accountIds: ReadonlySet<string>,
): Pane {
  const accountId =
    closed.accountId && accountIds.has(closed.accountId) ? closed.accountId : null;
  return {
    id,
    agentId: closed.editor ? null : closed.agentId,
    accountId,
    resumeAgent: !closed.editor && closed.agentId !== null,
    sessionId: closed.sessionId,
    sessionReady: closed.sessionId !== null,
    title: closed.title,
    ...(closed.titleLocked ? { titleLocked: true } : {}),
    cwd: closed.cwd,
    ...(closed.editor
      ? { editor: { tabs: [...closed.editor.tabs], active: closed.editor.active } }
      : {}),
    ...(closed.muted ? { muted: true } : {}),
  };
}

/**
 * A reopened pane back in a deck's layout: beside the pane it sat next to, on
 * the side it was on, when that pane is still there; otherwise added the way
 * new terminals are.
 */
export function placeReopened(
  tree: LayoutNode | null,
  paneId: string,
  beside: Beside | undefined,
): LayoutNode {
  if (!tree) return paneLeaf(paneId);
  if (beside && listPanes(tree).includes(beside.paneId)) {
    const split = splitPane(tree, beside.paneId, beside.direction, paneId);
    return beside.before ? swapPanes(split, beside.paneId, paneId) : split;
  }
  return gridOf([...listPanes(tree), paneId]) ?? paneLeaf(paneId);
}

/** The same layout with every leaf renamed through `ids`; null if one is missing. */
export function renameLeaves(
  tree: LayoutNode | null,
  ids: ReadonlyMap<string, string>,
): LayoutNode | null {
  if (!tree) return null;
  if (tree.kind === "pane") {
    const id = ids.get(tree.id);
    return id ? { kind: "pane", id } : null;
  }
  const children: LayoutNode[] = [];
  for (const child of tree.children) {
    const renamed = renameLeaves(child, ids);
    if (!renamed) return null;
    children.push(renamed);
  }
  return { ...tree, children };
}

/** Agent panes in an entry that would come back without their conversation. */
export function freshAgents(entry: ClosedEntry): number {
  const panes = entry.kind === "pane" ? [entry.pane] : Object.values(entry.panes);
  return panes.filter((pane) => !pane.editor && pane.agentId && !pane.sessionId).length;
}

/** How many panes an entry brings back. */
export function paneCount(entry: ClosedEntry): number {
  return entry.kind === "pane" ? 1 : Object.keys(entry.panes).length;
}

/** "with Ctrl+Shift+T", or where to find it when the shortcut is off. */
function reopenHow(keys: string): string {
  return keys ? `with ${keys}` : "from Recently closed in Go to";
}

/**
 * What the dialog says before an agent pane is closed. It only promises the
 * conversation back when Keel actually has it.
 */
export function closePaneWarning(pane: Pane, reopenKeys: string): string {
  const name = pane.title || "this terminal";
  if (closedPaneOf(pane)?.sessionId) {
    return `Closing ${name} stops the agent. Reopen it ${reopenHow(reopenKeys)} to pick up the conversation.`;
  }
  return `Closing ${name} stops the agent. Its conversation wasn't captured, so reopening it starts a new one.`;
}

/**
 * What the dialog says before a deck with agents still running is closed, or
 * null when nothing is running and there is nothing to ask.
 */
export function closeDeckWarning(
  deckName: string,
  panes: readonly Pane[],
  exited: Readonly<Record<string, true>>,
  reopenKeys: string,
): string | null {
  const running = panes.filter((pane) => pane.agentId && !pane.editor && !(pane.id in exited));
  if (running.length === 0) return null;
  const agents = running.length === 1 ? "1 agent" : `${running.length} agents`;
  const fresh = running.filter((pane) => !closedPaneOf(pane)?.sessionId).length;
  const back =
    fresh === 0
      ? `Reopen it ${reopenHow(reopenKeys)} to pick up their conversations.`
      : fresh === running.length
        ? `${running.length === 1 ? "Its conversation wasn't" : "Their conversations weren't"} captured, so reopening it starts new ones.`
        : `Reopen it ${reopenHow(reopenKeys)}; ${fresh} of them will start a new conversation.`;
  return `Closing ${deckName} stops ${agents}. ${back}`;
}

// ---- Saved data ------------------------------------------------------------

function readEditor(raw: unknown): PaneEditor | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const entry = raw as Record<string, unknown>;
  const tabs: EditorRef[] = (Array.isArray(entry.tabs) ? entry.tabs : []).flatMap(
    (value: unknown) => {
      if (!value || typeof value !== "object") return [];
      const tab = value as Record<string, unknown>;
      if (typeof tab.rel !== "string" || (tab.kind !== "file" && tab.kind !== "diff")) {
        return [];
      }
      return turnDiffIntact(tab)
        ? [
            {
              kind: tab.kind,
              rel: tab.rel,
              staged: tab.staged === true,
              ...(tab.kind === "diff" && isRev(tab.rev) ? { rev: tab.rev } : {}),
              ...(tab.kind === "diff" ? turnParts(tab) : {}),
            } satisfies EditorRef,
          ]
        : [];
    },
  );
  if (tabs.length === 0) return undefined;
  const ids = tabs.map(editorRefId);
  const active =
    typeof entry.active === "string" && ids.includes(entry.active)
      ? entry.active
      : (ids[0] ?? null);
  return { tabs, active };
}

function readPane(raw: unknown): ClosedPane | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.title !== "string") return null;
  const hadEditor = entry.editor !== undefined && entry.editor !== null;
  const editor = readEditor(entry.editor);
  if (hadEditor && !editor) return null;
  const agentId = !editor && typeof entry.agentId === "string" ? entry.agentId : null;
  const sessionId =
    agentId && typeof entry.sessionId === "string" && isSessionId(entry.sessionId)
      ? entry.sessionId
      : null;
  return {
    agentId,
    accountId: agentId && typeof entry.accountId === "string" ? entry.accountId : null,
    sessionId,
    title: entry.title,
    ...(entry.titleLocked === true ? { titleLocked: true } : {}),
    cwd: typeof entry.cwd === "string" ? entry.cwd : null,
    ...(editor ? { editor } : {}),
    ...(entry.muted === true ? { muted: true } : {}),
  };
}

function readTree(raw: unknown): LayoutNode | null {
  if (!raw || typeof raw !== "object") return null;
  const node = raw as Record<string, unknown>;
  if (node.kind === "pane") {
    return typeof node.id === "string" ? { kind: "pane", id: node.id } : null;
  }
  if (node.kind !== "split" || typeof node.id !== "string") return null;
  if (node.direction !== "row" && node.direction !== "column") return null;
  if (!Array.isArray(node.children) || !Array.isArray(node.sizes)) return null;
  const children: LayoutNode[] = [];
  for (const child of node.children) {
    const read = readTree(child);
    if (!read) return null;
    children.push(read);
  }
  const sizes = node.sizes.filter(
    (size): size is number => typeof size === "number" && Number.isFinite(size) && size > 0,
  );
  if (children.length < 2 || sizes.length !== children.length) return null;
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return {
    kind: "split",
    id: node.id,
    direction: node.direction,
    children,
    sizes: sizes.map((size) => size / total),
  };
}

/** Closed entries as read from disk: malformed ones, and gone projects', dropped. */
export function readClosed(
  raw: unknown,
  projectIds: ReadonlySet<string>,
): ClosedEntry[] {
  if (!Array.isArray(raw)) return [];
  const list: ClosedEntry[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const { id, projectId, deckId, deckName, closedAt } = entry;
    if (typeof id !== "string" || seen.has(id)) continue;
    if (typeof projectId !== "string" || !projectIds.has(projectId)) continue;
    if (typeof deckId !== "string") continue;
    const base = {
      id,
      projectId,
      deckId,
      deckName: typeof deckName === "string" && deckName.trim() ? deckName : "Deck",
      closedAt: typeof closedAt === "number" && Number.isFinite(closedAt) ? closedAt : 0,
    };
    if (entry.kind === "pane") {
      const pane = readPane(entry.pane);
      if (!pane) continue;
      const beside = entry.beside as Record<string, unknown> | undefined;
      list.push({
        ...base,
        kind: "pane",
        pane,
        ...(beside &&
        typeof beside.paneId === "string" &&
        (beside.direction === "row" || beside.direction === "column")
          ? {
              beside: {
                paneId: beside.paneId,
                direction: beside.direction,
                before: beside.before === true,
              },
            }
          : {}),
      });
    } else if (entry.kind === "deck") {
      const rawPanes =
        entry.panes && typeof entry.panes === "object"
          ? (entry.panes as Record<string, unknown>)
          : {};
      const panes: Record<string, ClosedPane> = {};
      for (const [paneId, rawPane] of Object.entries(rawPanes)) {
        const pane = readPane(rawPane);
        if (pane) panes[paneId] = pane;
      }
      const ids = Object.keys(panes);
      if (ids.length === 0) continue;
      const tree = readTree(entry.tree);
      const leaves = listPanes(tree);
      const intact =
        tree !== null &&
        leaves.length === ids.length &&
        leaves.every((leaf) => leaf in panes);
      list.push({ ...base, kind: "deck", panes, tree: intact ? tree : gridOf(ids) });
    } else {
      continue;
    }
    seen.add(id);
    if (list.length >= CLOSED_KEPT) break;
  }
  return list;
}
