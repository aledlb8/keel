//! Turn checkpoints: what the work tree held when an agent's turn began and
//! when it ended, so the turn's own changes can be read and taken back.
//!
//! A checkpoint is a commit object no ref points to. It is written through a
//! temporary index: a copy of the repository's real one, byte for byte and
//! with the real one's modification time, so git's stat cache still vouches
//! for every file it already knew and only what changed is read and hashed.
//! `git add --all` into that copy (which respects .gitignore and takes
//! untracked files), `write-tree`, then `commit-tree` with HEAD as parent. The
//! real index, HEAD, branches, the stash and the reflog are never touched, and
//! nothing shows in `git log --all` or any other tool. Git's own gc collects
//! the objects after its grace period, which outlasts any use Keel has for
//! them. Keel keeps the ids; the repository keeps nothing of Keel's.
//!
//! A snapshot is of the folder, not of an agent: two agents working in one
//! repository share every checkpoint. Saying so is the frontend's job.
//!
//! Taking one is bounded. It has a few seconds at most, and only one runs per
//! repository at a time: a turn that finds one running shares it if it began
//! within the last second, and otherwise waits a moment for it and takes its
//! own — going without only once that moment has passed. The panel's live
//! list of a running turn's files takes snapshots too, and gives way to
//! every one of these. Whatever goes wrong — no git, no repository, a merge
//! halfway, a timeout — the turn simply has no checkpoint.
//!
//! Paths in and out are relative to the project folder the frontend names
//! (`--relative`), which may sit below the repository's top.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::git::{
    apply_git_env, git, git_ok_paths, hide_window, parse_diff, parse_numstat, rel_arg, rels,
    repo_operation, unified_arg, user_err, wait_output_timeout, GitDiff, LineStat,
};
use crate::git_ops::{parse_name_status, CommitFile};
use crate::paths::normalize_rel;
use crate::trash::Kept;

/// The most one snapshot may take before the turn goes without. Tests share
/// the machine with hundreds of others, so there the limit only stops a hang;
/// running out of time has a test of its own.
const SNAPSHOT_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_secs(120)
} else {
    Duration::from_secs(5)
};
/// Snapshots of one repository asked for this close together are one snapshot.
const SHARE_WINDOW: Duration = Duration::from_secs(1);
/// How long a turn's start waits for someone else's snapshot to finish
/// before going without: long enough for one of a big repository, short
/// enough that the turn's first edits are unlikely to be in its start.
const START_WAIT: Duration = Duration::from_secs(2);
/// The panel's list of a running turn's files makes do with a snapshot this
/// recent, whoever took it.
const LISTING_FRESH: Duration = Duration::from_secs(5);
/// Files listed for one turn; past this the list says it was cut short.
const MAX_TURN_FILES: usize = 1000;

// ---- Running git ------------------------------------------------------------

/// Git with a deadline, and with `index` in place of the real index when given.
fn git_run(
    cwd: &Path,
    args: &[&str],
    index: Option<&Path>,
    deadline: Instant,
) -> Result<Output, String> {
    git_run_input(cwd, args, index, deadline, None)
}

/// `git_run` with `input` on git's stdin.
fn git_run_input(
    cwd: &Path,
    args: &[&str],
    index: Option<&Path>,
    deadline: Instant,
    input: Option<Vec<u8>>,
) -> Result<Output, String> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err("git timed out".into());
    }
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_git_env(&mut cmd);
    // The checkpoint commits are Keel's, whoever the user is, and a repository
    // with no name configured would otherwise stop `commit-tree` cold.
    for (key, value) in [
        ("GIT_AUTHOR_NAME", "Keel"),
        ("GIT_AUTHOR_EMAIL", "keel@localhost"),
        ("GIT_COMMITTER_NAME", "Keel"),
        ("GIT_COMMITTER_EMAIL", "keel@localhost"),
    ] {
        cmd.env(key, value);
    }
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    hide_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("Could not run git: {err}"))?;
    if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
        // Its own thread, so a full pipe can't stall the wait below.
        std::thread::spawn(move || {
            use std::io::Write;
            let _ = stdin.write_all(&input);
        });
    }
    wait_output_timeout(child, left, "git")
}

fn stdout_ok(output: Output, what: &str) -> Result<String, String> {
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    Err(gone_or(user_err(&output.stderr), what))
}

/// A checkpoint whose objects git has since collected says so in words.
fn gone_or(err: String, what: &str) -> String {
    let lower = err.to_ascii_lowercase();
    if lower.contains("bad object")
        || lower.contains("not a valid object")
        || lower.contains("unable to read tree")
        || lower.contains("bad revision")
        || lower.contains("unknown revision")
    {
        return "This turn's checkpoint is no longer in the repository.".into();
    }
    if err.is_empty() {
        format!("git {what} failed")
    } else {
        err
    }
}

/// An object id, and nothing git could read as an option or a revision range.
fn checked_oid(value: &str) -> Result<&str, String> {
    let value = value.trim();
    if (4..=64).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(value)
    } else {
        Err("That is not a checkpoint.".into())
    }
}

fn full_oid(text: &str) -> Result<String, String> {
    let text = text.trim();
    if (text.len() == 40 || text.len() == 64) && text.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(text.to_string())
    } else {
        Err(format!(
            "git answered with {text:?} instead of an object id"
        ))
    }
}

/// What went wrong, short enough to follow "No checkpoint: ".
fn plain(err: String) -> String {
    if err.contains("timed out") {
        "git took too long".into()
    } else {
        err
    }
}

// ---- Where the work tree is ---------------------------------------------------

/// A work tree, as git names its parts.
pub(crate) struct Repo {
    /// Its top folder, as git prints it.
    top: String,
    git_dir: PathBuf,
    /// This work tree's own index: a linked worktree has one of its own.
    index: PathBuf,
}

fn locate(folder: &Path, deadline: Instant) -> Result<Option<Repo>, String> {
    let out = git_run(
        folder,
        &[
            "rev-parse",
            "--is-inside-work-tree",
            "--show-toplevel",
            "--absolute-git-dir",
            "--git-path",
            "index",
        ],
        None,
        deadline,
    )?;
    // Not a repository, a bare one, or the inside of a `.git` folder: none of
    // them has a work tree to snapshot.
    if !out.status.success() {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines().map(str::trim);
    if lines.next() != Some("true") {
        return Ok(None);
    }
    let (Some(top), Some(git_dir), Some(index)) = (lines.next(), lines.next(), lines.next()) else {
        return Ok(None);
    };
    let index = PathBuf::from(index);
    // `--git-path` answers relative to where git was asked.
    let index = if index.is_absolute() {
        index
    } else {
        folder.join(index)
    };
    Ok(Some(Repo {
        top: top.to_string(),
        git_dir: PathBuf::from(git_dir),
        index,
    }))
}

fn require_repo(root: &Path, deadline: Instant) -> Result<Repo, String> {
    locate(root, deadline)?.ok_or_else(|| "This folder isn't in a git repository.".to_string())
}

// ---- Taking a snapshot --------------------------------------------------------

/// A copy of a repository's index for one snapshot, removed with its folder.
struct TempIndex {
    dir: PathBuf,
    file: PathBuf,
}

impl TempIndex {
    /// A place for an index that does not exist yet.
    fn fresh() -> Result<Self, String> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "keel-checkpoint-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir)
            .map_err(|err| format!("Could not make a temporary index: {err}"))?;
        Ok(Self {
            file: dir.join("index"),
            dir,
        })
    }

    fn copy_of(real: &Path) -> Result<Self, String> {
        let temp = Self::fresh()?;
        // The time first: if the index is replaced between the two reads, the
        // copy is newer than its date says, and git only checks more files.
        let modified = std::fs::metadata(real).and_then(|meta| meta.modified());
        match std::fs::read(real) {
            Ok(bytes) => {
                std::fs::write(&temp.file, bytes)
                    .map_err(|err| format!("Could not copy the index: {err}"))?;
                // Git trusts a file's cached stat only when the file is older
                // than the index that cached it ("racily clean"). A copy dated
                // now would vouch for files changed in the same second as the
                // real index was written; dated the same, it judges the same.
                let modified =
                    modified.map_err(|err| format!("Could not read the index's date: {err}"))?;
                std::fs::File::options()
                    .write(true)
                    .open(&temp.file)
                    .and_then(|file| file.set_modified(modified))
                    .map_err(|err| format!("Could not date the index copy: {err}"))?;
            }
            // Nothing ever staged: git starts from an empty index.
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("Could not read the index: {err}")),
        }
        Ok(temp)
    }
}

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[derive(Debug, Clone)]
struct Snapshot {
    commit: String,
    tree: String,
    /// HEAD's commit when it was taken; none before the first commit.
    head: Option<String>,
}

fn snapshot(repo: &Repo, deadline: Instant) -> Result<Snapshot, String> {
    let top = Path::new(&repo.top);
    let temp = TempIndex::copy_of(&repo.index)?;
    let added = git_run(
        top,
        &["add", "--all", "--ignore-errors"],
        Some(&temp.file),
        deadline,
    )?;
    // `--ignore-errors` carries on past a file it can't read — one another
    // program holds open — and says so with status 1. That file keeps what
    // the index had for it. Anything worse is 128.
    if !matches!(added.status.code(), Some(0 | 1)) {
        return Err(gone_or(user_err(&added.stderr), "add"));
    }
    let tree = full_oid(&stdout_ok(
        git_run(top, &["write-tree"], Some(&temp.file), deadline)?,
        "write-tree",
    )?)?;
    let head = git_run(
        top,
        &["rev-parse", "--verify", "-q", "HEAD^{commit}"],
        None,
        deadline,
    )?;
    let head = head
        .status
        .success()
        .then(|| full_oid(&String::from_utf8_lossy(&head.stdout)).ok())
        .flatten();
    let commit = commit_tree(top, &tree, head.as_deref(), deadline)?;
    Ok(Snapshot { commit, tree, head })
}

/// A checkpoint commit of `tree`, its parent `head`.
fn commit_tree(
    top: &Path,
    tree: &str,
    head: Option<&str>,
    deadline: Instant,
) -> Result<String, String> {
    let mut args = vec!["-c", "commit.gpgSign=false", "commit-tree", tree];
    if let Some(head) = head {
        args.extend(["-p", head]);
    }
    // Never signed: a signing prompt per turn would be absurd, and these
    // commits go nowhere.
    args.extend(["--no-gpg-sign", "-m", "Keel turn checkpoint"]);
    full_oid(&stdout_ok(
        git_run(top, &args, None, deadline)?,
        "commit-tree",
    )?)
}

// ---- One snapshot per repository at a time ----------------------------------------

/// What to do when someone else's snapshot of the repository is being taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Busy {
    /// A turn's start: wait `START_WAIT` at most for it, then take one's own
    /// — or go without, since by then the agent is at work.
    Start,
    /// Wait for it, then take one's own: a turn's end, a rewind, an undo.
    Wait,
    /// The panel's list of a running turn's files: wait for it too, and
    /// never start a snapshot while a checkpoint is waiting for the gate.
    Listing,
}

struct Finished {
    started: Instant,
    id: u64,
    snapshot: Option<Snapshot>,
}

#[derive(Default)]
struct Gate {
    /// The snapshot being taken: when it started, and its number.
    running: Option<(Instant, u64)>,
    last: Option<Finished>,
    next: u64,
    /// Checkpoints waiting for the gate; a listing lets them all go first.
    waiting: usize,
}

struct Gates {
    repos: Mutex<HashMap<String, Gate>>,
    finished: Condvar,
}

fn gates() -> &'static Gates {
    static GATES: OnceLock<Gates> = OnceLock::new();
    GATES.get_or_init(|| Gates {
        repos: Mutex::new(HashMap::new()),
        finished: Condvar::new(),
    })
}

/// A poisoned lock still holds the map; a panic elsewhere must not stop
/// checkpoints for good.
fn lock_repos(gates: &Gates) -> MutexGuard<'_, HashMap<String, Gate>> {
    gates
        .repos
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
}

fn repo_key(top: &str) -> String {
    let key = top.replace('\\', "/").trim_end_matches('/').to_string();
    if cfg!(windows) {
        key.to_lowercase()
    } else {
        key
    }
}

const BUSY: &str = "another checkpoint of this repository was still being taken";

/// Clears a repository's running slot however the snapshot ends, panics
/// included, so the repository is never left looking busy.
struct Slot<'a> {
    key: &'a str,
    id: u64,
    started: Instant,
    snapshot: Option<Snapshot>,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        let gates = gates();
        let mut repos = lock_repos(gates);
        if let Some(gate) = repos.get_mut(self.key) {
            if gate.running.is_some_and(|(_, id)| id == self.id) {
                gate.running = None;
            }
            gate.last = Some(Finished {
                started: self.started,
                id: self.id,
                snapshot: self.snapshot.take(),
            });
        }
        gates.finished.notify_all();
    }
}

/// A snapshot of `repo` that began no more than `fresh` before this call:
/// one just taken, one being taken (waited for), or a new one.
fn take(repo: &Repo, fresh: Duration, busy: Busy, deadline: Instant) -> Result<Snapshot, String> {
    let asked = Instant::now();
    let key = repo_key(&repo.top);
    let gates = gates();
    let mut repos = lock_repos(gates);
    let (id, started) = loop {
        let gate = repos.entry(key.clone()).or_default();
        if let Some(done) = &gate.last {
            if done.started + fresh >= asked {
                if let Some(snapshot) = &done.snapshot {
                    return Ok(snapshot.clone());
                }
            }
        }
        // A listing is for looking at; a checkpoint left waiting is a turn
        // that can't be shown or taken back.
        let yields = busy == Busy::Listing && gate.waiting > 0;
        let current = gate.running;
        let running = match current {
            None if !yields => {
                let id = gate.next;
                gate.next += 1;
                let started = Instant::now();
                gate.running = Some((started, id));
                break (id, started);
            }
            running => running,
        };
        // One that began recently enough is this caller's snapshot too.
        let shared = running
            .filter(|(started, _)| *started + fresh >= asked)
            .map(|(_, id)| id);
        let until = if busy == Busy::Start && shared.is_none() {
            (asked + START_WAIT).min(deadline)
        } else {
            deadline
        };
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(if until < deadline {
                BUSY.into()
            } else {
                "git timed out".into()
            });
        }
        let counted = busy != Busy::Listing;
        if counted {
            gate.waiting += 1;
        }
        repos = gates
            .finished
            .wait_timeout(repos, left)
            .unwrap_or_else(|poison| poison.into_inner())
            .0;
        if counted {
            if let Some(gate) = repos.get_mut(&key) {
                gate.waiting = gate.waiting.saturating_sub(1);
            }
        }
        if let Some(running) = shared {
            // Whatever it found is this caller's answer too, a failure included.
            let done = repos
                .get(&key)
                .and_then(|gate| gate.last.as_ref())
                .filter(|done| done.id == running);
            if let Some(done) = done {
                return done
                    .snapshot
                    .clone()
                    .ok_or_else(|| "the checkpoint taken at the same moment failed".into());
            }
        }
    };
    drop(repos);
    let mut slot = Slot {
        key: &key,
        id,
        started,
        snapshot: None,
    };
    let result = snapshot(repo, deadline);
    slot.snapshot = result.as_ref().ok().cloned();
    drop(slot);
    result
}

// ---- Taking one at a turn's edge -----------------------------------------------

/// A turn's checkpoint, or why it has none.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    /// The top of the work tree the folder is in; none outside one.
    pub repo: Option<String>,
    pub commit: Option<String>,
    /// HEAD when it was taken. A turn whose HEAD moved made commits.
    pub head: Option<String>,
    /// Why there is no checkpoint, in a few words.
    pub reason: Option<String>,
}

/// Which edge of a turn a checkpoint is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Edge {
    /// Panes starting in one repository within a second share a snapshot,
    /// and a start that finds an older one still running waits a moment for
    /// it, then takes its own — or goes without once the moment has passed.
    Start,
    /// Only a snapshot begun after the turn ended will do: an older one could
    /// miss its last edits. One still running is waited for (within the
    /// deadline), and every end asked for meanwhile shares the next.
    End,
}

/// A checkpoint of the work tree `folder` is in, at a turn's start or end.
/// Never an error: whatever stops it, the turn goes without one.
#[tauri::command]
pub async fn checkpoint_take(folder: String, end: Option<bool>) -> Result<Checkpoint, String> {
    let edge = if end.unwrap_or(false) {
        Edge::End
    } else {
        Edge::Start
    };
    crate::blocking::run(move || Ok(take_checkpoint(&folder, edge))).await
}

fn missing(repo: Option<String>, reason: String) -> Checkpoint {
    Checkpoint {
        repo,
        reason: Some(plain(reason)),
        ..Checkpoint::default()
    }
}

fn take_checkpoint(folder: &str, edge: Edge) -> Checkpoint {
    let Ok(folder) = crate::roots::require_inside(folder) else {
        return missing(None, "the folder is outside the open projects".into());
    };
    let deadline = Instant::now() + SNAPSHOT_TIMEOUT;
    match locate(&folder, deadline) {
        Ok(Some(repo)) => checkpoint_of(repo, edge, deadline),
        Ok(None) => missing(None, "the folder isn't in a git work tree".into()),
        Err(err) => missing(None, err),
    }
}

fn checkpoint_of(repo: Repo, edge: Edge, deadline: Instant) -> Checkpoint {
    if let Some(op) = repo_operation(&repo.git_dir) {
        return missing(Some(repo.top), format!("a {op} was in progress"));
    }
    let taken = match edge {
        Edge::Start => take(&repo, SHARE_WINDOW, Busy::Start, deadline),
        Edge::End => take(&repo, Duration::ZERO, Busy::Wait, deadline),
    };
    match taken {
        Ok(snapshot) => Checkpoint {
            repo: Some(repo.top),
            commit: Some(snapshot.commit),
            head: snapshot.head,
            reason: None,
        },
        Err(err) => missing(Some(repo.top), err),
    }
}

/// The top of the work tree a project folder is in, to match turns to it.
#[tauri::command]
pub async fn checkpoint_repo(root: String) -> Result<Option<String>, String> {
    crate::blocking::run(move || {
        let root = crate::roots::require_inside(&root)?;
        Ok(locate(&root, Instant::now() + SNAPSHOT_TIMEOUT)?.map(|repo| repo.top))
    })
    .await
}

// ---- What a turn changed ---------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnFiles {
    pub files: Vec<CommitFile>,
    /// More files changed than are listed.
    pub truncated: bool,
}

/// `diff-tree` between two snapshots, paths relative to `root` and only
/// those under it. Submodules are left out: a snapshot holds only the commit
/// they point at, and nothing here can put one back.
fn tree_diff(
    root: &Path,
    extra: &[&str],
    base: &str,
    target: &str,
    paths: &[&str],
) -> Result<Output, String> {
    let mut args = vec![
        "diff-tree",
        "-r",
        "--relative",
        "--ignore-submodules=all",
        "--no-color",
    ];
    args.extend(extra);
    args.extend([base, target]);
    if !paths.is_empty() {
        args.push("--");
        args.extend(paths);
    }
    git(root, &args)
}

/// Every file that differs between two snapshots. `renames` pairs a deleted
/// file with the added one it became; without, they stay two changes, which is
/// what putting files back needs.
fn changes(
    root: &Path,
    base: &str,
    target: &str,
    renames: bool,
) -> Result<Vec<CommitFile>, String> {
    let rename = if renames { "-M" } else { "--no-renames" };
    let out = tree_diff(root, &["-z", rename, "--name-status"], base, target, &[])?;
    if !out.status.success() {
        return Err(gone_or(user_err(&out.stderr), "diff-tree"));
    }
    Ok(parse_name_status(&out.stdout))
}

fn numstat(root: &Path, base: &str, target: &str) -> HashMap<String, LineStat> {
    tree_diff(root, &["-z", "-M", "--numstat"], base, target, &[])
        .ok()
        .filter(|out| out.status.success())
        .map(|out| parse_numstat(&out.stdout).into_iter().collect())
        .unwrap_or_default()
}

/// The work tree as it is now, as a tree object, through the same gate. A
/// `listing` — the panel's "so far" — gives way to checkpoints, and makes
/// do with any snapshot from the last few seconds.
fn now_tree(root: &Path, listing: bool) -> Result<String, String> {
    let deadline = Instant::now() + SNAPSHOT_TIMEOUT;
    let repo = require_repo(root, deadline)?;
    let (fresh, busy) = if listing {
        (LISTING_FRESH, Busy::Listing)
    } else {
        (SHARE_WINDOW, Busy::Wait)
    };
    take(&repo, fresh, busy, deadline)
        .map(|snapshot| snapshot.tree)
        .map_err(|err| format!("Couldn't read the work tree: {}.", plain(err)))
}

/// The files a turn changed, start to end — or to now, without `rev`.
#[tauri::command]
pub async fn checkpoint_files(
    root: String,
    base: String,
    rev: Option<String>,
    listing: Option<bool>,
) -> Result<TurnFiles, String> {
    crate::blocking::run(move || turn_files(root, base, rev, listing.unwrap_or(false))).await
}

fn turn_files(
    root: String,
    base: String,
    rev: Option<String>,
    listing: bool,
) -> Result<TurnFiles, String> {
    let base = checked_oid(&base)?;
    let rev = rev.as_deref().map(checked_oid).transpose()?;
    let root = crate::roots::require(&root)?;
    let target = match rev {
        Some(rev) => rev.to_string(),
        None => now_tree(&root, listing)?,
    };
    let mut files = changes(&root, base, &target, true)?;
    let stats = numstat(&root, base, &target);
    let truncated = files.len() > MAX_TURN_FILES;
    files.truncate(MAX_TURN_FILES);
    for file in &mut files {
        file.stat = stats.get(&file.path).copied();
    }
    Ok(TurnFiles { files, truncated })
}

/// One file as a turn changed it, start to end — or to now, without `rev`.
#[tauri::command]
pub async fn checkpoint_diff(
    root: String,
    base: String,
    rev: Option<String>,
    path: String,
    orig_path: Option<String>,
    context: Option<u32>,
) -> Result<GitDiff, String> {
    crate::blocking::run(move || turn_diff(root, base, rev, path, orig_path, context)).await
}

fn turn_diff(
    root: String,
    base: String,
    rev: Option<String>,
    path: String,
    orig_path: Option<String>,
    context: Option<u32>,
) -> Result<GitDiff, String> {
    let base = checked_oid(&base)?;
    let rev = rev.as_deref().map(checked_oid).transpose()?;
    let root = crate::roots::require(&root)?;
    let rel = rel_arg(&root, &path)?;
    let orig = orig_path
        .filter(|p| !p.is_empty())
        .map(|p| rel_arg(&root, &p))
        .transpose()?;
    let unified = unified_arg(context);
    // Both names, so a rename is still found inside the narrowed diff.
    let mut paths: Vec<&str> = orig.iter().map(String::as_str).collect();
    paths.push(&rel);
    let out = match rev {
        Some(rev) => tree_diff(&root, &["-p", "-M", unified.as_str()], base, rev, &paths)?,
        None => {
            // Now, without a whole snapshot: a copy of the index with just
            // these paths brought up to date, against the start.
            let deadline = Instant::now() + SNAPSHOT_TIMEOUT;
            let repo = require_repo(&root, deadline)?;
            let temp = TempIndex::copy_of(&repo.index)?;
            let mut add = vec!["add", "--all", "--ignore-errors", "--"];
            add.extend(&paths);
            // A path gone from both the disk and the index matches nothing and
            // git says so; the diff below shows it deleted all the same.
            git_run(&root, &add, Some(&temp.file), deadline)?;
            let mut args = vec![
                "diff-index",
                "--cached",
                "-p",
                "-M",
                "--relative",
                "--ignore-submodules=all",
                "--no-color",
                unified.as_str(),
                base,
                "--",
            ];
            args.extend(&paths);
            git_run(&root, &args, Some(&temp.file), deadline)?
        }
    };
    let raw = stdout_ok(out, "diff")?;
    Ok(parse_diff(&crate::git::redact_git_output(&raw), &rel))
}

// ---- Taking a turn back -------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rewound {
    /// A checkpoint of the files just before, for undoing the rewind.
    pub safety: String,
    /// Every file it set out to put back or take away.
    pub paths: Vec<String>,
    pub restored: u32,
    pub removed: u32,
    /// Some files could not be written; the rest were, and `safety` still
    /// covers them all.
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Restored {
    pub restored: u32,
    pub removed: u32,
    pub error: Option<String>,
}

/// What `make_match` did, and the first thing that stopped part of it.
struct Matched {
    /// Every path it set out to put back or take away: what undoing covers.
    paths: Vec<String>,
    restored: u32,
    removed: u32,
    error: Option<String>,
}

/// What putting files back is about to do: write these back from the
/// snapshot it goes back to, and take these away.
struct Plan {
    restore: Vec<String>,
    remove: Vec<String>,
}

/// Every path in `scope` that differs between the snapshots `source` and
/// `now`. A file only `now` has is to go; any other is to be written back
/// from `source` — a file the snapshot of now left out (ignored, say) among
/// them, since to the snapshot it is not there.
fn plan(root: &Path, source: &str, now: &str, scope: &HashSet<String>) -> Result<Plan, String> {
    let mut plan = Plan {
        restore: Vec::new(),
        remove: Vec::new(),
    };
    for change in changes(root, source, now, false)? {
        if !scope.contains(&change.path) {
            continue;
        }
        if change.status == "added" {
            plan.remove.push(change.path);
        } else {
            plan.restore.push(change.path);
        }
    }
    Ok(plan)
}

/// `rel` as the disk spells it, when something other than a folder is
/// there; none when nothing is. A file system that ignores case finds
/// `Foo.ts` for `foo.ts`, and what would be written over is the file it found.
fn entry_on_disk(root: &Path, rel: &str) -> Result<Option<String>, String> {
    let path = root.join(normalize_rel(rel)?);
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if !meta.is_dir() => {}
        _ => return Ok(None),
    }
    let name = path.file_name().and_then(|name| name.to_str());
    let names: Vec<String> = path
        .parent()
        .and_then(|parent| std::fs::read_dir(parent).ok())
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    let spelled = name
        .filter(|name| !names.iter().any(|found| found == name))
        .and_then(|name| {
            let lower = name.to_lowercase();
            names
                .into_iter()
                .find(|found| found.to_lowercase() == lower)
        });
    Ok(Some(match (spelled, rel.rsplit_once('/')) {
        (Some(found), Some((dir, _))) => format!("{dir}/{found}"),
        (Some(found), None) => found,
        (None, _) => rel.to_string(),
    }))
}

/// Paths as `--pathspec-from-file=- --pathspec-file-nul` reads them: a long
/// list overflows Windows' command line.
fn nul_list(paths: &[String]) -> Vec<u8> {
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(path.as_bytes());
        input.push(0);
    }
    input
}

/// The checkpoint to undo from: `now`, with every file in `paths` that is on
/// disk added again as it is this moment. A snapshot leaves out ignored
/// files, and keeps the older copy of one it couldn't read; a file about to
/// be written over or taken away must be in here as it really is, or undoing
/// would bring back something else — or nothing.
///
/// All or nothing: `--force` takes ignored files, and without
/// `--ignore-errors` one file git can't read fails the whole add. Then
/// nothing is written at all. Also answers with the files it copied, as the
/// disk spells them.
fn capture(
    root: &Path,
    repo: &Repo,
    now: Snapshot,
    paths: &[String],
    deadline: Instant,
) -> Result<(Snapshot, Vec<String>), String> {
    let mut present = Vec::new();
    for rel in paths {
        if let Some(spelled) = entry_on_disk(root, rel)? {
            present.push(spelled);
        }
    }
    present.sort();
    present.dedup();
    if present.is_empty() {
        return Ok((now, present));
    }
    let top = Path::new(&repo.top);
    let temp = TempIndex::fresh()?;
    stdout_ok(
        git_run(top, &["read-tree", &now.tree], Some(&temp.file), deadline)?,
        "read-tree",
    )?;
    let added = git_run_input(
        root,
        &[
            "add",
            "--force",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        Some(&temp.file),
        deadline,
        Some(nul_list(&present)),
    )?;
    if !added.status.success() {
        return Err(unreadable(&added.stderr));
    }
    let tree = full_oid(&stdout_ok(
        git_run(top, &["write-tree"], Some(&temp.file), deadline)?,
        "write-tree",
    )?)?;
    if tree == now.tree {
        return Ok((now, present));
    }
    let commit = commit_tree(top, &tree, now.head.as_deref(), deadline)?;
    Ok((
        Snapshot {
            commit,
            tree,
            head: now.head,
        },
        present,
    ))
}

/// Why no copy could be kept, naming the file git couldn't read.
fn unreadable(stderr: &[u8]) -> String {
    let err = user_err(stderr);
    // LC_ALL=C, so git says `error: open("a.txt"): Permission denied`.
    let file = err
        .split("open(\"")
        .nth(1)
        .and_then(|rest| rest.split("\")").next())
        .or_else(|| {
            err.split("unable to index file '")
                .nth(1)
                .and_then(|rest| rest.split('\'').next())
        });
    match file {
        Some(file) => format!(
            "{file} couldn't be read to keep a copy of it first, so nothing was changed. Another program may have it open; close it and try again."
        ),
        None if err.is_empty() => {
            "Couldn't keep a copy of the files first, so nothing was changed.".into()
        }
        None => format!("Couldn't keep a copy of the files first ({err}), so nothing was changed."),
    }
}

/// Make every path in `scope` that differs between `source` and the work
/// tree now the way `source` has it, and return the checkpoint that undoes
/// it. Working-tree files only: HEAD, the index and commits stay as they are.
///
/// Nothing is written until every file about to be written over or taken
/// away is in that checkpoint as it is on disk, ignored or not. Past that
/// point a failure — a file another program holds open — stops only its own
/// part: the rest still goes back, and the checkpoint can undo all of it.
fn put_back(
    root: &Path,
    repo: &Repo,
    source: &str,
    scope: &HashSet<String>,
    deadline: Instant,
) -> Result<(Snapshot, Matched), String> {
    // Fresh: one taken a moment ago would miss whatever changed in that moment.
    let now = take(repo, Duration::ZERO, Busy::Wait, deadline).map_err(|err| {
        format!(
            "Couldn't take a checkpoint to undo from ({}), so nothing was changed.",
            plain(err)
        )
    })?;
    let plan = plan(root, source, &now.tree, scope)?;
    let touched: Vec<String> = plan.restore.iter().chain(&plan.remove).cloned().collect();
    // Its own few seconds: the snapshot may have used up the first deadline.
    let (safety, copied) = capture(root, repo, now, &touched, Instant::now() + SNAPSHOT_TIMEOUT)
        .map_err(|err| {
            if err.contains("timed out") {
                "Keeping a copy of the files took too long, so nothing was changed.".to_string()
            } else {
                err
            }
        })?;
    let matched = make_match(root, source, plan, &copied);
    Ok((safety, matched))
}

/// Something is on disk at `rel` that the checkpoint keeps no copy of: a
/// folder, or a file that appeared after the copies were made.
fn uncopied(root: &Path, rel: &str, copied: &[String]) -> bool {
    let Ok(path) = normalize_rel(rel) else {
        return true;
    };
    std::fs::symlink_metadata(root.join(path)).is_ok()
        && !copied.iter().any(|kept| same_entry(kept, rel))
}

fn no_copy(rel: &str) -> String {
    format!("{rel} has no copy to come back from, so it was left as it is.")
}

/// Two paths that name one file on this file system: Windows and macOS
/// ignore case, so `Foo.ts` and `foo.ts` are the same file there.
fn same_entry(a: &str, b: &str) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        a.to_lowercase() == b.to_lowercase()
    } else {
        a == b
    }
}

/// Why `rel` can't be written back as it stands: a folder where the file
/// goes, or something other than a folder where one of its folders goes.
/// Git would clear either out of the way, with no copy kept of it.
fn in_the_way(root: &Path, rel: &str) -> Option<&'static str> {
    let path = normalize_rel(rel).ok()?;
    let parts: Vec<_> = path.components().collect();
    let mut at = root.to_path_buf();
    for (index, part) in parts.iter().enumerate() {
        at.push(part);
        // Nothing there, so nothing below it either.
        let meta = std::fs::symlink_metadata(&at).ok()?;
        let last = index + 1 == parts.len();
        if last && meta.is_dir() && !crate::trash::is_link(&meta) {
            return Some("a folder is where it goes");
        }
        if !last && (!meta.is_dir() || crate::trash::is_link(&meta)) {
            return Some("something other than a folder is where its folder goes");
        }
    }
    None
}

/// Carry out a plan whose files are all in a checkpoint already — `copied`
/// as the disk spells them. A file only the work tree has goes to the
/// Recycle Bin; any other is written back from `source`. Whatever is on disk
/// with no copy kept of it is left alone.
fn make_match(root: &Path, source: &str, plan: Plan, copied: &[String]) -> Matched {
    let Plan { restore, remove } = plan;
    let paths: Vec<String> = restore.iter().chain(&remove).cloned().collect();
    let mut error = None;
    let mut removed = 0;
    // Taking away comes first: what goes can be in the way of what comes
    // back (a folder the turn made where a file was), never the other way.
    for rel in &remove {
        // To a file system that ignores case, a file the turn renamed only in
        // case (`git mv Foo.ts foo.ts`) is the very file being written back:
        // writing it puts the old name back, and taking it away would take
        // that with it.
        if restore.iter().any(|other| same_entry(other, rel)) {
            continue;
        }
        if uncopied(root, rel, copied) {
            error.get_or_insert(no_copy(rel));
            continue;
        }
        let gone = normalize_rel(rel).map_err(Kept::Failed).and_then(|path| {
            if std::fs::symlink_metadata(root.join(path)).is_err() {
                return Ok(());
            }
            // Never for good: a file the bin can't take stays, and says so.
            crate::trash::recycle_rel(root, rel, false)?;
            prune_empty_parents(root, rel);
            Ok(())
        });
        match gone {
            Ok(()) => removed += 1,
            Err(Kept::NoBin) => {
                error.get_or_insert(crate::trash::no_bin(rel));
            }
            Err(Kept::Failed(err)) => {
                error.get_or_insert(format!("{rel}: {err}"));
            }
        }
    }
    let mut ready = Vec::new();
    for rel in restore {
        match in_the_way(root, &rel) {
            Some(why) => {
                error.get_or_insert(format!("{rel}: {why}, so it was left as it is."));
            }
            None if uncopied(root, &rel, copied) => {
                error.get_or_insert(no_copy(&rel));
            }
            None => ready.push(rel),
        }
    }
    let restored = ready.len();
    if !ready.is_empty() {
        let from = format!("--source={source}");
        // `--worktree` alone: the index stays as it was.
        if let Err(err) = git_ok_paths(root, &["restore", &from, "--worktree"], &ready) {
            error.get_or_insert(err);
        }
    }
    Matched {
        paths,
        restored: u32::try_from(restored).unwrap_or(u32::MAX),
        removed,
        error,
    }
}

/// Folders a removed file leaves empty go too: git never kept them, so they
/// came with the file. `remove_dir` only ever takes an empty folder.
fn prune_empty_parents(root: &Path, rel: &str) {
    let mut dir = Path::new(rel).parent();
    while let Some(parent) = dir.filter(|parent| !parent.as_os_str().is_empty()) {
        if std::fs::remove_dir(root.join(parent)).is_err() {
            break;
        }
        dir = parent.parent();
    }
}

/// Put what a turn changed back to how it was at the turn's start: every
/// file, or only `paths`. A checkpoint is taken first, so it can be undone.
#[tauri::command]
pub async fn checkpoint_rewind(
    root: String,
    base: String,
    rev: Option<String>,
    paths: Option<Vec<String>>,
) -> Result<Rewound, String> {
    crate::blocking::run(move || rewind(root, base, rev, paths)).await
}

fn ready_to_write(root: &Path) -> Result<(Repo, Instant), String> {
    let deadline = Instant::now() + SNAPSHOT_TIMEOUT;
    let repo = require_repo(root, deadline)?;
    if let Some(op) = repo_operation(&repo.git_dir) {
        return Err(format!("A {op} is in progress. Finish or abort it first."));
    }
    Ok((repo, deadline))
}

/// Why a whole turn without an end checkpoint is not taken back.
const NO_END: &str = "This turn's end has no checkpoint, so its changes can't be told apart from later ones. Restore its files one at a time instead.";

fn rewind(
    root: String,
    base: String,
    rev: Option<String>,
    paths: Option<Vec<String>>,
) -> Result<Rewound, String> {
    let base = checked_oid(&base)?;
    let rev = rev.as_deref().map(checked_oid).transpose()?;
    // A whole turn is what changed from its start to its end. Without an end
    // that would be start to now: everyone's work since, taken back with it.
    if paths.is_none() && rev.is_none() {
        return Err(NO_END.into());
    }
    let root = crate::roots::require(&root)?;
    let only = paths.map(|paths| rels(&root, &paths)).transpose()?;
    let (repo, deadline) = ready_to_write(&root)?;
    let scope: HashSet<String> = match (only, rev) {
        (Some(paths), _) => paths.into_iter().collect(),
        (None, Some(rev)) => changes(&root, base, rev, false)?
            .into_iter()
            .map(|file| file.path)
            .collect(),
        (None, None) => return Err(NO_END.into()),
    };
    let (safety, matched) = put_back(&root, &repo, base, &scope, deadline)?;
    Ok(Rewound {
        safety: safety.commit,
        restored: matched.restored,
        removed: matched.removed,
        paths: matched.paths,
        error: matched.error,
    })
}

/// Undo a rewind: put `paths` back to how the checkpoint taken before it had them.
#[tauri::command]
pub async fn checkpoint_undo(
    root: String,
    safety: String,
    paths: Vec<String>,
) -> Result<Restored, String> {
    crate::blocking::run(move || undo(root, safety, paths)).await
}

fn undo(root: String, safety: String, paths: Vec<String>) -> Result<Restored, String> {
    let safety = checked_oid(&safety)?;
    let root = crate::roots::require(&root)?;
    let scope: HashSet<String> = rels(&root, &paths)?.into_iter().collect();
    let (repo, deadline) = ready_to_write(&root)?;
    // Undoing writes over files too — the rewind's, and whatever changed
    // since — so it keeps the same copy first, though nothing offers to
    // undo the undo.
    let (_, matched) = put_back(&root, &repo, safety, &scope, deadline)?;
    Ok(Restored {
        restored: matched.restored,
        removed: matched.removed,
        error: matched.error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!(
                "keel-checkpoint-test-{label}-{}-{nanos}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).expect("temp project");
            Self(crate::paths::canonicalize_dir(&dir).expect("canonical"))
        }

        fn root(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }

        fn write(&self, rel: &str, text: &str) {
            let path = self.0.join(rel);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(path, text).unwrap();
        }

        fn read(&self, rel: &str) -> Option<String> {
            std::fs::read_to_string(self.0.join(rel)).ok()
        }

        fn git(&self, args: &[&str]) -> String {
            let out = git(&self.0, args).expect("git");
            assert!(out.status.success(), "{args:?}: {}", user_err(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        }

        /// A repository with settings that make tests mean the same everywhere.
        fn repo(label: &str) -> Self {
            let scratch = Self::new(label);
            scratch.git(&["init", "--quiet", "-b", "main"]);
            for (key, value) in [
                ("user.name", "Test"),
                ("user.email", "test@example.com"),
                ("core.autocrlf", "false"),
                ("core.fsmonitor", "false"),
                ("commit.gpgSign", "false"),
            ] {
                scratch.git(&["config", key, value]);
            }
            crate::roots::register(&scratch.0).expect("register");
            scratch
        }

        fn commit_all(&self, message: &str) {
            self.git(&["add", "--all"]);
            self.git(&["commit", "--quiet", "-m", message]);
        }

        /// Everything about the repository a checkpoint must leave alone.
        fn untouchables(&self) -> Vec<String> {
            vec![
                self.git(&["rev-parse", "HEAD"]),
                self.git(&["ls-files", "--stage"]),
                self.git(&["status", "--porcelain=v1", "--untracked-files=all"]),
                self.git(&["for-each-ref"]),
                self.git(&["log", "--all", "--format=%H"]),
                self.git(&["reflog", "--format=%H"]),
                self.git(&["stash", "list"]),
            ]
        }

        fn checkpoint(&self) -> Checkpoint {
            // Each one fresh, not shared with the one a moment ago.
            forget(&self.0);
            take_checkpoint(&self.root(), Edge::Start)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Tests take checkpoints of one repository in quick succession; each
    /// wants the work tree as it is, not one shared from a moment before.
    fn forget(folder: &Path) {
        let repo = locate(folder, Instant::now() + SNAPSHOT_TIMEOUT)
            .unwrap()
            .unwrap();
        lock_repos(gates()).remove(&repo_key(&repo.top));
    }

    fn paths_of(files: &[CommitFile]) -> Vec<(String, String)> {
        let mut out: Vec<_> = files
            .iter()
            .map(|file| (file.path.clone(), file.status.clone()))
            .collect();
        out.sort();
        out
    }

    #[test]
    fn a_snapshot_holds_the_work_tree_and_touches_nothing() {
        let repo = Scratch::repo("snapshot");
        repo.write(".gitignore", "ignored.txt\nbuild/\n");
        repo.write("a.txt", "one\n");
        repo.write("b.txt", "bee\n");
        repo.commit_all("first");
        repo.write("a.txt", "one\ntwo\n");
        repo.write("staged.txt", "staged\n");
        repo.git(&["add", "staged.txt"]);
        repo.write("new.txt", "fresh\n");
        repo.write("deep/er/new.txt", "deeper\n");
        repo.write("ignored.txt", "secret\n");
        repo.write("build/out.bin", "junk\n");
        std::fs::remove_file(repo.0.join("b.txt")).unwrap();
        let before = repo.untouchables();

        let checkpoint = repo.checkpoint();
        let commit = checkpoint.commit.clone().expect("a checkpoint");
        assert_eq!(checkpoint.reason, None);
        assert_eq!(
            repo_key(checkpoint.repo.as_deref().unwrap()),
            repo_key(&repo.root())
        );

        let listed = repo.git(&["ls-tree", "-r", "--name-only", &commit]);
        let listed: Vec<&str> = listed.lines().collect();
        assert_eq!(
            listed,
            vec![
                ".gitignore",
                "a.txt",
                "deep/er/new.txt",
                "new.txt",
                "staged.txt"
            ]
        );
        assert_eq!(
            repo.git(&["show", &format!("{commit}:a.txt")]),
            "one\ntwo\n"
        );
        // Its parent is HEAD, and HEAD is what the checkpoint says it was.
        let head = repo.git(&["rev-parse", "HEAD"]).trim().to_string();
        assert_eq!(repo.git(&["rev-parse", &format!("{commit}^")]).trim(), head);
        assert_eq!(checkpoint.head.as_deref(), Some(head.as_str()));
        // Index, HEAD, refs, log, reflog, stash and status: all as they were.
        assert_eq!(repo.untouchables(), before);
        assert!(!repo.git(&["for-each-ref"]).contains(&commit));
    }

    #[test]
    fn a_repository_with_no_commits_still_gets_a_checkpoint() {
        let repo = Scratch::repo("unborn");
        repo.write("a.txt", "one\n");
        let checkpoint = repo.checkpoint();
        let commit = checkpoint.commit.expect("a checkpoint");
        assert_eq!(checkpoint.head, None);
        assert_eq!(
            repo.git(&["ls-tree", "-r", "--name-only", &commit]).trim(),
            "a.txt"
        );
        // Still nothing staged and no commit on the branch.
        assert_eq!(repo.git(&["ls-files"]), "");
        assert!(git(&repo.0, &["rev-parse", "--verify", "-q", "HEAD"])
            .unwrap()
            .stdout
            .is_empty());
    }

    #[test]
    fn the_index_copy_keeps_the_real_ones_date() {
        let repo = Scratch::repo("copy-date");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let located = locate(&repo.0, Instant::now() + SNAPSHOT_TIMEOUT)
            .unwrap()
            .unwrap();
        let real = std::fs::metadata(&located.index)
            .unwrap()
            .modified()
            .unwrap();
        std::thread::sleep(Duration::from_millis(20));
        let copy = TempIndex::copy_of(&located.index).unwrap();
        assert_eq!(
            std::fs::metadata(&copy.file).unwrap().modified().unwrap(),
            real
        );
        assert_eq!(
            std::fs::read(&copy.file).unwrap(),
            std::fs::read(&located.index).unwrap()
        );
        let dir = copy.dir.clone();
        drop(copy);
        assert!(!dir.exists(), "the temporary index is cleaned up");
    }

    /// The stat cache is what keeps a snapshot of a big repository cheap. To
    /// show git used it rather than reading every file again, one file is
    /// changed behind its back — same size, same date — and the snapshot
    /// must not notice, while a file changed in the open must.
    #[test]
    fn a_big_repository_is_not_read_again_file_by_file() {
        let repo = Scratch::repo("stat-cache");
        // Compare only what is portable: the date to the second and the size.
        repo.git(&["config", "core.checkStat", "minimal"]);
        repo.git(&["config", "core.trustctime", "false"]);
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        let count = 3000;
        for i in 0..count {
            let rel = format!("src/dir{}/file{i:05}.txt", i % 30);
            repo.write(&rel, "aaaa\n");
            std::fs::File::options()
                .write(true)
                .open(repo.0.join(&rel))
                .unwrap()
                .set_modified(past)
                .unwrap();
        }
        repo.commit_all("many files");

        // Behind git's back: same size, date put back.
        let sneaky = "src/dir1/file00001.txt";
        repo.write(sneaky, "bbbb\n");
        std::fs::File::options()
            .write(true)
            .open(repo.0.join(sneaky))
            .unwrap()
            .set_modified(past)
            .unwrap();
        // In the open.
        let open = "src/dir2/file00002.txt";
        repo.write(open, "changed for real\n");

        let started = Instant::now();
        let commit = repo.checkpoint().commit.expect("a checkpoint");
        eprintln!("snapshot of {count} files took {:?}", started.elapsed());
        assert_eq!(
            repo.git(&["show", &format!("{commit}:{open}")]),
            "changed for real\n"
        );
        assert_eq!(
            repo.git(&["show", &format!("{commit}:{sneaky}")]),
            "aaaa\n",
            "git hashed a file its stat cache vouched for"
        );
    }

    #[test]
    fn a_turn_lists_what_changed_start_to_end_and_to_now() {
        let repo = Scratch::repo("turn-files");
        repo.write("a.txt", "one\ntwo\nthree\n");
        repo.write("b.txt", "bee\n");
        repo.write(
            "old-name.txt",
            "a file long enough to be found again after a rename\n",
        );
        repo.commit_all("first");
        repo.write("untracked-before.txt", "was here\n");
        let start = repo.checkpoint().commit.unwrap();

        repo.write("a.txt", "one\nTWO\nthree\nfour\n");
        std::fs::remove_file(repo.0.join("b.txt")).unwrap();
        repo.write("made.txt", "new\n");
        std::fs::rename(repo.0.join("old-name.txt"), repo.0.join("new-name.txt")).unwrap();
        repo.write("untracked-before.txt", "was here, then edited\n");
        let end = repo.checkpoint().commit.unwrap();

        let files = turn_files(repo.root(), start.clone(), Some(end.clone()), false).unwrap();
        assert!(!files.truncated);
        assert_eq!(
            paths_of(&files.files),
            vec![
                ("a.txt".into(), "modified".into()),
                ("b.txt".into(), "deleted".into()),
                ("made.txt".into(), "added".into()),
                ("new-name.txt".into(), "renamed".into()),
                ("untracked-before.txt".into(), "modified".into()),
            ]
        );
        let a = files
            .files
            .iter()
            .find(|file| file.path == "a.txt")
            .unwrap();
        let stat = a.stat.unwrap();
        assert_eq!((stat.added, stat.removed), (2, 1));
        let renamed = files
            .files
            .iter()
            .find(|file| file.path == "new-name.txt")
            .unwrap();
        assert_eq!(renamed.orig_path.as_deref(), Some("old-name.txt"));

        // While the turn runs: start to now, untracked files included.
        repo.write("later.txt", "after the end\n");
        forget(&repo.0);
        let now = turn_files(repo.root(), start.clone(), None, true).unwrap();
        assert!(now.files.iter().any(|file| file.path == "later.txt"));

        let diff = turn_diff(
            repo.root(),
            start.clone(),
            Some(end),
            "a.txt".into(),
            None,
            None,
        )
        .unwrap();
        let added: Vec<_> = diff.hunks[0]
            .lines
            .iter()
            .filter(|line| line.kind == "add")
            .map(|line| line.text.as_str())
            .collect();
        assert_eq!(added, vec!["TWO", "four"]);

        // To now, one file: a file new since the start shows whole, and one
        // gone from disk and index shows deleted.
        let fresh = turn_diff(
            repo.root(),
            start.clone(),
            None,
            "later.txt".into(),
            None,
            None,
        )
        .unwrap();
        assert_eq!(fresh.hunks[0].lines[0].text, "after the end");
        let gone = turn_diff(repo.root(), start, None, "b.txt".into(), None, None).unwrap();
        assert_eq!(gone.hunks[0].lines[0].kind, "del");
    }

    #[test]
    fn a_project_inside_a_repository_sees_only_its_own_files() {
        let repo = Scratch::repo("nested");
        repo.write("app/main.txt", "main\n");
        repo.write("other/side.txt", "side\n");
        repo.commit_all("first");
        let app = repo.0.join("app");
        crate::roots::register(&app).unwrap();
        let app_root = app.to_string_lossy().into_owned();
        forget(&app);
        let start = take_checkpoint(&app_root, Edge::Start).commit.unwrap();
        repo.write("app/main.txt", "main, edited\n");
        repo.write("other/side.txt", "side, edited\n");
        forget(&app);
        let end = take_checkpoint(&app_root, Edge::End).commit.unwrap();

        let files = turn_files(app_root.clone(), start.clone(), Some(end.clone()), false).unwrap();
        assert_eq!(
            paths_of(&files.files),
            vec![("main.txt".into(), "modified".into())]
        );
        let rewound = rewind(app_root, start, Some(end), None).unwrap();
        assert_eq!(rewound.paths, vec!["main.txt".to_string()]);
        assert_eq!(repo.read("app/main.txt").unwrap(), "main\n");
        assert_eq!(repo.read("other/side.txt").unwrap(), "side, edited\n");
    }

    #[test]
    fn rewinding_puts_back_what_the_turn_changed_and_undo_puts_it_again() {
        let repo = Scratch::repo("rewind");
        repo.write("a.txt", "one\n");
        repo.write("b.txt", "bee\n");
        repo.write("c.txt", "sea\n");
        repo.write("d.txt", "dee\n");
        repo.commit_all("first");
        repo.write("u.txt", "untracked at the start\n");
        repo.write("staged.txt", "staged at the start\n");
        repo.git(&["add", "staged.txt"]);
        let start = repo.checkpoint();
        let start_commit = start.commit.clone().unwrap();

        // The turn: edits, a deletion, new files in a new folder, an edit to a
        // file untracked at the start, and a commit of its own.
        repo.write("a.txt", "one, edited\n");
        std::fs::remove_file(repo.0.join("b.txt")).unwrap();
        repo.write("made/deep/x.txt", "made by the turn\n");
        repo.write("u.txt", "untracked, edited\n");
        repo.write("c.txt", "sea, committed by the agent\n");
        repo.git(&["add", "c.txt"]);
        repo.git(&["commit", "--quiet", "-m", "agent commit"]);
        let end = repo.checkpoint();
        let end_commit = end.commit.clone().unwrap();
        assert_ne!(start.head, end.head, "the turn moved HEAD");

        // After the turn, you edit a file it never touched.
        repo.write("d.txt", "dee, yours\n");
        let head = repo.git(&["rev-parse", "HEAD"]);
        let index = repo.git(&["ls-files", "--stage"]);

        let rewound = rewind(repo.root(), start_commit.clone(), Some(end_commit), None).unwrap();
        assert_eq!(repo.read("a.txt").unwrap(), "one\n");
        assert_eq!(repo.read("b.txt").unwrap(), "bee\n");
        assert_eq!(repo.read("u.txt").unwrap(), "untracked at the start\n");
        assert_eq!(repo.read("c.txt").unwrap(), "sea\n");
        assert!(
            !repo.0.join("made").exists(),
            "the new folder went with its file"
        );
        assert_eq!(repo.read("d.txt").unwrap(), "dee, yours\n");
        assert_eq!(repo.read("staged.txt").unwrap(), "staged at the start\n");
        // Working-tree files only: the agent's commit and the index stay.
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(repo.git(&["ls-files", "--stage"]), index);
        assert_eq!((rewound.restored, rewound.removed), (4, 1));
        assert_eq!(rewound.error, None);

        // Undo puts back exactly what the rewind changed.
        forget(&repo.0);
        let undone = undo(repo.root(), rewound.safety.clone(), rewound.paths.clone()).unwrap();
        assert_eq!((undone.restored, undone.removed), (4, 1));
        assert_eq!(undone.error, None);
        assert_eq!(repo.read("a.txt").unwrap(), "one, edited\n");
        assert_eq!(repo.read("b.txt"), None);
        assert_eq!(repo.read("made/deep/x.txt").unwrap(), "made by the turn\n");
        assert_eq!(repo.read("u.txt").unwrap(), "untracked, edited\n");
        assert_eq!(repo.read("c.txt").unwrap(), "sea, committed by the agent\n");
        assert_eq!(repo.read("d.txt").unwrap(), "dee, yours\n");
        assert_eq!(repo.git(&["ls-files", "--stage"]), index);
    }

    #[test]
    fn one_file_goes_back_and_nothing_else_moves() {
        let repo = Scratch::repo("restore-one");
        repo.write("a.txt", "one\n");
        repo.write("b.txt", "bee\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        repo.write("a.txt", "one, edited\n");
        repo.write("b.txt", "bee, edited\n");
        repo.write("new.txt", "new\n");

        // A turn still without an end: measured to now.
        forget(&repo.0);
        let one = rewind(repo.root(), start.clone(), None, Some(vec!["a.txt".into()])).unwrap();
        assert_eq!(one.paths, vec!["a.txt".to_string()]);
        assert_eq!(repo.read("a.txt").unwrap(), "one\n");
        assert_eq!(repo.read("b.txt").unwrap(), "bee, edited\n");
        forget(&repo.0);
        let made = rewind(repo.root(), start, None, Some(vec!["new.txt".into()])).unwrap();
        assert_eq!((made.restored, made.removed), (0, 1));
        assert!(!repo.0.join("new.txt").exists());
        assert_eq!(repo.read("b.txt").unwrap(), "bee, edited\n");
    }

    #[test]
    fn a_merge_halfway_gets_no_checkpoint_and_no_rewind() {
        let repo = Scratch::repo("merge");
        repo.write("a.txt", "base\n");
        repo.commit_all("base");
        let start = repo.checkpoint().commit.unwrap();
        repo.git(&["checkout", "--quiet", "-b", "other"]);
        repo.write("a.txt", "theirs\n");
        repo.commit_all("theirs");
        repo.git(&["checkout", "--quiet", "main"]);
        repo.write("a.txt", "ours\n");
        repo.commit_all("ours");
        let _ = git(&repo.0, &["merge", "--quiet", "other"]);

        let checkpoint = repo.checkpoint();
        assert_eq!(checkpoint.commit, None);
        assert_eq!(
            checkpoint.reason.as_deref(),
            Some("a merge was in progress")
        );
        assert!(checkpoint.repo.is_some());
        let err = rewind(repo.root(), start, None, Some(vec!["a.txt".into()])).unwrap_err();
        assert!(err.contains("merge is in progress"), "{err}");
    }

    /// What each of `rels` holds on disk, byte for byte; none when absent.
    fn on_disk(repo: &Scratch, rels: &[&str]) -> HashMap<String, Option<Vec<u8>>> {
        rels.iter()
            .map(|rel| (rel.to_string(), std::fs::read(repo.0.join(rel)).ok()))
            .collect()
    }

    /// A file as a checkpoint holds it; none when it holds no such file.
    fn blob(repo: &Scratch, commit: &str, rel: &str) -> Option<Vec<u8>> {
        let out = git(&repo.0, &["cat-file", "blob", &format!("{commit}:{rel}")]).unwrap();
        out.status.success().then_some(out.stdout)
    }

    /// Undo always restores exactly what was there: every path a rewind or
    /// restore wrote or removed is in its checkpoint as it was on disk, and
    /// one that wasn't on disk isn't in it.
    fn assert_recoverable(
        repo: &Scratch,
        safety: &str,
        paths: &[String],
        before: &HashMap<String, Option<Vec<u8>>>,
    ) {
        assert!(!paths.is_empty());
        for rel in paths {
            let was = before
                .get(rel)
                .unwrap_or_else(|| panic!("{rel} was touched but not looked at before"));
            assert_eq!(
                &blob(repo, safety, rel),
                was,
                "{rel} can't come back as it was"
            );
        }
    }

    #[test]
    fn undo_brings_back_every_byte_a_rewind_wrote_over_ignored_files_too() {
        let repo = Scratch::repo("invariant");
        repo.write(".env", "TOKEN=old\n");
        repo.write("a.txt", "one\n");
        repo.write("gone.txt", "deleted by the turn\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();

        // The turn takes .env out of the index and ignores it from now on;
        // its new contents exist only on disk.
        repo.git(&["rm", "--cached", "--quiet", ".env"]);
        repo.write(".gitignore", ".env\n");
        repo.write(".env", "TOKEN=new, the only copy\n");
        repo.write("a.txt", "one, edited\n");
        std::fs::remove_file(repo.0.join("gone.txt")).unwrap();
        repo.write("made.txt", "made by the turn\n");
        let end = repo.checkpoint().commit.unwrap();
        // Ignored now, so to the turn's change set .env was deleted.
        let files = turn_files(repo.root(), start.clone(), Some(end.clone()), false).unwrap();
        assert!(files
            .files
            .iter()
            .any(|file| file.path == ".env" && file.status == "deleted"));

        let all = [".env", ".gitignore", "a.txt", "gone.txt", "made.txt"];
        let before = on_disk(&repo, &all);
        forget(&repo.0);
        let rewound = rewind(repo.root(), start, Some(end), None).unwrap();
        assert_eq!(rewound.error, None);
        assert_eq!(repo.read(".env").unwrap(), "TOKEN=old\n");
        assert_eq!(repo.read("a.txt").unwrap(), "one\n");
        assert_eq!(repo.read("gone.txt").unwrap(), "deleted by the turn\n");
        assert_eq!(repo.read("made.txt"), None);
        assert_recoverable(&repo, &rewound.safety, &rewound.paths, &before);

        // One file at a time keeps the same promise.
        let mid = on_disk(&repo, &all);
        forget(&repo.0);
        let undone = undo(repo.root(), rewound.safety.clone(), rewound.paths.clone()).unwrap();
        assert_eq!(undone.error, None);
        assert_eq!(on_disk(&repo, &all), before);
        assert_ne!(mid, before);
    }

    #[test]
    fn restoring_one_ignored_file_keeps_its_bytes_to_undo_from() {
        let repo = Scratch::repo("restore-ignored");
        repo.write(".env", "TOKEN=old\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        repo.git(&["rm", "--cached", "--quiet", ".env"]);
        repo.write(".gitignore", ".env\n");
        repo.write(".env", "TOKEN=new, the only copy\n");

        let before = on_disk(&repo, &[".env"]);
        forget(&repo.0);
        let restored = rewind(repo.root(), start, None, Some(vec![".env".into()])).unwrap();
        assert_eq!(restored.paths, vec![".env".to_string()]);
        assert_eq!(repo.read(".env").unwrap(), "TOKEN=old\n");
        assert_recoverable(&repo, &restored.safety, &restored.paths, &before);
        forget(&repo.0);
        undo(repo.root(), restored.safety, restored.paths).unwrap();
        assert_eq!(repo.read(".env").unwrap(), "TOKEN=new, the only copy\n");
    }

    /// A file another program holds open can't be copied, so nothing at all
    /// is written — not even the files that could be.
    #[cfg(windows)]
    #[test]
    fn a_file_that_cant_be_copied_stops_the_rewind_before_anything_changes() {
        use std::os::windows::fs::OpenOptionsExt;
        let repo = Scratch::repo("held-open");
        repo.write("a.txt", "one\n");
        repo.write("b.txt", "bee\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        repo.write("a.txt", "one, edited\n");
        repo.write("b.txt", "bee, edited\n");
        repo.git(&["add", "b.txt"]);
        let end = repo.checkpoint().commit.unwrap();
        // Since: an edit that is only on disk, in a file now held open with
        // no sharing at all.
        repo.write("b.txt", "bee, edited again\n");
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(repo.0.join("b.txt"))
            .unwrap();
        forget(&repo.0);
        let result = rewind(repo.root(), start, Some(end), None);
        drop(held);
        let err = result.unwrap_err();
        assert!(err.contains("b.txt"), "{err}");
        assert!(err.contains("nothing was changed"), "{err}");
        assert_eq!(repo.read("a.txt").unwrap(), "one, edited\n");
        assert_eq!(repo.read("b.txt").unwrap(), "bee, edited again\n");
    }

    /// The project folder's entries, `.git` aside, as the disk spells them.
    fn names(repo: &Scratch) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&repo.0)
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| name != ".git")
            .collect();
        names.sort();
        names
    }

    #[test]
    fn rewinding_a_rename_in_case_only_leaves_the_file_in_place() {
        let repo = Scratch::repo("case-rename");
        repo.write("Foo.ts", "export const foo = 1;\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        repo.git(&["mv", "Foo.ts", "foo.ts"]);
        let end = repo.checkpoint().commit.unwrap();

        forget(&repo.0);
        let rewound = rewind(repo.root(), start, Some(end), None).unwrap();
        assert_eq!(rewound.error, None);
        // Back under its old name — not written back and then taken away
        // again as "foo.ts", which on NTFS is the same file.
        assert_eq!(names(&repo), vec!["Foo.ts".to_string()]);
        assert_eq!(repo.read("Foo.ts").unwrap(), "export const foo = 1;\n");

        forget(&repo.0);
        undo(repo.root(), rewound.safety, rewound.paths).unwrap();
        assert_eq!(names(&repo).len(), 1);
        assert_eq!(repo.read("foo.ts").unwrap(), "export const foo = 1;\n");
    }

    #[test]
    fn a_folder_the_turn_made_where_a_file_was_goes_before_the_file_comes_back() {
        let repo = Scratch::repo("file-to-folder");
        repo.write("notes", "a file\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        std::fs::remove_file(repo.0.join("notes")).unwrap();
        repo.write("notes/one.md", "now a folder\n");
        let end = repo.checkpoint().commit.unwrap();

        forget(&repo.0);
        let rewound = rewind(repo.root(), start, Some(end), None).unwrap();
        assert_eq!(rewound.error, None);
        assert_eq!(repo.read("notes").unwrap(), "a file\n");
        assert_eq!((rewound.restored, rewound.removed), (1, 1));
    }

    #[test]
    fn a_file_with_a_folder_or_a_file_in_its_way_is_left_alone() {
        let repo = Scratch::repo("in-the-way");
        repo.write("a.txt", "one\n");
        repo.write("dir/b.txt", "bee\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        std::fs::remove_file(repo.0.join("a.txt")).unwrap();
        std::fs::remove_dir_all(repo.0.join("dir")).unwrap();
        let end = repo.checkpoint().commit.unwrap();
        // After the turn: a folder where a.txt was, a file where dir was —
        // ignored, so no snapshot holds them.
        repo.write(".gitignore", "a.txt/\ndir\n");
        repo.write("a.txt/keep.md", "yours\n");
        repo.write("dir", "yours too\n");

        forget(&repo.0);
        let only = vec!["a.txt".to_string(), "dir/b.txt".to_string()];
        let restored = rewind(repo.root(), start.clone(), Some(end.clone()), Some(only)).unwrap();
        let err = restored.error.unwrap();
        assert!(err.contains("left as it is"), "{err}");
        assert_eq!(restored.restored, 0);
        assert_eq!(repo.read("a.txt/keep.md").unwrap(), "yours\n");
        assert_eq!(repo.read("dir").unwrap(), "yours too\n");
    }

    /// A file that turns up between keeping the copies and writing — an
    /// agent still at work — is not written over or taken away.
    #[test]
    fn nothing_is_written_over_that_no_copy_was_kept_of() {
        let repo = Scratch::repo("uncopied");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let head = repo.git(&["rev-parse", "HEAD"]).trim().to_string();
        repo.write("a.txt", "written after the copies were kept\n");
        repo.write("b.txt", "so was this\n");
        let plan = Plan {
            restore: vec!["a.txt".into()],
            remove: vec!["b.txt".into()],
        };
        let matched = make_match(&repo.0, &head, plan, &[]);
        assert!(matched.error.unwrap().contains("no copy"));
        assert_eq!((matched.restored, matched.removed), (0, 0));
        assert_eq!(
            repo.read("a.txt").unwrap(),
            "written after the copies were kept\n"
        );
        assert_eq!(repo.read("b.txt").unwrap(), "so was this\n");
    }

    #[test]
    fn a_rewind_never_deletes_for_good_what_the_bin_cant_take() {
        let repo = Scratch::repo("no-bin");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        repo.write("a.txt", "one, edited\n");
        repo.write("huge.bin", "made by the turn, too big for the bin\n");
        let end = repo.checkpoint().commit.unwrap();

        crate::trash::pretend_no_bin("huge.bin");
        forget(&repo.0);
        let rewound = rewind(repo.root(), start, Some(end), None).unwrap();
        let err = rewound.error.unwrap();
        assert!(
            err.contains("huge.bin can't go to the Recycle Bin"),
            "{err}"
        );
        assert_eq!(
            repo.read("huge.bin").unwrap(),
            "made by the turn, too big for the bin\n"
        );
        // The rest still went back.
        assert_eq!(repo.read("a.txt").unwrap(), "one\n");
        assert_eq!((rewound.restored, rewound.removed), (1, 0));
    }

    #[test]
    fn a_file_git_cant_read_is_named() {
        let err = unreadable(b"error: open(\"src/b.txt\"): Permission denied\nerror: unable to index file 'src/b.txt'\nfatal: adding files failed\n");
        assert!(err.starts_with("src/b.txt couldn't be read"), "{err}");
        let err = unreadable(b"fatal: something else\n");
        assert!(err.contains("something else"), "{err}");
    }

    #[test]
    fn a_whole_turn_without_an_end_is_not_rewound() {
        let repo = Scratch::repo("no-end");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let start = repo.checkpoint().commit.unwrap();
        repo.write("a.txt", "the turn's edit\n");
        // After the turn ended — its end never recorded — someone else's work.
        repo.write("b.txt", "another agent's file\n");

        let err = rewind(repo.root(), start.clone(), None, None).unwrap_err();
        assert!(err.contains("end has no checkpoint"), "{err}");
        assert_eq!(repo.read("a.txt").unwrap(), "the turn's edit\n");
        assert_eq!(repo.read("b.txt").unwrap(), "another agent's file\n");
        // One file at a time is still a choice you can make.
        forget(&repo.0);
        let one = rewind(repo.root(), start, None, Some(vec!["a.txt".into()])).unwrap();
        assert_eq!(one.paths, vec!["a.txt".to_string()]);
        assert_eq!(repo.read("a.txt").unwrap(), "one\n");
        assert_eq!(repo.read("b.txt").unwrap(), "another agent's file\n");
    }

    #[test]
    fn a_start_shares_a_snapshot_from_the_last_second_and_an_end_never_does() {
        let repo = Scratch::repo("edges");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let deadline = Instant::now() + SNAPSHOT_TIMEOUT;
        let here = || locate(&repo.0, deadline).unwrap().unwrap();
        let located = here();
        // A snapshot that began just now, for another pane's turn. Planted
        // after git has been asked where the repository is, so a slow machine
        // can't age it past the second before the gate looks.
        let first = "a".repeat(40);
        lock_repos(gates()).insert(
            repo_key(&located.top),
            Gate {
                running: None,
                last: Some(Finished {
                    started: Instant::now(),
                    id: 0,
                    snapshot: Some(Snapshot {
                        commit: first.clone(),
                        tree: "b".repeat(40),
                        head: None,
                    }),
                }),
                next: 1,
                waiting: 0,
            },
        );
        // This turn's last edit, a moment after it began.
        repo.write("a.txt", "two\n");
        let started = checkpoint_of(located, Edge::Start, deadline)
            .commit
            .unwrap();
        assert_eq!(started, first, "panes starting together share one snapshot");
        let ended = checkpoint_of(here(), Edge::End, deadline).commit.unwrap();
        assert_ne!(ended, first);
        assert_eq!(repo.git(&["show", &format!("{ended}:a.txt")]), "two\n");
    }

    #[test]
    fn no_repository_and_a_bare_one_get_no_checkpoint() {
        let plain_dir = Scratch::new("no-repo");
        crate::roots::register(&plain_dir.0).unwrap();
        let checkpoint = take_checkpoint(&plain_dir.root(), Edge::Start);
        assert_eq!(checkpoint.commit, None);
        assert_eq!(checkpoint.repo, None);
        assert!(checkpoint.reason.is_some());

        let bare = Scratch::new("bare");
        bare.git(&["init", "--quiet", "--bare"]);
        crate::roots::register(&bare.0).unwrap();
        assert_eq!(take_checkpoint(&bare.root(), Edge::Start).commit, None);

        // A folder no project holds is not looked at at all.
        let stray = Scratch::new("stray");
        let refused = take_checkpoint(&stray.root(), Edge::Start);
        assert_eq!(refused.commit, None);
        assert!(refused.reason.unwrap().contains("outside"));
    }

    #[test]
    fn a_snapshot_out_of_time_gives_up_and_cleans_up() {
        let repo = Scratch::repo("timeout");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let located = locate(&repo.0, Instant::now() + SNAPSHOT_TIMEOUT)
            .unwrap()
            .unwrap();
        let err = snapshot(&located, Instant::now()).unwrap_err();
        assert!(err.contains("timed out"), "{err}");
        assert_eq!(plain(err), "git took too long");
        // Out of time before it began, a turn's checkpoint says why.
        let before = repo.untouchables();
        assert!(take(&located, SHARE_WINDOW, Busy::Start, Instant::now()).is_err());
        assert_eq!(repo.untouchables(), before);
    }

    fn same_repo(repo: &Repo) -> Repo {
        Repo {
            top: repo.top.clone(),
            git_dir: repo.git_dir.clone(),
            index: repo.index.clone(),
        }
    }

    /// Someone else's snapshot of `key`, begun `ago` and still going.
    fn plant_running(key: &str, ago: Duration, id: u64) {
        let mut repos = lock_repos(gates());
        let gate = repos.entry(key.to_string()).or_default();
        gate.last = None;
        gate.running = Some((Instant::now() - ago, id));
    }

    fn wait_until(what: &str, done: impl Fn() -> bool) {
        let until = Instant::now() + Duration::from_secs(30);
        while !done() {
            assert!(Instant::now() < until, "never: {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_busy_repository_is_waited_for_a_moment_or_shared() {
        let repo = Scratch::repo("busy");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let located = locate(&repo.0, Instant::now() + SNAPSHOT_TIMEOUT)
            .unwrap()
            .unwrap();
        let key = repo_key(&located.top);

        // Someone else's snapshot, started two seconds ago and never done: a
        // start waits a moment for it, then goes without.
        plant_running(&key, Duration::from_secs(2), 900);
        let started = Instant::now();
        let err = take(
            &located,
            SHARE_WINDOW,
            Busy::Start,
            started + SNAPSHOT_TIMEOUT,
        )
        .unwrap_err();
        assert_eq!(err, BUSY);
        assert!(started.elapsed() >= START_WAIT, "it didn't wait");
        assert!(
            started.elapsed() < SNAPSHOT_TIMEOUT,
            "it waited past its moment"
        );
        // Asked for, it waits — but never past its deadline.
        let err = take(
            &located,
            SHARE_WINDOW,
            Busy::Wait,
            Instant::now() + Duration::from_millis(50),
        )
        .unwrap_err();
        assert!(err.contains("timed out"), "{err}");

        // One that started just now is shared when it finishes.
        {
            let mut repos = lock_repos(gates());
            let gate = repos.entry(key.clone()).or_default();
            gate.running = Some((Instant::now(), 901));
        }
        let waiter = {
            let repo = same_repo(&located);
            std::thread::spawn(move || {
                take(
                    &repo,
                    SHARE_WINDOW,
                    Busy::Start,
                    Instant::now() + SNAPSHOT_TIMEOUT,
                )
            })
        };
        std::thread::sleep(Duration::from_millis(50));
        let shared = Snapshot {
            commit: "a".repeat(40),
            tree: "b".repeat(40),
            head: None,
        };
        drop(Slot {
            key: &key,
            id: 901,
            started: Instant::now(),
            snapshot: Some(shared),
        });
        let got = waiter.join().unwrap().unwrap();
        assert_eq!(got.commit, "a".repeat(40));
        assert!(lock_repos(gates()).get(&key).unwrap().running.is_none());
        lock_repos(gates()).remove(&key);
    }

    /// The live list of a running turn's files used to take a snapshot on
    /// every status change; a start that found one running for more than a
    /// second went without a checkpoint.
    #[test]
    fn a_start_waits_for_a_snapshot_already_running_and_takes_its_own() {
        let repo = Scratch::repo("start-waits");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let located = locate(&repo.0, Instant::now() + SNAPSHOT_TIMEOUT)
            .unwrap()
            .unwrap();
        let key = repo_key(&located.top);
        let begun = Instant::now() - Duration::from_secs(3);
        plant_running(&key, Duration::from_secs(3), 910);
        let finisher = {
            let key = key.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                drop(Slot {
                    key: &key,
                    id: 910,
                    started: begun,
                    snapshot: Some(Snapshot {
                        commit: "a".repeat(40),
                        tree: "b".repeat(40),
                        head: None,
                    }),
                });
            })
        };
        let got = take(
            &located,
            SHARE_WINDOW,
            Busy::Start,
            Instant::now() + SNAPSHOT_TIMEOUT,
        )
        .unwrap();
        finisher.join().unwrap();
        // Not the old one, begun before this turn: a snapshot of its own.
        assert_ne!(got.commit, "a".repeat(40));
        assert_eq!(
            repo.git(&["show", &format!("{}:a.txt", got.commit)]),
            "one\n"
        );
        lock_repos(gates()).remove(&key);
    }

    #[test]
    fn the_listing_gives_way_to_a_checkpoint_waiting_for_the_gate() {
        let repo = Scratch::repo("listing");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let located = locate(&repo.0, Instant::now() + SNAPSHOT_TIMEOUT)
            .unwrap()
            .unwrap();
        let key = repo_key(&located.top);
        // Too old for even the list to count as its own.
        let begun = Instant::now() - Duration::from_secs(10);
        plant_running(&key, Duration::from_secs(10), 920);

        // A turn's end waits for the gate…
        let end = {
            let repo = same_repo(&located);
            std::thread::spawn(move || {
                take(
                    &repo,
                    Duration::ZERO,
                    Busy::Wait,
                    Instant::now() + SNAPSHOT_TIMEOUT,
                )
            })
        };
        wait_until("the end waits", || {
            lock_repos(gates())
                .get(&key)
                .is_some_and(|gate| gate.waiting > 0)
        });
        // …and the panel asks for its list meanwhile.
        let listing = {
            let repo = same_repo(&located);
            std::thread::spawn(move || {
                take(
                    &repo,
                    LISTING_FRESH,
                    Busy::Listing,
                    Instant::now() + SNAPSHOT_TIMEOUT,
                )
            })
        };
        std::thread::sleep(Duration::from_millis(50));
        // The old snapshot ends with nothing to share.
        drop(Slot {
            key: &key,
            id: 920,
            started: begun,
            snapshot: None,
        });
        let ended = end.join().unwrap().unwrap();
        let listed = listing.join().unwrap().unwrap();
        // The end went first, and the list made do with its snapshot rather
        // than taking another.
        assert_eq!(listed.commit, ended.commit);
        lock_repos(gates()).remove(&key);
    }

    #[test]
    fn a_checkpoint_git_has_collected_says_so() {
        let repo = Scratch::repo("gone");
        repo.write("a.txt", "one\n");
        repo.commit_all("first");
        let err =
            turn_files(repo.root(), "1234567".into(), Some("abcdef0".into()), false).unwrap_err();
        assert!(err.contains("no longer"), "{err}");
        assert!(turn_files(repo.root(), "--output=x".into(), None, false).is_err());
    }
}
