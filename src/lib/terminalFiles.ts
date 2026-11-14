/**
 * What a terminal pane does with the files its output names: opens them.
 *
 * `terminalLinks.ts` is the pure half — what counts as a path, and what it
 * means. This is the half that asks Rust and moves the app.
 *
 * A file inside the pane's project opens in Keel's editor, at the line when one
 * was printed. Only the main window keeps editors, so a screen asks it to. A
 * file anywhere else opens with the system, except one that would run: that is
 * shown in its folder instead.
 */

import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";

import { invoke } from "./invoke.ts";
import { askMain, inScreen, runsInMain } from "./mirror.ts";
import { errorMessage } from "./preview.ts";
import { MAIN_WINDOW } from "./screens.ts";
import {
  createProber,
  isRunnable,
  pathCandidates,
  pickLinks,
  relativeTo,
  type PathMatch,
} from "./terminalLinks.ts";
import type { Project } from "./types.ts";
import { focusWindow } from "./windows.ts";
import { deckOfPane, useKeel } from "../state/store.ts";
import { useWorkspace } from "../state/workspace.ts";

export const isWindows =
  typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** A path that is there, as Rust found it: absolute and canonical. */
export interface ProbedPath {
  path: string;
  dir: boolean;
}

const probe = createProber<ProbedPath>(
  (paths) => invoke<(ProbedPath | null)[]>("terminal_path_probe", { paths }),
  { key: (path) => (isWindows ? path.toLowerCase() : path) },
);

function nameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** Where a pane's shell is, and the project it belongs to. */
export function paneContext(paneId: string): { project: Project; cwd: string } | null {
  for (const project of useKeel.getState().projects) {
    const pane = deckOfPane(project, paneId)?.panes[paneId];
    if (pane) return { project, cwd: pane.cwd ?? project.path };
  }
  return null;
}

/** A path in a pane's output that names a file. */
export interface FoundFile {
  match: PathMatch;
  path: string;
  /** Opens in the editor rather than with the system. */
  inProject: boolean;
}

/**
 * Of the paths found in some of a pane's output, the files that exist —
 * relative ones looked for in the shell's folder, then in the project's.
 */
export async function resolveFiles(
  paneId: string,
  matches: readonly PathMatch[],
): Promise<FoundFile[]> {
  if (matches.length === 0) return [];
  const where = paneContext(paneId);
  const root = where?.project.path ?? null;
  const spellings = matches.map((match) =>
    pathCandidates(match.path, { cwd: where?.cwd ?? null, root, windows: isWindows }),
  );
  const answers = await probe(spellings.flat());
  const found = matches.map((match, index) => {
    for (const spelling of spellings[index] ?? []) {
      const answer = answers.get(spelling);
      if (answer && !answer.dir) return { match, target: { spelling, real: answer.path } };
    }
    return { match, target: null };
  });
  return pickLinks(found).map(({ match, target }) => {
    const inside = (path: string) => root !== null && relativeTo(path, root, isWindows) !== null;
    // The real name first. A project opened through a junction or a `subst`
    // drive has real names outside its folder, and is reached by the spelling.
    if (inside(target.real)) return { match, path: target.real, inProject: true };
    if (inside(target.spelling)) return { match, path: target.spelling, inProject: true };
    return { match, path: target.real, inProject: false };
  });
}

const OPEN_IN_EDITOR = "openTerminalFile";

/** In the main window: show a project file in the editor. */
function openInEditor(projectId: string, rel: string, line: number | null, column: number | null) {
  const keel = useKeel.getState();
  const project = keel.projects.find((item) => item.id === projectId);
  if (!project) return;
  if (keel.activeProjectId !== projectId) keel.selectProject(projectId);
  // The inspector follows the active project on its next render; the file is
  // opened now, against the same folder.
  const workspace = useWorkspace.getState();
  if (workspace.root !== project.path) workspace.setRoot(project.path);
  void (line ? workspace.openFileAt(rel, line, column ?? undefined) : workspace.openFile(rel));
  if (typeof document !== "undefined" && !document.hasFocus()) {
    void focusWindow(MAIN_WINDOW).catch(() => {});
  }
}

runsInMain(OPEN_IN_EDITOR, openInEditor);

/** With the system: its default app, or its folder when opening it would run it. */
function openWithSystem(path: string) {
  const opening = isRunnable(path) ? revealItemInDir(path) : openPath(path);
  void opening.catch((error: unknown) =>
    toast.error(`Couldn't open ${nameOf(path)}: ${errorMessage(error)}`),
  );
}

/** Open a file a pane pointed at: in the editor when it is in the pane's project. */
export function openPaneFile(paneId: string, path: string, line?: number, column?: number) {
  const where = paneContext(paneId);
  const rel = where ? relativeTo(path, where.project.path, isWindows) : null;
  if (!where || !rel) {
    openWithSystem(path);
    return;
  }
  const args = [where.project.id, rel.replace(/\\/g, "/"), line ?? null, column ?? null] as const;
  if (inScreen()) askMain(OPEN_IN_EDITOR, [...args]);
  else openInEditor(...args);
}

/** An absolute path from a link that was not checked when drawn (an OSC 8 `file:` link). */
export async function openPaneFileAt(
  paneId: string,
  path: string,
  line?: number,
  column?: number,
): Promise<void> {
  const found = (await probe([path])).get(path);
  if (!found || found.dir) {
    toast.error(`Couldn't find ${nameOf(path)}`);
    return;
  }
  openPaneFile(paneId, found.path, line, column);
}

export function openWebLink(url: string) {
  void openUrl(url).catch(() => toast.error("Couldn't open that link"));
}
