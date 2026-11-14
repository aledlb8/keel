/**
 * What a terminal pane does with files: open the ones its output names, and
 * turn files it is handed into paths it can type.
 *
 * `terminalLinks.ts` is the pure half — what counts as a path, and what it
 * means. This is the half that asks Rust and moves the app.
 *
 * A file inside an open project — the pane's own, or any other — opens in
 * Keel's editor, at the line when one was printed. Only the main window keeps
 * editors, so a screen asks it to. A file anywhere else opens with the system
 * when it is a document or a picture, and is shown in its folder otherwise
 * (`fileOpening`).
 */

import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";

import { invoke } from "./invoke.ts";
import { askMain, inScreen, runsInMain } from "./mirror.ts";
import { errorMessage } from "./preview.ts";
import { MAIN_WINDOW } from "./screens.ts";
import {
  createProber,
  fileOpening,
  formatDroppedPaths,
  isImageFile,
  pathCandidates,
  pickLinks,
  projectHolding,
  type FileOpening,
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
  /** Inside the folders the system opener may open and reveal (the capability's scope). */
  openable: boolean;
}

/** Matches the cap in `terminal_files.rs`. */
export const IMAGE_MAX_BYTES = 32 * 1024 * 1024;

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

/** A file a pane pointed at, and what opening it does. */
export interface PaneFile {
  /** The name to open it by. */
  path: string;
  /** The open project it is in, and where in it; null outside every one. */
  project: { id: string; rel: string } | null;
  opening: FileOpening;
}

/** A path in a pane's output that names a file. */
export interface FoundFile extends PaneFile {
  match: PathMatch;
}

/**
 * What a file that exists, by the spelling that found it, is to a pane. Null
 * when Keel can do nothing with it: outside every project, and outside the
 * folders the system opener may touch (a drive of its own, Program Files).
 * Such a file is not offered as a link at all.
 */
function paneFile(paneId: string, found: ProbedPath, spelling: string): PaneFile | null {
  // The real name first (see `projectHolding`).
  const holder = projectHolding(
    [found.path, spelling],
    useKeel.getState().projects,
    paneContext(paneId)?.project.id ?? null,
    isWindows,
  );
  if (holder) {
    return {
      path: holder.path,
      project: { id: holder.project.id, rel: holder.rel },
      opening: "editor",
    };
  }
  const opening = fileOpening(found.path, { inProject: false, openable: found.openable });
  return opening ? { path: found.path, project: null, opening } : null;
}

/** Said of a file that is there but out of Keel's reach. */
function outOfReach(path: string): string {
  return `Couldn't open ${nameOf(path)}: Keel only opens files in your projects and your user folder`;
}

/** Each match's file, if there is one: Rust's answer, and the spelling that found it. */
async function locate(
  paneId: string,
  matches: readonly PathMatch[],
): Promise<{ match: PathMatch; found: { file: ProbedPath; spelling: string } | null }[]> {
  if (matches.length === 0) return [];
  const where = paneContext(paneId);
  const root = where?.project.path ?? null;
  const spellings = matches.map((match) =>
    pathCandidates(match.path, { cwd: where?.cwd ?? null, root, windows: isWindows }),
  );
  const answers = await probe(spellings.flat());
  return matches.map((match, index) => {
    for (const spelling of spellings[index] ?? []) {
      const file = answers.get(spelling);
      if (file && !file.dir) return { match, found: { file, spelling } };
    }
    return { match, found: null };
  });
}

/** The links among located files: the ones Keel can open, longest first where two overlap. */
function linksAmong(
  paneId: string,
  located: Awaited<ReturnType<typeof locate>>,
): FoundFile[] {
  const found = located.map(({ match, found }) => ({
    match,
    target: found ? paneFile(paneId, found.file, found.spelling) : null,
  }));
  return pickLinks(found).map(({ match, target }) => ({ match, ...target }));
}

/**
 * Of the paths found in some of a pane's output, the files that exist and
 * that Keel can open — relative ones looked for in the shell's folder, then
 * in the project's.
 */
export async function resolveFiles(
  paneId: string,
  matches: readonly PathMatch[],
): Promise<FoundFile[]> {
  return linksAmong(paneId, await locate(paneId, matches));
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

/**
 * Open a file a pane pointed at: in the editor when it is in an open project,
 * otherwise with its default program or in its folder (`fileOpening`).
 */
export function openPaneFile(file: PaneFile, line?: number, column?: number) {
  if (file.project) {
    const { id, rel } = file.project;
    const args = [id, rel.replace(/\\/g, "/"), line ?? null, column ?? null] as const;
    if (inScreen()) askMain(OPEN_IN_EDITOR, [...args]);
    else openInEditor(...args);
    return;
  }
  const opening = file.opening === "open" ? openPath(file.path) : revealItemInDir(file.path);
  void opening.catch((error: unknown) =>
    toast.error(`Couldn't open ${nameOf(file.path)}: ${errorMessage(error)}`),
  );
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
  // Drawn by the program rather than by Keel, so it can point out of reach.
  const file = paneFile(paneId, found, path);
  if (file) openPaneFile(file, line, column);
  else toast.error(outOfReach(found.path));
}

/** The first file a selection names, for "Open in editor". */
export async function openSelectedPath(paneId: string, matches: readonly PathMatch[]): Promise<void> {
  const located = await locate(paneId, matches);
  const best = [...linksAmong(paneId, located)].sort(
    (a, b) => b.match.end - b.match.start - (a.match.end - a.match.start),
  )[0];
  if (best) {
    openPaneFile(best, best.match.line, best.match.column);
    return;
  }
  const there = located.find((item) => item.found)?.found;
  toast.error(there ? outOfReach(there.file.path) : "Couldn't find that file");
}

export function openWebLink(url: string) {
  void openUrl(url).catch(() => toast.error("Couldn't open that link"));
}

/** Save an image a pane was handed where Keel keeps them; resolves to its path. */
async function saveImage(file: Blob): Promise<string> {
  if (file.size > IMAGE_MAX_BYTES) throw new Error("it is larger than 32 MB");
  const bytes = new Uint8Array(await file.arrayBuffer());
  return invoke<string>("terminal_image_save", bytes);
}

/** The files on a clipboard or in a drop. Read while the event is live. */
export function filesOf(data: DataTransfer): File[] {
  const files = Array.from(data.files);
  if (files.length > 0) return files;
  return Array.from(data.items)
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/**
 * Type files from outside Keel into a pane. The webview hands over their bytes
 * but never where they live, so images are saved as files of Keel's own and
 * typed as those paths; anything else cannot be, and gets a word about the
 * file tree instead.
 */
export async function pasteFiles(
  paneId: string,
  files: readonly File[],
  paste: (text: string) => void,
): Promise<void> {
  const images = files.filter(isImageFile);
  if (images.length < files.length) {
    toast.info(
      images.length > 0
        ? "Only the images were added. Drag other files in from the file tree."
        : "Only images can come in from outside Keel. Drag other files in from the file tree.",
    );
  }
  const saved: string[] = [];
  for (const image of images) {
    try {
      saved.push(await saveImage(image));
    } catch (error) {
      toast.error(`Couldn't add ${image.name || "the image"}: ${errorMessage(error)}`);
    }
  }
  if (saved.length > 0) paste(formatDroppedPaths(saved, paneContext(paneId)?.cwd ?? null, isWindows));
}

/** Type paths dragged from the file tree or the changes list into a pane. */
export function pastePaths(paneId: string, paths: readonly string[], paste: (text: string) => void) {
  if (paths.length === 0) return;
  paste(formatDroppedPaths(paths, paneContext(paneId)?.cwd ?? null, isWindows));
}
