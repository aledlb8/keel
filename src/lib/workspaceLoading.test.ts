import assert from "node:assert/strict";
import { beforeEach, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { registerEditorView } from "./editorViews.ts";
import { diffTabId, FS_GIT_GAP_MS, fileTabId, unsavedFiles, unsavedFilesAll, useWorkspace } from "../state/workspace.ts";
import type { GitDiff, GitStatus, PrList, WorkspaceEntry } from "./workspace.ts";

const state = useWorkspace.getState;
const status: GitStatus = {
  git: true, repo: true, branch: "main", detached: false,
  upstream: null, ahead: 0, behind: 0, files: [],
};
const branches = { current: "main", detached: false, items: [] };
const prs: PrList = { available: true, items: [], error: null };
const diff: GitDiff = { path: "a.ts", binary: false, hunks: [] };
const contents = { text: "hello", size: 5, binary: false, truncated: false, mtimeMs: 1 };

const entry = (rel: string, kind: "file" | "dir"): WorkspaceEntry => ({
  name: rel.slice(rel.lastIndexOf("/") + 1),
  rel,
  kind,
  size: kind === "file" ? 1 : null,
});
const file = (rel: string) => entry(rel, "file");
const dir = (rel: string) => entry(rel, "dir");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(async () => {
  Object.assign(globalThis, { window: {} });
  state().setRoot(null);
  // The chosen tab survives project switches now, so put it back for each test.
  state().setTab("files");
  mockIPC((cmd) => cmd === "git_status" ? status : []);
  state().setRoot("project-a");
  await state().refreshGit();
});

it("coalesces repeated status polls while Git is slow", async () => {
  const pending = deferred<GitStatus>();
  let calls = 0;
  mockIPC(() => { calls++; return pending.promise; });
  const requests = Array.from({ length: 10 }, () => state().refreshGit());
  await tick();
  assert.equal(calls, 1);
  assert.equal(state().gitLoading, true);
  pending.resolve(status);
  await Promise.all(requests);
  assert.equal(state().gitLoading, false);
});

it("does not request folded metadata when selecting Git", async () => {
  const calls: string[] = [];
  mockIPC((cmd) => { calls.push(cmd); return status; });
  state().setTab("git");
  await state().refreshMeta();
  assert.deepEqual(calls, []);
});

it("keeps the panel you picked as you switch projects, and a diff does not take it away", async () => {
  state().setTab("git");
  state().setRoot("project-b");
  assert.equal(state().tab, "git");
  await state().openDiff("a.ts", false);
  assert.equal(state().tab, "git");
});

it("publishes branches and history while pull requests are still pending", async () => {
  const pending = deferred<PrList>();
  mockIPC((cmd) => {
    if (cmd === "git_branches") return branches;
    if (cmd === "git_log") return [];
    if (cmd === "pr_list") return pending.promise;
    throw new Error(cmd);
  });
  const request = state().refreshPrs();
  await Promise.all([state().refreshBranches(), state().refreshHistory()]);
  assert.deepEqual(state().branches, branches);
  assert.deepEqual(state().commits, []);
  assert.equal(state().prs, null);
  assert.equal(state().metaLoading.prs, true);
  pending.resolve(prs);
  await request;
});

it("ignores old status and metadata even when returning to the same project", async () => {
  const oldStatus = deferred<GitStatus>();
  const oldBranches = deferred<typeof branches>();
  mockIPC((cmd) => cmd === "git_status" ? oldStatus.promise : oldBranches.promise);
  const statusRequest = state().refreshGit();
  const branchRequest = state().refreshBranches();
  await tick();
  mockIPC((cmd) => cmd === "git_status" ? status : []);
  state().setRoot("project-b");
  state().setRoot("project-a");
  await state().refreshGit();
  oldStatus.resolve({ ...status, branch: "stale" });
  oldBranches.resolve(branches);
  await Promise.all([statusRequest, branchRequest]);
  assert.equal(state().git?.branch, "main");
  assert.equal(state().branches, null);
  assert.deepEqual(state().metaLoading, {});
});

it("reports a metadata failure and clears it on retry", async () => {
  mockIPC(() => Promise.reject("Unable to read history"));
  await state().refreshHistory();
  assert.equal(state().metaErrors.history, "Unable to read history");
  assert.equal(state().metaLoading.history, false);
  assert.equal(state().commits, null);
  mockIPC(() => []);
  await state().refreshHistory();
  assert.equal(state().metaErrors.history, null);
  assert.deepEqual(state().commits, []);
});

it("opens a diff immediately, coalesces clicks, and never steals focus on completion", async () => {
  const pending = deferred<GitDiff>();
  let diffCalls = 0;
  mockIPC((cmd) => {
    if (cmd === "git_diff") { diffCalls++; return pending.promise; }
    return contents;
  });
  const request = state().openDiff("a.ts", false);
  assert.equal(state().activeEditor, diffTabId("a.ts", false));
  assert.equal(state().editorLoading[diffTabId("a.ts", false)], true);
  await state().openDiff("a.ts", false);
  await state().openFile("b.ts");
  pending.resolve(diff);
  await request;
  assert.equal(diffCalls, 1);
  assert.equal(state().editors.length, 2);
  assert.equal(state().activeEditor, fileTabId("b.ts"));
  assert.equal(state().editorLoading[diffTabId("a.ts", false)], false);
});

it("ignores a file read completed after its tab was closed and reopened", async () => {
  const pending = deferred<typeof contents>();
  mockIPC(() => pending.promise);
  const request = state().openFile("a.ts");
  await tick();
  state().closeEditor(fileTabId("a.ts"));
  mockIPC(() => ({ ...contents, text: "new" }));
  await state().openFile("a.ts");
  pending.resolve(contents);
  await request;
  assert.equal(state().buffers[fileTabId("a.ts")], "new");
  assert.equal(state().editors.length, 1);
});

it("cannot save an empty buffer while its file is still loading", async () => {
  const pending = deferred<typeof contents>();
  const writes: string[] = [];
  mockIPC((cmd) => {
    if (cmd === "workspace_read") return pending.promise;
    writes.push(cmd);
  });
  const request = state().openFile("a.ts");
  await state().saveActive();
  assert.deepEqual(writes, []);
  pending.resolve(contents);
  await request;
});

it("keeps failed editors retryable and ignores diffs from an old project", async () => {
  mockIPC(() => Promise.reject("Cannot read file"));
  await state().openFile("a.ts");
  assert.equal(state().editorLoading[fileTabId("a.ts")], false);
  assert.equal(state().editorErrors[fileTabId("a.ts")], "Cannot read file");
  mockIPC(() => contents);
  await state().openFile("a.ts");
  assert.equal(state().editorErrors[fileTabId("a.ts")], null);
  const pending = deferred<GitDiff>();
  mockIPC(() => pending.promise);
  const request = state().openDiff("a.ts", false);
  await tick();
  mockIPC((cmd) => cmd === "git_status" ? status : []);
  state().setRoot("project-b");
  pending.resolve(diff);
  await request;
  assert.deepEqual(state().editors, []);
  assert.deepEqual(state().diffs, {});
});

it("reads fresh status after a mutation and releases busy without waiting for GitHub", async () => {
  const oldStatus = deferred<GitStatus>();
  const pendingPrs = deferred<PrList>();
  let statusCalls = 0;
  let stageCalls = 0;
  mockIPC((cmd) => {
    if (cmd === "git_status") return ++statusCalls === 1 ? oldStatus.promise : status;
    if (cmd === "pr_list") return pendingPrs.promise;
    if (cmd === "git_stage") { stageCalls++; return; }
    throw new Error(cmd);
  });
  const poll = state().refreshGit();
  const prRequest = state().refreshPrs();
  await tick();
  const stage = state().stage(["a.ts"]);
  await state().stage(["a.ts"]);
  await tick();
  assert.equal(stageCalls, 1);
  oldStatus.resolve({ ...status, branch: "old" });
  await Promise.all([poll, stage]);
  assert.equal(statusCalls, 2);
  assert.equal(state().git?.branch, "main");
  assert.equal(state().busy, false);
  pendingPrs.resolve(prs);
  await prRequest;
  await tick();
});

it("sends each hunk's fingerprint with picked lines, and redraws the diff after", async () => {
  const hunk = {
    header: "@@ -1,1 +1,1 @@", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1,
    lines: [], fingerprint: "abc123",
  };
  let applied: Record<string, unknown> | null = null;
  let diffs = 0;
  mockIPC((cmd, args) => {
    if (cmd === "git_diff") { diffs++; return { ...diff, hunks: [hunk] }; }
    if (cmd === "git_apply_lines") { applied = args as Record<string, unknown>; return "Staged"; }
    if (cmd === "git_status") return status;
    return [];
  });
  await state().openDiff("a.ts", false);
  const drawn = { hunks: state().diffs[diffTabId("a.ts", false)]!.hunks, context: 3 };
  await state().applyLines(diffTabId("a.ts", false), "stage", [{ hunk: 0, lines: [0] }], drawn);
  assert.deepEqual(applied!.headers, ["@@ -1,1 +1,1 @@"]);
  assert.deepEqual(applied!.fingerprints, ["abc123"]);
  await tick();
  assert.equal(diffs, 2);
});

it("discards against the diff the lines were picked from, never one redrawn since", async () => {
  const hunk = (header: string, fingerprint: string) => ({
    header, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [], fingerprint,
  });
  const picked = [hunk("@@ -1,1 +1,1 @@", "old-one"), hunk("@@ -9,1 +9,1 @@", "old-two")];
  const redrawn = [hunk("@@ -1,1 +1,1 @@", "agent-one"), hunk("@@ -9,1 +9,2 @@", "agent-two")];
  let applied: Record<string, unknown> | null = null;
  let served = picked;
  mockIPC((cmd, args) => {
    if (cmd === "git_diff") return { ...diff, hunks: served };
    if (cmd === "git_apply_lines") { applied = args as Record<string, unknown>; return "Discarded"; }
    if (cmd === "git_status") return status;
    return [];
  });
  const id = diffTabId("a.ts", false);
  await state().openDiff("a.ts", false);
  // "Discard hunk" on the second hunk: what the view held when it was clicked.
  const drawn = { hunks: state().diffs[id]!.hunks, context: 3 };
  // While the dialog is open an agent edits the file and the view redraws.
  served = redrawn;
  await state().refreshDiff(id);
  assert.equal(state().diffs[id]!.hunks[1]!.fingerprint, "agent-two");

  await state().applyLines(id, "discard", [{ hunk: 1 }], drawn);
  // Rust gets the old diff's headers and fingerprints, finds the file has
  // moved on, and refuses — instead of discarding the agent's new lines.
  assert.deepEqual(applied!.headers, ["@@ -1,1 +1,1 @@", "@@ -9,1 +9,1 @@"]);
  assert.deepEqual(applied!.fingerprints, ["old-one", "old-two"]);
});

it("reads a renamed file's turn diff from both names when its tab is read again", async () => {
  let asked: Record<string, unknown> | null = null;
  mockIPC((cmd, args) => {
    if (cmd === "checkpoint_diff") { asked = args as Record<string, unknown>; return diff; }
    if (cmd === "git_status") return status;
    return [];
  });
  // What an editor pane asks for when it shows the tab again — after a
  // project switch, or a restart — from the tab as the layout keeps it.
  await state().ensureDocument({
    kind: "diff", rel: "new.ts", staged: false, base: "a".repeat(40), rev: "b".repeat(40), origPath: "old.ts",
  });
  assert.equal(asked!.path, "new.ts");
  assert.equal(asked!.origPath, "old.ts");
});

it("redraws an open diff when its file is rewritten without the status changing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000_000 });
  let diffs = 0;
  mockIPC((cmd) => {
    if (cmd === "git_diff") { diffs++; return diff; }
    if (cmd === "git_status") return status;
    return [];
  });
  await state().openDiff("a.ts", false);
  assert.equal(diffs, 1);
  state().applyFsChange("project-a", ["a.ts"], true);
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(diffs, 2);
  // Another file's write leaves it be.
  t.mock.timers.tick(FS_GIT_GAP_MS);
  state().applyFsChange("project-a", ["b.ts"], true);
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(diffs, 2);
});

function ipc(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  mockIPC((cmd, args) => {
    const handler = handlers[cmd];
    if (handler) return handler(args as Record<string, unknown>);
    if (cmd === "git_status") return status;
    return [];
  });
}

it("does not write a truncated file and skips a generic save error", async () => {
  const writes: string[] = [];
  ipc({
    workspace_read: () => ({ ...contents, truncated: true, text: "partial" }),
    workspace_write: () => {
      writes.push("workspace_write");
    },
  });
  await state().openFile("big.ts");
  await state().saveTab(fileTabId("big.ts"));
  assert.deepEqual(writes, []);
});

it("never writes a file that isn't UTF-8 back over itself", async () => {
  const writes: string[] = [];
  ipc({
    workspace_read: () => ({ ...contents, lossy: true, text: "caf�" }),
    workspace_write: () => {
      writes.push("workspace_write");
    },
  });
  await state().openFile("latin1.txt");
  state().setBuffer(fileTabId("latin1.txt"), "café");
  await state().saveTab(fileTabId("latin1.txt"));
  assert.deepEqual(writes, []);
});

it("passes the snapshot mtime when saving and stores the new one", async () => {
  const writes: Record<string, unknown>[] = [];
  ipc({
    workspace_read: () => ({ ...contents, mtimeMs: 42 }),
    workspace_write: (args) => {
      writes.push(args);
      return 99;
    },
  });
  await state().openFile("a.ts");
  await state().saveTab(fileTabId("a.ts"));
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.expectedMtimeMs, 42);
  assert.equal(state().snapshots[fileTabId("a.ts")]?.mtimeMs, 99);
  assert.equal(state().originals[fileTabId("a.ts")], "hello");
});

it("holds a CRLF file as LF, stays clean, and saves it back as CRLF", async () => {
  const writes: Record<string, unknown>[] = [];
  let disk = "one\r\ntwo\r\n";
  ipc({
    workspace_read: () => ({ ...contents, text: disk, mtimeMs: disk.length }),
    workspace_write: (args) => {
      writes.push(args);
      return 7;
    },
  });
  await state().openFile("a.ts");
  const id = fileTabId("a.ts");
  assert.equal(state().buffers[id], "one\ntwo\n");
  assert.deepEqual(unsavedFiles(), []);

  // An agent rewrites it, still CRLF: the clean tab follows without going dirty.
  disk = "one\r\ntwo\r\nthree\r\n";
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  await tick();
  assert.equal(state().buffers[id], "one\ntwo\nthree\n");
  assert.deepEqual(unsavedFiles(), []);

  state().setBuffer(id, "one\nTWO\nthree\n");
  await state().saveTab(id);
  assert.equal(writes[0]?.contents, "one\r\nTWO\r\nthree\r\n");
  assert.equal(state().originals[id], "one\nTWO\nthree\n");
  assert.deepEqual(unsavedFiles(), []);
});

it("reloads a clean tab when the file changes on disk", async () => {
  let text = "hello";
  ipc({
    workspace_read: () => ({
      ...contents,
      text,
      mtimeMs: text === "hello" ? 1 : 2,
    }),
  });
  await state().openFile("a.ts");
  text = "there";
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  await tick();
  const id = fileTabId("a.ts");
  assert.equal(state().buffers[id], "there");
  assert.equal(state().originals[id], "there");
  assert.equal(state().snapshots[id]?.mtimeMs, 2);
});

it("marks a dirty tab when the file changes on disk and does not clobber it", async () => {
  let disk = contents;
  ipc({ workspace_read: () => disk });
  await state().openFile("a.ts");
  const id = fileTabId("a.ts");
  state().setBuffer(id, "mine");
  disk = { ...contents, text: "theirs", mtimeMs: 2 };
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  await tick();
  assert.equal(state().externalChange[id], "changed");
  assert.equal(state().buffers[id], "mine");
  assert.equal(state().originals[id], "hello");
});

it("does not take your own save for a change on disk, even while typing on", async () => {
  let disk = contents;
  const write = deferred<number>();
  ipc({
    workspace_read: () => disk,
    workspace_write: (args) => {
      // The watcher can see the file before the save call returns.
      disk = { ...contents, text: String(args.contents), mtimeMs: 5 };
      return write.promise;
    },
  });
  await state().openFile("a.ts");
  const id = fileTabId("a.ts");
  state().setBuffer(id, "saved");
  const saving = state().saveTab(id);
  await tick();
  state().setBuffer(id, "saved, then more");
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  await tick();
  assert.equal(state().externalChange[id], undefined);
  write.resolve(5);
  await saving;
  // And once it has landed.
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  await tick();
  assert.equal(state().externalChange[id], undefined);
  assert.equal(state().buffers[id], "saved, then more");
});

it("keeps unsaved edits on screen when their file is deleted", async () => {
  let unreadable = false;
  let exists = true;
  ipc({
    workspace_read: () => (unreadable ? Promise.reject("cannot read") : contents),
    workspace_mtimes: () => [exists ? 7 : null],
  });
  await state().openFile("a.ts");
  const id = fileTabId("a.ts");
  state().setBuffer(id, "mine");

  // Held by a writer for a moment: not news.
  unreadable = true;
  state().applyFsChange("project-a", ["a.ts"], false);
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(state().externalChange[id], undefined);

  exists = false;
  state().applyFsChange("project-a", ["a.ts"], false);
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(state().externalChange[id], "deleted");
  assert.equal(state().editorErrors[id], null);
  assert.equal(state().buffers[id], "mine");
});

it("refuses a save over a changed file until you pick, and keep mine then overwrites", async () => {
  let disk = { ...contents, mtimeMs: 1 };
  const writes: Record<string, unknown>[] = [];
  ipc({
    workspace_read: () => disk,
    workspace_write: (args) => {
      writes.push(args);
      return 9;
    },
  });
  await state().openFile("a.ts");
  const id = fileTabId("a.ts");
  state().setBuffer(id, "mine");
  disk = { ...contents, text: "theirs", mtimeMs: 4 };
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  await tick();
  await state().saveTab(id);
  assert.equal(writes.length, 0);

  await state().keepMine(id);
  assert.equal(state().externalChange[id], undefined);
  assert.equal(state().buffers[id], "mine");
  await state().saveTab(id);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.expectedMtimeMs, 4);
  assert.equal(writes[0]?.contents, "mine");
});

it("reloads from disk over unsaved edits once you agree", async () => {
  let disk = contents;
  ipc({ workspace_read: () => disk });
  // On the window the IPC mock lives on, not a new one.
  Object.assign((globalThis as unknown as { window: object }).window, { confirm: () => true });
  await state().openFile("a.ts");
  const id = fileTabId("a.ts");
  state().setBuffer(id, "mine");
  disk = { ...contents, text: "theirs", mtimeMs: 3 };
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  await tick();
  await state().reloadFromDisk(id);
  assert.equal(state().buffers[id], "theirs");
  assert.equal(state().originals[id], "theirs");
  assert.equal(state().externalChange[id], undefined);
});

it("without a watcher, follows open files whose mtime moved and reads nothing else", async () => {
  const disk: Record<string, { text: string; mtimeMs: number }> = {
    "a.ts": { text: "a1", mtimeMs: 1 },
    "b.ts": { text: "b1", mtimeMs: 1 },
  };
  const reads: string[] = [];
  ipc({
    workspace_read: (args) => {
      const rel = String(args.rel);
      reads.push(rel);
      return { ...contents, ...disk[rel] };
    },
    workspace_mtimes: (args) => (args.rels as string[]).map((rel) => disk[rel]?.mtimeMs ?? null),
  });
  await state().openFile("a.ts");
  await state().openFile("b.ts");
  reads.length = 0;
  disk["b.ts"] = { text: "b2", mtimeMs: 2 };
  await state().pollOpenFiles();
  await tick();
  await tick();
  assert.deepEqual(reads, ["b.ts"]);
  assert.equal(state().buffers[fileTabId("b.ts")], "b2");
  assert.equal(state().buffers[fileTabId("a.ts")], "a1");
  reads.length = 0;
  await state().pollOpenFiles();
  await tick();
  assert.deepEqual(reads, []);
});

it("lists unsaved files in this project and in stashed ones", async () => {
  ipc({ workspace_read: () => contents });
  await state().openFile("a.ts");
  state().setBuffer(fileTabId("a.ts"), "dirty");
  assert.deepEqual(unsavedFiles(), [{ id: fileTabId("a.ts"), name: "a.ts" }]);
  state().setRoot("project-b");
  assert.deepEqual(unsavedFiles(), []);
  assert.deepEqual(unsavedFilesAll(), [{ name: "a.ts" }]);
});

it("queues one fresh git read for changes received during an older read", async () => {
  const pending = deferred<GitStatus>();
  let calls = 0;
  ipc({ git_status: () => ++calls === 1 ? pending.promise : { ...status, branch: "fresh" } });
  const first = state().refreshGit();
  await tick();
  for (let i = 0; i < 5; i++) state().applyFsChange("project-a", [], true);
  pending.resolve({ ...status, branch: "stale" });
  await first;
  await tick();
  assert.equal(calls, 2);
  assert.equal(state().git?.branch, "fresh");
});

it("reads git once for a burst of file changes, and once more after it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let calls = 0;
  ipc({ git_status: () => { calls++; return status; } });
  state().applyFsChange("project-a", ["a.ts"], true);
  await tick();
  assert.equal(calls, 1);
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(50);
    state().applyFsChange("project-a", ["a.ts"], true);
  }
  await tick();
  assert.equal(calls, 1);
  t.mock.timers.tick(FS_GIT_GAP_MS);
  await tick();
  assert.equal(calls, 2);
  // Quiet since: the next change is read at once.
  t.mock.timers.tick(FS_GIT_GAP_MS);
  state().applyFsChange("project-a", ["a.ts"], true);
  await tick();
  assert.equal(calls, 3);
});

it("queues a final editor reload for changes arriving during the first reload", async () => {
  ipc({ workspace_read: () => contents });
  await state().openFile("a.ts");
  const pending = deferred<typeof contents>();
  let calls = 0;
  ipc({ workspace_read: () => ++calls === 1 ? pending.promise : { ...contents, text: "latest", mtimeMs: 3 } });
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  state().applyFsChange("project-a", ["a.ts"], false);
  pending.resolve({ ...contents, text: "older", mtimeMs: 2 });
  await tick();
  await tick();
  assert.equal(calls, 2);
  assert.equal(state().buffers[fileTabId("a.ts")], "latest");
});

it("reloads a file changed while its initial load was still pending", async () => {
  const pending = deferred<typeof contents>();
  let calls = 0;
  ipc({ workspace_read: () => ++calls === 1 ? pending.promise : { ...contents, text: "latest" } });
  const loading = state().openFile("a.ts");
  await tick();
  state().applyFsChange("project-a", ["a.ts"], false);
  pending.resolve(contents);
  await loading;
  await tick();
  assert.equal(calls, 2);
  assert.equal(state().buffers[fileTabId("a.ts")], "latest");
});

it("refreshes the root tree again if an event arrives during its first listing", async () => {
  const pending = deferred<[]>();
  let calls = 0;
  ipc({ workspace_list: () => ++calls === 1 ? pending.promise : [{ name: "new.ts", rel: "new.ts", kind: "file", size: 0 }] });
  state().setRoot("new-project");
  await tick();
  state().applyFsChange("new-project", ["new.ts"], false);
  pending.resolve([]);
  await tick();
  await tick();
  assert.equal(calls, 2);
  assert.equal(state().tree[""]?.[0]?.rel, "new.ts");
});

it("forgets a folder a refresh finds gone instead of asking for it forever", async () => {
  const lists = new Map<string, WorkspaceEntry[] | null>([
    ["", [dir("src")]],
    ["src", [file("src/a.ts")]],
  ]);
  const asked: string[] = [];
  ipc({
    workspace_list: (args) => {
      const rel = String(args.rel);
      asked.push(rel);
      return lists.has(rel) ? (lists.get(rel) as WorkspaceEntry[] | null) : [];
    },
  });
  state().setRoot("gone-project");
  await tick();
  state().toggleExpanded("src");
  await tick();
  assert.deepEqual(state().tree.src?.map((item) => item.rel), ["src/a.ts"]);

  lists.set("src", null);
  state().applyFsChange("gone-project", ["src"], false);
  await tick();
  await tick();
  assert.equal("src" in state().tree, false);
  assert.equal("src" in state().expanded, false);

  const before = asked.length;
  state().applyFsChange("gone-project", ["other.ts"], false);
  await tick();
  await tick();
  assert.ok(!asked.slice(before).includes("src"), "a gone folder is never listed again");
});

it("takes a deleted folder's listing and fold away at once", async () => {
  ipc({
    workspace_list: (args) => {
      const rel = String(args.rel);
      if (rel === "") return [dir("src")];
      if (rel === "src") return [file("src/a.ts")];
      return [];
    },
    workspace_delete: () => [],
  });
  state().setRoot("delete-project");
  await tick();
  state().toggleExpanded("src");
  await tick();
  state().setSelected("src/a.ts");
  assert.ok(state().tree.src);

  await state().deleteEntry("src");
  assert.equal("src" in state().tree, false);
  assert.equal("src" in state().expanded, false);
  assert.equal(state().selectedRel, null);
});

it("asks before a delete takes unsaved edits with it", async () => {
  const deleted: string[] = [];
  let answer = false;
  const asked: string[] = [];
  ipc({
    workspace_read: () => contents,
    workspace_delete: (args) => {
      deleted.push(String(args.rel));
      return [];
    },
  });
  Object.assign((globalThis as unknown as { window: object }).window, {
    confirm: (text: string) => {
      asked.push(text);
      return answer;
    },
  });
  await state().openFile("src/a.ts");
  const id = fileTabId("src/a.ts");
  state().setBuffer(id, "unsaved");

  await state().deleteEntry("src");
  assert.equal(asked.length, 1);
  assert.deepEqual(deleted, []);
  assert.equal(state().buffers[id], "unsaved");

  answer = true;
  await state().deleteEntry("src");
  assert.deepEqual(deleted, ["src"]);
  assert.equal(state().editors.length, 0);
  assert.equal(state().buffers[id], undefined);
});

it("asks before deleting for good what can't go to the Recycle Bin", async () => {
  const calls: { rel: unknown; permanent: unknown }[] = [];
  let answer = false;
  const asked: string[] = [];
  ipc({
    workspace_list: () => [file("disk.iso")],
    // The bin can't take it, so it was left where it was.
    workspace_delete: (args) => {
      calls.push({ rel: args.rel, permanent: args.permanent });
      return args.permanent ? [] : [String(args.rel)];
    },
  });
  Object.assign((globalThis as unknown as { window: object }).window, {
    confirm: (text: string) => {
      asked.push(text);
      return answer;
    },
  });
  await state().loadDir("");

  await state().deleteEntry("disk.iso");
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /can't go to the Recycle Bin, so deleting it can't be undone/);
  assert.deepEqual(calls, [{ rel: "disk.iso", permanent: false }]);

  answer = true;
  await state().deleteEntry("disk.iso");
  assert.deepEqual(calls.slice(1), [
    { rel: "disk.iso", permanent: false },
    { rel: "disk.iso", permanent: true },
  ]);
});

it("discards untracked files the bin can't take only once that is agreed to", async () => {
  const calls: Record<string, unknown>[] = [];
  const asked: string[] = [];
  ipc({
    git_discard: (args) => {
      calls.push(args);
      return args.permanent ? [] : ["disk.iso"];
    },
  });
  Object.assign((globalThis as unknown as { window: object }).window, {
    confirm: (text: string) => {
      asked.push(text);
      return true;
    },
  });
  await state().discard(["disk.iso", "note.txt"]);
  assert.match(asked[0]!, /disk\.iso can't go to the Recycle Bin/);
  assert.deepEqual(
    calls.map((args) => [args.paths, args.permanent]),
    [
      [["disk.iso", "note.txt"], false],
      [["disk.iso"], true],
    ],
  );
});

it("brings back a project's open folders and selection when you return to it", async () => {
  ipc({
    workspace_list: (args) => {
      const rel = String(args.rel);
      if (rel === "") return [dir("src")];
      if (rel === "src") return [file("src/a.ts")];
      return [];
    },
  });
  state().toggleExpanded("src");
  await tick();
  state().setSelected("src/a.ts");
  state().setRoot("project-b");
  assert.deepEqual(state().expanded, {});
  assert.equal(state().selectedRel, null);

  state().setRoot("project-a");
  assert.equal(state().expanded.src, true);
  assert.equal(state().selectedRel, "src/a.ts");
  await tick();
  assert.deepEqual(state().tree.src?.map((item) => item.rel), ["src/a.ts"]);
});

it("forgets a folder that was deleted while you were in another project", async () => {
  const lists = new Map<string, WorkspaceEntry[] | null>([
    ["", [dir("src")]],
    ["src", [file("src/a.ts")]],
  ]);
  ipc({
    workspace_list: (args) => {
      const rel = String(args.rel);
      return lists.has(rel) ? (lists.get(rel) as WorkspaceEntry[] | null) : [];
    },
  });
  state().toggleExpanded("src");
  await tick();
  state().setRoot("project-b");

  lists.set("src", null);
  state().setRoot("project-a");
  await tick();
  await tick();
  assert.equal("src" in state().expanded, false);
  assert.equal("src" in state().tree, false);
});

it("reloads a stashed clean document changed by an agent in a background project", async () => {
  ipc({ workspace_read: () => contents });
  await state().openFile("a.ts");
  state().setRoot("project-b");
  state().applyFsChange("project-a", ["a.ts"], false);
  let calls = 0;
  ipc({ workspace_read: () => { calls++; return { ...contents, text: "fresh" }; } });
  state().setRoot("project-a");
  await state().ensureDocument({ kind: "file", rel: "a.ts", staged: false });
  assert.equal(calls, 1);
  assert.equal(state().buffers[fileTabId("a.ts")], "fresh");
});

it("preserves dirty background documents and marks their external changes", async () => {
  let disk = contents;
  ipc({ workspace_read: () => disk });
  await state().openFile("a.ts");
  state().setBuffer(fileTabId("a.ts"), "my unsaved edits");
  state().setRoot("project-b");
  disk = { ...contents, text: "an agent's edit", mtimeMs: 2 };
  state().applyFsChange("project-a", ["a.ts"], false);
  state().setRoot("project-a");
  assert.equal(state().buffers[fileTabId("a.ts")], "my unsaved edits");
  assert.equal(state().externalChange[fileTabId("a.ts")], "changed");
  await tick();
  await tick();
  assert.equal(state().externalChange[fileTabId("a.ts")], "changed");
});

it("drops a background change flag on return when the disk turns out unchanged", async () => {
  ipc({ workspace_read: () => contents });
  await state().openFile("a.ts");
  state().setBuffer(fileTabId("a.ts"), "my unsaved edits");
  state().setRoot("project-b");
  state().applyFsChange("project-a", ["a.ts"], false);
  state().setRoot("project-a");
  await tick();
  await tick();
  assert.equal(state().externalChange[fileTabId("a.ts")], undefined);
  assert.equal(state().buffers[fileTabId("a.ts")], "my unsaved edits");
});

it("does not stash a stale clean buffer when leaving during its reload", async () => {
  ipc({ workspace_read: () => contents });
  await state().openFile("a.ts");
  const pending = deferred<typeof contents>();
  ipc({ workspace_read: () => pending.promise });
  state().applyFsChange("project-a", ["a.ts"], false);
  await tick();
  state().setRoot("project-b");
  pending.resolve({ ...contents, text: "fresh" });
  await tick();
  ipc({ workspace_read: () => ({ ...contents, text: "fresh" }) });
  state().setRoot("project-a");
  await state().ensureDocument({ kind: "file", rel: "a.ts", staged: false });
  assert.equal(state().buffers[fileTabId("a.ts")], "fresh");
});

function fakeEditor(text: string) {
  return {
    state: EditorState.create({ doc: text }),
    focused: false,
    hasFocus: false,
    dispatch(spec: TransactionSpec) { this.state = this.state.update(spec).state; },
    focus() { this.focused = true; },
  };
}

it("the latest search click wins even when the file has not loaded yet", async () => {
  const pending = deferred<typeof contents>();
  ipc({ workspace_read: () => pending.promise });
  const first = state().openFileAt("a.ts", 2, 1);
  const latest = state().openFileAt("a.ts", 4, 1);
  const text = "one\ntwo\nthree\nfour";
  pending.resolve({ ...contents, text });
  await Promise.all([first, latest]);
  const view = fakeEditor(text);
  const unregister = registerEditorView(fileTabId("a.ts"), view as unknown as EditorView);
  try {
    assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number, 4);
  } finally { unregister(); }
});

it("a late search navigation cannot focus the same filename in another project", async () => {
  const pending = deferred<typeof contents>();
  ipc({ workspace_read: () => pending.promise });
  const navigating = state().openFileAt("a.ts", 2, 1);
  await tick();
  state().setRoot("project-b");
  const view = fakeEditor("one\ntwo");
  const unregister = registerEditorView(fileTabId("a.ts"), view as unknown as EditorView);
  try {
    pending.resolve(contents);
    await navigating;
    assert.equal(view.focused, false);
    assert.equal(view.state.selection.main.head, 0);
  } finally { unregister(); }
});

it("clears old search hits when a new query fails", async () => {
  ipc({ workspace_grep: () => ({ hits: [{ rel: "a.ts", line: 1, column: 1, text: "old" }], truncated: false }) });
  await state().grep("old");
  ipc({ workspace_grep: () => Promise.reject("Invalid search pattern") });
  state().setGrepOption("regex", true);
  await state().grep("[broken");
  assert.equal(state().grepHits, null);
  assert.equal(state().grepError, "Invalid search pattern");
});

it("replaces only the results still on screen", async () => {
  let targets: unknown = null;
  ipc({
    workspace_grep: () => ({
      hits: [
        { rel: "a.ts", line: 1, column: 1, text: "xx" },
        { rel: "a.ts", line: 2, column: 1, text: "xx" },
        { rel: "b.ts", line: 4, column: 1, text: "xx" },
        { rel: "c.ts", line: 9, column: 1, text: "xx" },
      ],
      truncated: false,
    }),
    workspace_replace: (args) => {
      targets = args.targets;
      return { files: 2, replacements: 2, skipped: [] };
    },
  });
  await state().grep("xx");
  state().dismissGrep("a.ts:2");
  state().dismissGrep("b.ts");
  await state().replaceGrep();
  assert.deepEqual(targets, [
    { rel: "a.ts", lines: [1] },
    { rel: "c.ts", lines: [9] },
  ]);
  await state().replaceGrep({ rel: "c.ts" });
  assert.deepEqual(targets, [{ rel: "c.ts", lines: [9] }]);
});

it("invalidates a pending search immediately when the query or regex mode changes", async () => {
  for (const change of [
    () => state().setGrepQuery("new"),
    () => state().setGrepOption("regex", !state().grepOptions.regex),
  ]) {
    const pending = deferred<{ hits: []; truncated: boolean }>();
    ipc({ workspace_grep: () => pending.promise });
    const search = state().grep("old");
    await tick();
    change();
    pending.resolve({ hits: [], truncated: false });
    await search;
    assert.equal(state().grepHits, null);
    assert.equal(state().grepLoading, false);
  }
});

it("reloads only the folders a file change landed in", async () => {
  const listed: string[] = [];
  ipc({
    workspace_list: (args) => {
      const rel = String(args.rel);
      listed.push(rel);
      if (rel === "") return [dir("src"), dir("docs")];
      return [file(`${rel}/a.ts`)];
    },
  });
  await Promise.all(["", "src", "docs"].map((rel) => state().loadDir(rel)));
  listed.length = 0;

  state().applyFsChange("project-a", ["src/a.ts"], false);
  await tick();
  await tick();
  assert.deepEqual(listed, ["src"]);

  listed.length = 0;
  state().applyFsChange("project-a", [""], false);
  await tick();
  await tick();
  assert.deepEqual([...listed].sort(), ["", "docs", "src"]);
});

it("keeps an unchanged listing and status, so nothing redraws", async () => {
  ipc({ workspace_list: () => [file("a.ts")] });
  await state().loadDir("");
  const tree = state().tree;
  await state().loadDir("");
  assert.equal(state().tree, tree);

  const git = state().git;
  await state().refreshGit();
  assert.equal(state().git, git);

  ipc({ git_status: () => ({ ...status, ahead: 1 }) });
  await state().refreshGit();
  assert.notEqual(state().git, git);
  assert.equal(state().git?.ahead, 1);
});
