//! Git and GitHub CLI, run as the user — their config, credentials and hooks.
//!
//! Subcommands are fixed. The frontend never sends a freeform git string.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::paths::{canonicalize_dir, normalize_rel, resolve_existing, to_posix};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_DIFF_BYTES: u64 = 1_000_000;
const MAX_DIFF_LINES: usize = 4000;
pub(crate) const GIT_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const GIT_REMOTE_TIMEOUT: Duration = Duration::from_secs(120);

/// Lines added and removed, as `git diff --numstat` counts them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineStat {
    pub added: u32,
    pub removed: u32,
    pub binary: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFile {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflict: bool,
    /// A whole untracked folder, listed once instead of file by file.
    pub folder: bool,
    /// The working tree against the index (or the whole file, when untracked).
    pub stat: Option<LineStat>,
    /// The index against HEAD.
    pub staged_stat: Option<LineStat>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub git: bool,
    pub repo: bool,
    pub branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitFile>,
    /// Every change git reported. More than `files` when the list was cut short.
    pub file_count: u32,
    /// Short name of HEAD's commit; `None` before the first commit.
    pub head: Option<String>,
    /// A merge, rebase, cherry-pick or revert waiting to be finished.
    pub operation: Option<String>,
    pub stashes: u32,
    /// When this repository last fetched, in unix seconds.
    pub last_fetch: Option<i64>,
    /// There is somewhere to push to and pull from.
    pub has_remote: bool,
    /// HEAD's full commit id from `# branch.oid`; `Some("")` before the first commit.
    #[serde(skip)]
    oid: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String,
    pub text: String,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHunk {
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
    /// What the hunk's lines were when it was drawn, for a working-tree or
    /// index diff (see `git_ops::hunk_fingerprints`); empty otherwise. Picked
    /// lines come back with it, so they are never applied to a hunk whose
    /// text changed under the same header.
    pub fingerprint: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiff {
    pub path: String,
    pub binary: bool,
    pub hunks: Vec<GitHunk>,
    /// Git answered with a merge conflict's combined diff (`diff --cc`,
    /// `@@@` hunks), which has nothing here to show line by line.
    pub conflict: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    pub name: String,
    pub current: bool,
    pub remote: bool,
    pub upstream: Option<String>,
    /// The upstream was deleted on the remote.
    pub gone: bool,
    pub ahead: u32,
    pub behind: u32,
    /// Committer date of the tip, unix seconds.
    pub timestamp: i64,
    /// The tip's subject line.
    pub subject: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranches {
    pub current: Option<String>,
    pub detached: bool,
    pub items: Vec<GitBranch>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub email: String,
    pub subject: String,
    pub timestamp: i64,
    pub parents: Vec<String>,
    /// Decorations as `git log` prints them: `HEAD -> main`, `origin/main`, `tag: v1`.
    pub refs: Vec<String>,
    /// Not on any remote-tracking branch yet.
    pub unpushed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub state: String,
    pub draft: bool,
    pub author: String,
    pub head: String,
    pub base: String,
    pub updated_at: Option<String>,
    /// `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED` or none.
    pub review: Option<String>,
    pub checks: Option<PrChecks>,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrChecks {
    pub passed: u32,
    pub failed: u32,
    pub pending: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrList {
    pub available: bool,
    pub items: Vec<PullRequest>,
    pub error: Option<String>,
}

pub(crate) fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

pub(crate) fn apply_git_env(cmd: &mut Command) {
    cmd.env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("GIT_LITERAL_PATHSPECS", "1");
}

/// Hide `://user:password@` and `://x-access-token:token@` in git/gh output.
pub(crate) fn redact_git_output(s: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"://[^/\s@]+:[^/\s@]+@").expect("redact pattern"));
    re.replace_all(s, "://***@").into_owned()
}

pub(crate) fn user_err(bytes: &[u8]) -> String {
    redact_git_output(String::from_utf8_lossy(bytes).trim())
}

pub(crate) fn wait_output_timeout(
    mut child: Child,
    timeout: Duration,
    program: &str,
) -> Result<Output, String> {
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout_h = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_h = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    // Most git calls finish in a few milliseconds; a fixed 50 ms nap added
    // ~25 ms to each one, and a status refresh makes several. Start short.
    let mut nap = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{program} timed out"));
                }
                thread::sleep(nap);
                nap = (nap * 2).min(Duration::from_millis(50));
            }
            Err(err) => return Err(format!("Could not run {program}: {err}")),
        }
    };

    Ok(Output {
        status,
        stdout: stdout_h.join().unwrap_or_default(),
        stderr: stderr_h.join().unwrap_or_default(),
    })
}

fn run_in_timeout(
    root: &Path,
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<Output, String> {
    run_with_input(root, program, args, None, timeout)
}

fn run_with_input(
    root: &Path,
    program: &str,
    args: &[&str],
    input: Option<Vec<u8>>,
    timeout: Duration,
) -> Result<Output, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(root)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_git_env(&mut cmd);
    hide_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("Could not run {program}: {err}"))?;
    if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
        // Written on its own thread so a full pipe can't stall the wait below.
        thread::spawn(move || {
            use std::io::Write;
            let _ = stdin.write_all(&input);
        });
    }
    wait_output_timeout(child, timeout, program)
}

pub(crate) fn run_in(root: &Path, program: &str, args: &[&str]) -> Result<Output, String> {
    run_in_timeout(root, program, args, GIT_TIMEOUT)
}

pub(crate) fn git(root: &Path, args: &[&str]) -> Result<Output, String> {
    git_timeout(root, args, GIT_TIMEOUT)
}

pub(crate) fn git_timeout(root: &Path, args: &[&str], timeout: Duration) -> Result<Output, String> {
    run_in_timeout(root, "git", args, timeout)
}

pub(crate) fn git_ok(root: &Path, args: &[&str]) -> Result<String, String> {
    git_ok_timeout(root, args, GIT_TIMEOUT)
}

pub(crate) fn git_ok_timeout(
    root: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<String, String> {
    output_ok(git_timeout(root, args, timeout)?, args)
}

/// Runs `git <args> --pathspec-from-file=- --pathspec-file-nul`, feeding the
/// paths on stdin. Thousands of paths overflow Windows' 32K command line.
pub(crate) fn git_ok_paths(root: &Path, args: &[&str], paths: &[String]) -> Result<String, String> {
    let mut full = args.to_vec();
    full.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(path.as_bytes());
        input.push(0);
    }
    let output = run_with_input(root, "git", &full, Some(input), GIT_TIMEOUT)?;
    output_ok(output, args)
}

fn output_ok(output: Output, args: &[&str]) -> Result<String, String> {
    if output.status.success() {
        return Ok(redact_git_output(&String::from_utf8_lossy(&output.stdout)));
    }
    let err = user_err(&output.stderr);
    if err.is_empty() {
        Err(format!(
            "git {} failed",
            args.first().copied().unwrap_or("")
        ))
    } else {
        Err(err)
    }
}

/// Checked on every status refresh, so a yes is remembered. A no is asked
/// again, in case git is installed while Keel is open.
fn git_installed() -> bool {
    static FOUND: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if FOUND.load(std::sync::atomic::Ordering::Relaxed) {
        return true;
    }
    let found = probe_git();
    if found {
        FOUND.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    found
}

fn probe_git() -> bool {
    let mut cmd = Command::new("git");
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_window(&mut cmd);
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

pub(crate) fn gh_installed() -> bool {
    let mut cmd = Command::new("gh");
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_window(&mut cmd);
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

fn empty_status(git: bool, repo: bool) -> GitStatus {
    GitStatus {
        git,
        repo,
        branch: None,
        detached: false,
        upstream: None,
        ahead: 0,
        behind: 0,
        files: Vec::new(),
        file_count: 0,
        head: None,
        operation: None,
        stashes: 0,
        last_fetch: None,
        has_remote: false,
        oid: None,
    }
}

fn status_from_xy(x: char, y: char) -> String {
    let letter = if x != '.' && x != ' ' { x } else { y };
    match letter {
        'A' => "added",
        'D' => "deleted",
        'R' => "renamed",
        'C' => "copied",
        'T' => "typechange",
        '?' => "untracked",
        _ => "modified",
    }
    .into()
}

fn skip_fields(line: &str, n: usize) -> &str {
    let mut rest = line;
    for _ in 0..n {
        let Some(idx) = rest.find(' ') else {
            return "";
        };
        rest = &rest[idx + 1..];
    }
    rest
}

fn first_token(line: &str) -> &str {
    line.split(' ').next().unwrap_or("")
}

fn is_octal_mode(token: &str) -> bool {
    (token.len() == 5 || token.len() == 6) && token.bytes().all(|b| matches!(b, b'0'..=b'7'))
}

fn is_oid(token: &str) -> bool {
    (token.len() == 40 || token.len() == 64) && token.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_rename_score(token: &str) -> bool {
    let mut chars = token.chars();
    matches!(chars.next(), Some('R' | 'C')) && chars.all(|c| c.is_ascii_digit())
}

/// Path after porcelain v2 metadata. Git prints two or three object names
/// depending on version, so a fixed field count eats the path.
fn v2_xy_and_path(line: &str) -> Option<(char, char, &str)> {
    let bytes = line.as_bytes();
    if bytes.len() < 4 || bytes[1] != b' ' {
        return None;
    }
    let kind = bytes[0];
    let x = bytes[2] as char;
    let y = bytes[3] as char;
    // `1`/`2`/`u`, then XY, then submodule state.
    let mut rest = skip_fields(line, 3);
    while is_octal_mode(first_token(rest)) {
        rest = skip_fields(rest, 1);
    }
    while is_oid(first_token(rest)) {
        rest = skip_fields(rest, 1);
    }
    if kind == b'2' && is_rename_score(first_token(rest)) {
        rest = skip_fields(rest, 1);
    }
    if rest.is_empty() {
        return None;
    }
    Some((x, y, rest))
}

fn parse_ab(value: &str) -> (u32, u32) {
    let mut ahead = 0;
    let mut behind = 0;
    for part in value.split_whitespace() {
        if let Some(rest) = part.strip_prefix('+') {
            ahead = rest.parse().unwrap_or(0);
        } else if let Some(rest) = part.strip_prefix('-') {
            behind = rest.parse().unwrap_or(0);
        }
    }
    (ahead, behind)
}

/// `git status --porcelain=v2 -z --branch`.
pub fn parse_status(raw: &[u8]) -> GitStatus {
    let mut status = empty_status(true, true);
    let mut parts = raw.split(|b| *b == 0);
    while let Some(part) = parts.next() {
        if part.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(part);
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            if rest == "(detached)" {
                status.detached = true;
                status.branch = None;
            } else {
                status.branch = Some(rest.to_string());
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.oid ") {
            let initial = rest == "(initial)";
            status.oid = Some(if initial {
                String::new()
            } else {
                rest.to_string()
            });
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            status.upstream = Some(rest.to_string());
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.ab ") {
            let (ahead, behind) = parse_ab(rest);
            status.ahead = ahead;
            status.behind = behind;
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some(path) = line.strip_prefix("? ") {
            let path = path.replace('\\', "/");
            // `--untracked-files=normal` names a wholly untracked folder `dir/`.
            let folder = path.ends_with('/');
            status.files.push(GitFile {
                path: path.trim_end_matches('/').to_string(),
                orig_path: None,
                status: "untracked".into(),
                staged: false,
                unstaged: true,
                untracked: true,
                conflict: false,
                folder,
                stat: None,
                staged_stat: None,
            });
            continue;
        }
        if line.starts_with("u ") {
            let Some((_, _, path)) = v2_xy_and_path(&line) else {
                continue;
            };
            status.files.push(GitFile {
                path: path.replace('\\', "/"),
                orig_path: None,
                status: "conflict".into(),
                staged: false,
                unstaged: true,
                untracked: false,
                conflict: true,
                folder: false,
                stat: None,
                staged_stat: None,
            });
            continue;
        }
        if line.starts_with("1 ") || line.starts_with("2 ") {
            let rename = line.starts_with("2 ");
            let Some((x, y, path)) = v2_xy_and_path(&line) else {
                continue;
            };
            let orig = if rename {
                parts
                    .next()
                    .map(|b| String::from_utf8_lossy(b).replace('\\', "/"))
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            let path = path.replace('\\', "/");
            if path.is_empty() {
                continue;
            }
            let staged = x != '.' && x != ' ';
            let unstaged = y != '.' && y != ' ';
            status.files.push(GitFile {
                path,
                orig_path: orig,
                status: if x == 'U' || y == 'U' {
                    "conflict".into()
                } else {
                    status_from_xy(x, y)
                },
                staged,
                unstaged,
                untracked: false,
                conflict: x == 'U' || y == 'U',
                folder: false,
                stat: None,
                staged_stat: None,
            });
        }
    }
    status.file_count = u32::try_from(status.files.len()).unwrap_or(u32::MAX);
    status
}

fn parse_hunk_header(header: &str) -> Option<(u32, u32, u32, u32)> {
    // @@ -oldStart,oldLines +newStart,newLines @@
    let rest = header.strip_prefix("@@ ")?;
    let mut old_start = 0u32;
    let mut old_lines = 1u32;
    let mut new_start = 0u32;
    let mut new_lines = 1u32;
    for token in rest.split_whitespace() {
        if let Some(spec) = token.strip_prefix('-') {
            let mut bits = spec.split(',');
            old_start = bits.next()?.parse().ok()?;
            if let Some(n) = bits.next() {
                old_lines = n.parse().ok()?;
            }
        } else if let Some(spec) = token.strip_prefix('+') {
            let mut bits = spec.split(',');
            new_start = bits.next()?.parse().ok()?;
            if let Some(n) = bits.next() {
                new_lines = n.parse().ok()?;
            }
        }
    }
    Some((old_start, old_lines, new_start, new_lines))
}

fn push_diff_line(hunk: &mut GitHunk, total: &mut usize, line: DiffLine) -> bool {
    if *total >= MAX_DIFF_LINES {
        hunk.lines.push(DiffLine {
            kind: "meta".into(),
            text: "diff truncated".into(),
            old_no: None,
            new_no: None,
        });
        return false;
    }
    hunk.lines.push(line);
    *total += 1;
    true
}

/// Whether git said this is a binary file's diff. Only a header line can say
/// so: every line of a hunk starts with ` `, `+`, `-` or `\`. Searching the
/// whole output used to take a text diff that merely *contains* those words —
/// this file's own, for one — for binary, so it showed no lines and couldn't
/// be staged.
pub(crate) fn is_binary_diff(raw: &str) -> bool {
    raw.lines().any(|line| {
        let line = line.trim_end_matches('\r');
        (line.starts_with("Binary files ") && line.ends_with(" differ"))
            || line == "GIT binary patch"
    })
}

pub(crate) fn parse_diff(raw: &str, path: &str) -> GitDiff {
    if is_binary_diff(raw) {
        return GitDiff {
            path: path.to_string(),
            binary: true,
            hunks: Vec::new(),
            conflict: false,
        };
    }
    let conflict = raw
        .lines()
        .any(|line| line.starts_with("diff --cc ") || line.starts_with("@@@ "));
    let mut hunks = Vec::new();
    let mut current: Option<GitHunk> = None;
    let mut old_no = 0u32;
    let mut new_no = 0u32;
    let mut total = 0usize;
    for line in raw.lines() {
        if line.starts_with("@@ ") {
            if let Some(hunk) = current.take() {
                hunks.push(hunk);
            }
            let (os, ol, ns, nl) = parse_hunk_header(line).unwrap_or((0, 0, 0, 0));
            old_no = os;
            new_no = ns;
            current = Some(GitHunk {
                header: line.to_string(),
                old_start: os,
                old_lines: ol,
                new_start: ns,
                new_lines: nl,
                lines: Vec::new(),
                fingerprint: String::new(),
            });
            continue;
        }
        let Some(hunk) = current.as_mut() else {
            continue;
        };
        let keep = if let Some(text) = line.strip_prefix('+') {
            let ok = push_diff_line(
                hunk,
                &mut total,
                DiffLine {
                    kind: "add".into(),
                    text: text.to_string(),
                    old_no: None,
                    new_no: Some(new_no),
                },
            );
            new_no += 1;
            ok
        } else if let Some(text) = line.strip_prefix('-') {
            let ok = push_diff_line(
                hunk,
                &mut total,
                DiffLine {
                    kind: "del".into(),
                    text: text.to_string(),
                    old_no: Some(old_no),
                    new_no: None,
                },
            );
            old_no += 1;
            ok
        } else if let Some(text) = line.strip_prefix(' ') {
            let ok = push_diff_line(
                hunk,
                &mut total,
                DiffLine {
                    kind: "ctx".into(),
                    text: text.to_string(),
                    old_no: Some(old_no),
                    new_no: Some(new_no),
                },
            );
            old_no += 1;
            new_no += 1;
            ok
        } else if line == "\\ No newline at end of file" {
            push_diff_line(
                hunk,
                &mut total,
                DiffLine {
                    kind: "meta".into(),
                    text: line.to_string(),
                    old_no: None,
                    new_no: None,
                },
            )
        } else {
            true
        };
        if !keep {
            break;
        }
    }
    if let Some(hunk) = current {
        hunks.push(hunk);
    }
    GitDiff {
        path: path.to_string(),
        binary: false,
        hunks,
        conflict,
    }
}

pub(crate) fn rel_arg(root: &Path, rel: &str) -> Result<String, String> {
    canonicalize_dir(root)?;
    rel_path(rel)
}

fn rel_path(rel: &str) -> Result<String, String> {
    let path = normalize_rel(rel)?;
    if path.as_os_str().is_empty() {
        return Err("Pick a file inside the project.".into());
    }
    Ok(to_posix(&path))
}

pub(crate) fn rels(root: &Path, paths: &[String]) -> Result<Vec<String>, String> {
    canonicalize_dir(root)?;
    paths.iter().map(|p| rel_path(p)).collect()
}

pub fn ls_files(root: &Path) -> Result<Vec<String>, String> {
    let output = git_ok(root, &["ls-files", "-z"])?;
    Ok(output
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect())
}

#[tauri::command]
pub async fn git_status(root: String) -> Result<GitStatus, String> {
    crate::blocking::run(move || git_status_blocking(root)).await
}

fn git_status_blocking(root: String) -> Result<GitStatus, String> {
    if !git_installed() {
        return Ok(empty_status(false, false));
    }
    let root = crate::roots::require(&root)?;
    let mut status = git_status_core(&root)?;
    if status.repo {
        enrich_status(&root, &mut status);
        cap_files(&mut status);
    }
    Ok(status)
}

/// Past this many untracked files — a `node_modules` nobody ignored — each
/// wholly untracked folder is listed once instead of file by file.
const MAX_UNTRACKED_FILES: usize = 1000;
/// The most changes sent to the panel; the rest are only counted.
const MAX_STATUS_FILES: usize = 5000;
/// Line counts diff every tracked change, so past this many they are skipped.
const MAX_NUMSTAT_FILES: usize = 2000;

/// Branch and files only, without the extras.
fn git_status_core(root: &Path) -> Result<GitStatus, String> {
    let status = run_status(root, "all")?;
    let untracked = status.files.iter().filter(|file| file.untracked).count();
    if untracked <= MAX_UNTRACKED_FILES {
        return Ok(status);
    }
    run_status(root, "normal")
}

fn cap_files(status: &mut GitStatus) {
    if status.files.len() <= MAX_STATUS_FILES {
        return;
    }
    // Conflicts block a commit, so they are never the ones left out.
    status.files.sort_by_key(|file| !file.conflict);
    status.files.truncate(MAX_STATUS_FILES);
}

fn run_status(root: &Path, untracked: &str) -> Result<GitStatus, String> {
    let untracked = format!("--untracked-files={untracked}");
    let output = git(
        root,
        &["status", "--porcelain=v2", "-z", "--branch", &untracked],
    )?;
    if !output.status.success() {
        if not_a_git_repository(&output) {
            return Ok(empty_status(true, false));
        }
        let err = user_err(&output.stderr);
        if err.is_empty() {
            return Err("git status failed".into());
        }
        return Err(err);
    }
    Ok(parse_status(&output.stdout))
}

/// Untracked files this size or smaller get their lines counted.
const MAX_COUNTED_BYTES: u64 = 512 * 1024;
const MAX_COUNTED_FILES: usize = 300;

/// What one status refresh can hand the next for the same project: where its
/// git folders are, HEAD's short name for a commit, and whether it has a remote
/// as of its config files' last writes. Starting a git process costs tens of
/// milliseconds on Windows, and agents editing files ask for a status about once
/// a second, so a refresh only runs git for what may have changed.
#[derive(Clone, Default)]
struct RepoFacts {
    dirs: Option<(PathBuf, PathBuf)>,
    /// Commit id and its short name.
    head: Option<(String, Option<String>)>,
    /// Config modification times, and whether a remote was configured then.
    remote: Option<(ConfigStamp, bool)>,
}

type ConfigStamp = (Option<SystemTime>, Option<SystemTime>);

fn repo_facts() -> &'static Mutex<HashMap<PathBuf, RepoFacts>> {
    static FACTS: OnceLock<Mutex<HashMap<PathBuf, RepoFacts>>> = OnceLock::new();
    FACTS.get_or_init(Default::default)
}

/// Remotes live in the shared config, or in a worktree's own.
fn config_stamp(git_dir: &Path, common_dir: &Path) -> ConfigStamp {
    let modified = |path: PathBuf| {
        std::fs::metadata(path)
            .and_then(|meta| meta.modified())
            .ok()
    };
    (
        modified(common_dir.join("config")),
        modified(git_dir.join("config.worktree")),
    )
}

/// The extras around a status: HEAD, an operation in progress, stashes, the
/// last fetch, and how many lines each change touches.
fn enrich_status(root: &Path, status: &mut GitStatus) {
    let mut facts = repo_facts()
        .lock()
        .ok()
        .and_then(|cache| cache.get(root).cloned())
        .unwrap_or_default();
    // A repository moved or re-created under the same folder starts over.
    if facts
        .dirs
        .as_ref()
        .is_some_and(|(git_dir, _)| !git_dir.is_dir())
    {
        facts = RepoFacts::default();
    }
    if facts.dirs.is_none() {
        facts.dirs = git_dirs(root);
    }
    // Read before `git remote` runs, so a config written meanwhile is asked again.
    let stamp = facts
        .dirs
        .as_ref()
        .map(|(git_dir, common_dir)| config_stamp(git_dir, common_dir));
    let known_remote = match (&facts.remote, &stamp) {
        (Some((seen, remote)), Some(now)) if seen == now => Some(*remote),
        _ => None,
    };
    let known_head = match (&status.oid, &facts.head) {
        // `(initial)`: no commit yet, so no HEAD to name.
        (Some(oid), _) if oid.is_empty() => Some(None),
        (Some(oid), Some((seen, short))) if seen == oid => Some(short.clone()),
        _ => None,
    };
    let tracked = status.files.iter().filter(|file| !file.untracked).count();
    let diff = tracked <= MAX_NUMSTAT_FILES;
    let diff_unstaged = diff
        && status
            .files
            .iter()
            .any(|file| !file.untracked && file.unstaged);
    let diff_staged = diff && status.files.iter().any(|file| file.staged);
    // Independent git calls, so they run side by side: a refresh waits for
    // the slowest one instead of all of them in turn.
    let (head, has_remote, unstaged, staged) = thread::scope(|scope| {
        let head = scope.spawn(|| {
            known_head.unwrap_or_else(|| {
                git_ok(root, &["rev-parse", "--verify", "-q", "--short", "HEAD"])
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
        });
        // `None` when git failed: reported as no remote, and asked again next time.
        let remote = scope.spawn(|| {
            known_remote.or_else(|| {
                git_ok(root, &["remote"])
                    .ok()
                    .map(|out| !out.trim().is_empty())
            })
        });
        let unstaged = scope.spawn(|| numstat_map_if(diff_unstaged, root, false));
        let staged = numstat_map_if(diff_staged, root, true);
        (
            head.join().unwrap_or_default(),
            remote.join().unwrap_or_default(),
            unstaged.join().unwrap_or_default(),
            staged,
        )
    });
    status.head = head.clone();
    status.has_remote = has_remote.unwrap_or(false);
    if let Some((git_dir, common_dir)) = &facts.dirs {
        status.operation = repo_operation(git_dir);
        status.stashes = count_stashes(common_dir);
        status.last_fetch = modified_secs(&common_dir.join("FETCH_HEAD"));
    }
    apply_numstat(root, status, &unstaged, &staged);

    if let (Some(oid), Some(short)) = (status.oid.as_ref().filter(|oid| !oid.is_empty()), head) {
        facts.head = Some((oid.clone(), Some(short)));
    }
    if let (Some(stamp), Some(remote)) = (stamp, has_remote) {
        facts.remote = Some((stamp, remote));
    }
    if let Ok(mut cache) = repo_facts().lock() {
        cache.insert(root.to_path_buf(), facts);
    }
}

fn numstat_map_if(diff: bool, root: &Path, cached: bool) -> HashMap<String, LineStat> {
    if diff {
        numstat_map(root, cached)
    } else {
        HashMap::new()
    }
}

/// This worktree's git folder and the one its worktrees share.
pub(crate) fn git_dirs(root: &Path) -> Option<(PathBuf, PathBuf)> {
    let out = git_ok(
        root,
        &["rev-parse", "--absolute-git-dir", "--git-common-dir"],
    )
    .ok()?;
    let mut lines = out.lines().map(str::trim).filter(|line| !line.is_empty());
    let git_dir = PathBuf::from(lines.next()?);
    let common = PathBuf::from(lines.next()?);
    let common = if common.is_absolute() {
        common
    } else {
        root.join(common)
    };
    Some((git_dir, common))
}

pub(crate) fn repo_operation(git_dir: &Path) -> Option<String> {
    let op = if git_dir.join("rebase-merge").is_dir() || git_dir.join("rebase-apply").is_dir() {
        "rebase"
    } else if git_dir.join("MERGE_HEAD").is_file() {
        "merge"
    } else if git_dir.join("CHERRY_PICK_HEAD").is_file() {
        "cherry-pick"
    } else if git_dir.join("REVERT_HEAD").is_file() {
        "revert"
    } else {
        return None;
    };
    Some(op.into())
}

fn count_stashes(common_dir: &Path) -> u32 {
    std::fs::read_to_string(common_dir.join("logs").join("refs").join("stash"))
        .map(|log| log.lines().filter(|line| !line.trim().is_empty()).count() as u32)
        .unwrap_or(0)
}

fn modified_secs(path: &Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let secs = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs();
    i64::try_from(secs).ok()
}

/// `git diff --numstat -z`: `added<TAB>removed<TAB>path<NUL>`, or for
/// a rename `added<TAB>removed<TAB><NUL>from<NUL>to<NUL>`. Binary files count `-` for both.
pub(crate) fn parse_numstat(raw: &[u8]) -> Vec<(String, LineStat)> {
    let mut out = Vec::new();
    let mut parts = raw.split(|b| *b == 0);
    while let Some(part) = parts.next() {
        if part.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(part);
        let mut fields = line.splitn(3, '\t');
        let added = fields.next().unwrap_or("");
        let removed = fields.next().unwrap_or("");
        let Some(path) = fields.next() else {
            continue;
        };
        let binary = added == "-" || removed == "-";
        let stat = LineStat {
            added: added.parse().unwrap_or(0),
            removed: removed.parse().unwrap_or(0),
            binary,
        };
        let path = if path.is_empty() {
            // A rename: the source, then the destination, as their own fields.
            let _from = parts.next();
            match parts.next() {
                Some(to) => String::from_utf8_lossy(to).into_owned(),
                None => continue,
            }
        } else {
            path.to_string()
        };
        out.push((path.replace('\\', "/"), stat));
    }
    out
}

fn numstat_map(root: &Path, cached: bool) -> HashMap<String, LineStat> {
    let mut args = vec!["diff", "--numstat", "-z", "-M", "--no-color"];
    if cached {
        args.push("--cached");
    }
    match git(root, &args) {
        Ok(output) if output.status.success() => {
            parse_numstat(&output.stdout).into_iter().collect()
        }
        _ => HashMap::new(),
    }
}

fn count_lines(path: &Path) -> Option<LineStat> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_COUNTED_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes.contains(&0) {
        return Some(LineStat {
            binary: true,
            ..LineStat::default()
        });
    }
    let mut lines = bytes.iter().filter(|b| **b == b'\n').count() as u32;
    if bytes.last().is_some_and(|b| *b != b'\n') {
        lines += 1;
    }
    Some(LineStat {
        added: lines,
        removed: 0,
        binary: false,
    })
}

fn apply_numstat(
    root: &Path,
    status: &mut GitStatus,
    unstaged: &HashMap<String, LineStat>,
    staged: &HashMap<String, LineStat>,
) {
    let mut counted = 0;
    for file in &mut status.files {
        if file.untracked {
            if counted < MAX_COUNTED_FILES {
                counted += 1;
                file.stat = count_lines(&root.join(&file.path));
            }
            continue;
        }
        if file.unstaged {
            file.stat = unstaged.get(&file.path).copied();
        }
        if file.staged {
            file.staged_stat = staged.get(&file.path).copied();
        }
    }
}

fn not_a_git_repository(output: &Output) -> bool {
    if output.status.code() != Some(128) {
        return false;
    }
    let err = String::from_utf8_lossy(&output.stderr);
    err.contains("not a git repository") || err.contains("Not a git repository")
}

#[tauri::command]
pub async fn git_diff(
    root: String,
    path: String,
    staged: bool,
    context: Option<u32>,
) -> Result<GitDiff, String> {
    crate::blocking::run(move || git_diff_blocking(root, path, staged, context)).await
}

/// `--unified=N` for a number of context lines, capped so "the whole file"
/// stays one argument git accepts.
pub(crate) fn unified_arg(context: Option<u32>) -> String {
    format!("--unified={}", context.unwrap_or(3).min(1_000_000))
}

fn git_diff_blocking(
    root: String,
    path: String,
    staged: bool,
    context: Option<u32>,
) -> Result<GitDiff, String> {
    let root = crate::roots::require(&root)?;
    let rel = rel_arg(&root, &path)?;
    let unified = unified_arg(context);
    let mut args = vec!["diff", "--no-color", "--no-ext-diff", unified.as_str()];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(&rel);
    let output = git(&root, &args)?;
    // Fingerprinted as git wrote it, the way `git_apply_lines` reads it back;
    // what is shown has credentials in URLs hidden.
    let exact = String::from_utf8_lossy(&output.stdout).into_owned();
    let raw = output_ok(output, &args)?;
    // Git says nothing about an untracked file, so it shows whole, as added.
    // A tracked file with nothing unstaged — all of it staged, say — says
    // nothing too, and it used to show the same way, with Stage and Discard
    // buttons that had nothing to act on. Empty means nothing differs.
    if raw.trim().is_empty() && !staged && !in_index(&root, &rel) {
        if let Ok(path) = resolve_existing(&root, &rel) {
            if path.is_file() {
                return Ok(untracked_file_diff(rel, &path));
            }
        }
    }
    let mut diff = parse_diff(&raw, &rel);
    for (hunk, fingerprint) in diff
        .hunks
        .iter_mut()
        .zip(crate::git_ops::hunk_fingerprints(&exact))
    {
        hunk.fingerprint = fingerprint;
    }
    Ok(diff)
}

/// Whether git tracks `rel`: it has an entry in the index. When git can't
/// say, the answer is yes, so nothing is shown as new that might not be.
fn in_index(root: &Path, rel: &str) -> bool {
    match git_ok(root, &["ls-files", "--cached", "-z", "--", rel]) {
        Ok(listed) => !listed.trim_matches('\0').is_empty(),
        Err(_) => true,
    }
}

/// The committed copy of a file, for the editor's change gutter.
///
/// `Some("")` for a file git would pick up but has never committed, so all of
/// it reads as new. `None` when there is nothing to compare with: no repo, an
/// ignored file, or a blob that is binary or too big to diff.
#[tauri::command]
pub async fn git_base(root: String, path: String) -> Result<Option<String>, String> {
    crate::blocking::run(move || git_base_blocking(root, path)).await
}

fn git_base_blocking(root: String, path: String) -> Result<Option<String>, String> {
    let root = crate::roots::require(&root)?;
    let rel = rel_arg(&root, &path)?;
    // `./` resolves against the project folder, which may sit below the repo root.
    let spec = format!("HEAD:./{rel}");
    let output = git(&root, &["cat-file", "blob", &spec])?;
    if output.status.success() {
        let bytes = output.stdout;
        if bytes.len() as u64 > MAX_DIFF_BYTES || bytes.contains(&0) {
            return Ok(None);
        }
        return Ok(Some(String::from_utf8_lossy(&bytes).into_owned()));
    }
    let listed = git_ok(
        &root,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            &rel,
        ],
    );
    Ok(match listed {
        Ok(out) if !out.trim_matches('\0').is_empty() => Some(String::new()),
        _ => None,
    })
}

fn untracked_file_diff(rel: String, path: &Path) -> GitDiff {
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size > MAX_DIFF_BYTES {
        return GitDiff {
            path: rel,
            binary: true,
            hunks: Vec::new(),
            conflict: false,
        };
    }
    let bytes = std::fs::read(path).unwrap_or_default();
    if bytes.len() as u64 > MAX_DIFF_BYTES || bytes.contains(&0) {
        return GitDiff {
            path: rel,
            binary: true,
            hunks: Vec::new(),
            conflict: false,
        };
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines = Vec::new();
    let mut truncated = false;
    for (i, line) in text.lines().enumerate() {
        if lines.len() >= MAX_DIFF_LINES {
            truncated = true;
            break;
        }
        lines.push(DiffLine {
            kind: "add".into(),
            text: line.to_string(),
            old_no: None,
            new_no: Some((i as u32) + 1),
        });
    }
    if truncated {
        lines.push(DiffLine {
            kind: "meta".into(),
            text: "diff truncated".into(),
            old_no: None,
            new_no: None,
        });
    }
    let count = lines.iter().filter(|line| line.kind == "add").count() as u32;
    GitDiff {
        path: rel,
        binary: false,
        conflict: false,
        hunks: vec![GitHunk {
            header: format!("@@ -0,0 +1,{count} @@"),
            old_start: 0,
            old_lines: 0,
            new_start: 1,
            new_lines: count,
            lines,
            fingerprint: String::new(),
        }],
    }
}

/// `all` stages every change in the work tree, listed or not — the panel only
/// sees the first [`MAX_STATUS_FILES`].
#[tauri::command]
pub async fn git_stage(root: String, paths: Vec<String>, all: Option<bool>) -> Result<(), String> {
    crate::blocking::run(move || git_stage_blocking(root, paths, all.unwrap_or(false))).await
}

fn git_stage_blocking(root: String, paths: Vec<String>, all: bool) -> Result<(), String> {
    let root = crate::roots::require(&root)?;
    if all {
        return git_ok(&root, &["add", "--all"]).map(|_| ());
    }
    let rels = rels(&root, &paths)?;
    if rels.is_empty() {
        return Ok(());
    }
    git_ok_paths(&root, &["add"], &rels).map(|_| ())
}

#[tauri::command]
pub async fn git_unstage(
    root: String,
    paths: Vec<String>,
    all: Option<bool>,
) -> Result<(), String> {
    crate::blocking::run(move || git_unstage_blocking(root, paths, all.unwrap_or(false))).await
}

fn git_unstage_blocking(root: String, paths: Vec<String>, all: bool) -> Result<(), String> {
    let root = crate::roots::require(&root)?;
    if all {
        // Unlike `restore --staged`, this also works before the first commit.
        return git_ok(&root, &["reset", "-q"]).map(|_| ());
    }
    let rels = rels(&root, &paths)?;
    if rels.is_empty() {
        return Ok(());
    }
    git_ok_paths(&root, &["restore", "--staged"], &rels).map(|_| ())
}

/// Throw away changes to `paths`.
///
/// By default only what is not staged goes: the working tree is put back to
/// the index, and anything you staged stays staged. This is what discarding a
/// row under Changes means — it used to restore from HEAD, wiping the staged
/// half of the file too. `include_staged` puts each file back to its last
/// commit, index and all, for "discard everything" and rows under Staged.
///
/// Untracked files, and files new in the index that `include_staged` takes
/// out of it, go to the Recycle Bin rather than vanishing. One the bin can't
/// take is left where it is and answered with, for the panel to ask about;
/// `permanent` deletes those for good.
#[tauri::command]
pub async fn git_discard(
    root: String,
    paths: Vec<String>,
    include_staged: Option<bool>,
    permanent: Option<bool>,
) -> Result<Vec<String>, String> {
    crate::blocking::run(move || {
        git_discard_with(
            root,
            paths,
            include_staged.unwrap_or(false),
            permanent.unwrap_or(false),
        )
    })
    .await
}

/// Off the disk by way of the Recycle Bin, collecting what the bin can't take.
fn recycle_or_keep(
    root: &Path,
    rel: &str,
    permanent: bool,
    no_bin: &mut Vec<String>,
) -> Result<(), String> {
    match crate::trash::recycle_rel(root, rel, permanent) {
        Ok(()) => Ok(()),
        Err(crate::trash::Kept::NoBin) => {
            no_bin.push(rel.to_string());
            Ok(())
        }
        Err(crate::trash::Kept::Failed(err)) => Err(err),
    }
}

/// What `git status --untracked-files=normal` says about the paths a discard
/// may touch.
struct DiscardFacts {
    /// Untracked files and wholly untracked folders.
    untracked: HashSet<String>,
    /// Those folders again, as `dir/`, to match files inside them.
    untracked_folders: Vec<String>,
    /// Staged as new — added, or the new name of a rename or copy — so HEAD
    /// has nothing to restore them to. Maps to the old name of a rename.
    new_in_index: HashMap<String, Option<String>>,
}

fn discard_facts(root: &Path) -> Result<DiscardFacts, String> {
    let status = run_status(root, "normal")?;
    let mut facts = DiscardFacts {
        untracked: HashSet::new(),
        untracked_folders: Vec::new(),
        new_in_index: HashMap::new(),
    };
    for file in status.files {
        if file.untracked {
            if file.folder {
                facts.untracked_folders.push(format!("{}/", file.path));
            }
            facts.untracked.insert(file.path);
        } else if file.staged && matches!(file.status.as_str(), "added" | "renamed" | "copied") {
            let orig = (file.status == "renamed")
                .then_some(file.orig_path)
                .flatten();
            facts.new_in_index.insert(file.path, orig);
        }
    }
    Ok(facts)
}

#[cfg(test)]
fn git_discard_blocking(
    root: String,
    paths: Vec<String>,
    include_staged: bool,
) -> Result<(), String> {
    let no_bin = git_discard_with(root, paths, include_staged, false)?;
    if no_bin.is_empty() {
        Ok(())
    } else {
        Err(crate::trash::no_bin(&no_bin.join(", ")))
    }
}

fn git_discard_with(
    root: String,
    paths: Vec<String>,
    include_staged: bool,
    permanent: bool,
) -> Result<Vec<String>, String> {
    let root = crate::roots::require(&root)?;
    let facts = discard_facts(&root)?;
    let mut tracked = Vec::new();
    let mut fresh = Vec::new();
    let mut untracked = Vec::new();
    for rel in rels(&root, &paths)? {
        let inside_untracked = facts
            .untracked_folders
            .iter()
            .any(|folder| rel.starts_with(folder.as_str()));
        if facts.untracked.contains(&rel) || inside_untracked {
            untracked.push(rel);
        } else if let Some(orig) = facts.new_in_index.get(&rel).filter(|_| include_staged) {
            // Restoring it from HEAD would delete it outright; a rename's old
            // name comes back from HEAD instead.
            if let Some(orig) = orig {
                tracked.push(orig.clone());
            }
            fresh.push(rel);
        } else {
            tracked.push(rel);
        }
    }
    if !tracked.is_empty() {
        let restore: &[&str] = if include_staged {
            &["restore", "--source=HEAD", "--staged", "--worktree"]
        } else {
            // The source defaults to the index: staged work is what it goes back to.
            &["restore", "--worktree"]
        };
        git_ok_paths(&root, restore, &tracked)?;
    }
    let mut no_bin = Vec::new();
    if !fresh.is_empty() {
        // Out of the index (HEAD never had them), then off the disk the safe way.
        git_ok_paths(&root, &["restore", "--staged"], &fresh)?;
        for rel in &fresh {
            if std::fs::symlink_metadata(root.join(normalize_rel(rel)?)).is_ok() {
                recycle_or_keep(&root, rel, permanent, &mut no_bin)?;
            }
        }
    }
    // To the Recycle Bin; a link goes as itself, never followed out of the project.
    for rel in untracked {
        recycle_or_keep(&root, &rel, permanent, &mut no_bin)?;
    }
    Ok(no_bin)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommitOptions {
    /// Replace the last commit instead of adding one.
    pub amend: bool,
    /// Add a `Signed-off-by` trailer.
    pub signoff: bool,
    /// Skip the pre-commit and commit-msg hooks.
    pub no_verify: bool,
}

#[tauri::command]
pub async fn git_commit(
    root: String,
    message: String,
    options: Option<CommitOptions>,
) -> Result<String, String> {
    let options = options.unwrap_or_default();
    crate::blocking::run(move || git_commit_blocking(root, message, options)).await
}

fn git_commit_blocking(
    root: String,
    message: String,
    options: CommitOptions,
) -> Result<String, String> {
    let message = message.trim().to_string();
    if message.is_empty() {
        return Err("Write a commit message first.".into());
    }
    let root = crate::roots::require(&root)?;
    let mut args = vec!["commit", "-F", "-"];
    if options.amend {
        args.push("--amend");
    }
    if options.signoff {
        args.push("--signoff");
    }
    if options.no_verify {
        args.push("--no-verify");
    }
    let mut cmd = Command::new("git");
    cmd.args(&args)
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_git_env(&mut cmd);
    hide_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("Could not run git: {err}"))?;
    {
        use std::io::Write;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "git did not accept the commit message.".to_string())?;
        stdin
            .write_all(message.as_bytes())
            .map_err(|err| err.to_string())?;
    }
    let output = wait_output_timeout(child, GIT_TIMEOUT, "git")?;
    if !output.status.success() {
        let err = user_err(&output.stderr);
        if err.is_empty() {
            return Err("git commit failed".into());
        }
        return Err(err);
    }
    git_ok(&root, &["rev-parse", "--short", "HEAD"]).map(|s| s.trim().to_string())
}

pub(crate) fn valid_remote_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .bytes()
            .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
}

fn pick_remote(listing: &str) -> Option<String> {
    let names: Vec<&str> = listing
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let chosen = if names.iter().copied().any(|n| n == "origin") {
        "origin"
    } else {
        names.first().copied()?
    };
    valid_remote_name(chosen).then(|| chosen.to_string())
}

pub(crate) fn default_remote(root: &Path) -> String {
    git_ok(root, &["remote"])
        .ok()
        .and_then(|out| pick_remote(&out))
        .unwrap_or_else(|| "origin".into())
}

#[tauri::command]
pub async fn git_push(
    root: String,
    set_upstream: bool,
    force: Option<bool>,
) -> Result<String, String> {
    let force = force.unwrap_or(false);
    crate::blocking::run(move || git_push_blocking(root, set_upstream, force)).await
}

fn git_push_blocking(root: String, set_upstream: bool, force: bool) -> Result<String, String> {
    let root = crate::roots::require(&root)?;
    let has_upstream = git_ok(
        &root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .is_ok();
    // A lease rather than a bare force: it refuses if the remote moved since
    // the last fetch, so nobody else's work is thrown away.
    let lease = force.then_some("--force-with-lease");
    let output = if has_upstream && !set_upstream {
        let mut args = vec!["push"];
        args.extend(lease);
        git_timeout(&root, &args, GIT_REMOTE_TIMEOUT)?
    } else {
        let remote = default_remote(&root);
        let mut args = vec!["push", "-u"];
        args.extend(lease);
        args.extend([remote.as_str(), "HEAD"]);
        git_timeout(&root, &args, GIT_REMOTE_TIMEOUT)?
    };
    let stdout = redact_git_output(&String::from_utf8_lossy(&output.stdout));
    let stderr = user_err(&output.stderr);
    if output.status.success() {
        let msg = if stdout.trim().is_empty() {
            stderr
        } else {
            stdout.trim().to_string()
        };
        Ok(if msg.is_empty() {
            "Pushed.".into()
        } else {
            msg
        })
    } else {
        Err(if stderr.is_empty() {
            "git push failed".into()
        } else {
            stderr
        })
    }
}

#[tauri::command]
pub async fn git_pull(root: String, mode: Option<String>) -> Result<String, String> {
    crate::blocking::run(move || git_pull_blocking(root, mode)).await
}

fn git_pull_blocking(root: String, mode: Option<String>) -> Result<String, String> {
    let root = crate::roots::require(&root)?;
    let flag = match mode.as_deref().unwrap_or("ff-only") {
        "ff-only" => "--ff-only",
        "rebase" => "--rebase",
        "merge" => "--no-rebase",
        other => return Err(format!("Unknown pull mode: {other}")),
    };
    git_ok_timeout(&root, &["pull", flag], GIT_REMOTE_TIMEOUT).map(|s| {
        let t = s.trim();
        if t.is_empty() {
            "Already up to date.".into()
        } else {
            t.to_string()
        }
    })
}

#[tauri::command]
pub async fn git_fetch(root: String) -> Result<String, String> {
    crate::blocking::run(move || git_fetch_blocking(root)).await
}

fn git_fetch_blocking(root: String) -> Result<String, String> {
    let root = crate::roots::require(&root)?;
    git_ok_timeout(&root, &["fetch", "--all", "--prune"], GIT_REMOTE_TIMEOUT).map(|s| {
        let t = s.trim();
        if t.is_empty() {
            "Fetched.".into()
        } else {
            t.to_string()
        }
    })
}

#[tauri::command]
pub async fn git_branches(root: String) -> Result<GitBranches, String> {
    crate::blocking::run(move || git_branches_blocking(root)).await
}

fn git_branches_blocking(root: String) -> Result<GitBranches, String> {
    let root = crate::roots::require(&root)?;
    let detached = git_ok(&root, &["symbolic-ref", "-q", "HEAD"]).is_err();
    let current = git_ok(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s != "HEAD");
    let raw = git_ok(
        &root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(refname)%00%(upstream:track)%00%(committerdate:unix)%00%(contents:subject)",
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    let mut items = Vec::new();
    for line in raw.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let mut bits = line.split('\0');
        let name = bits.next().unwrap_or("").to_string();
        let head = bits.next().unwrap_or("");
        let upstream = bits.next().unwrap_or("");
        let refname = bits.next().unwrap_or("");
        let track = bits.next().unwrap_or("");
        let timestamp = bits.next().unwrap_or("0").parse().unwrap_or(0);
        let subject = bits.next().unwrap_or("").to_string();
        // `refs/remotes/origin/HEAD` is a pointer, not a branch.
        let remote = refname.starts_with("refs/remotes/");
        if name.is_empty() || (remote && refname.ends_with("/HEAD")) {
            continue;
        }
        let (ahead, behind, gone) = parse_track(track);
        items.push(GitBranch {
            current: head == "*",
            remote,
            upstream: if upstream.is_empty() {
                None
            } else {
                Some(upstream.to_string())
            },
            gone,
            ahead,
            behind,
            timestamp,
            subject,
            name,
        });
    }
    Ok(GitBranches {
        current,
        detached,
        items,
    })
}

/// `%(upstream:track)`: `[ahead 1, behind 2]`, `[gone]`, or nothing.
pub(crate) fn parse_track(track: &str) -> (u32, u32, bool) {
    let inner = track.trim().trim_start_matches('[').trim_end_matches(']');
    if inner == "gone" {
        return (0, 0, true);
    }
    let mut ahead = 0;
    let mut behind = 0;
    for part in inner.split(',') {
        let part = part.trim();
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (ahead, behind, false)
}

#[tauri::command]
pub async fn git_checkout(root: String, name: String) -> Result<(), String> {
    crate::blocking::run(move || git_checkout_blocking(root, name)).await
}

fn git_checkout_blocking(root: String, name: String) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.contains("..") || name.starts_with('-') {
        return Err("That is not a branch name.".into());
    }
    let root = crate::roots::require(&root)?;
    git_ok(&root, &["checkout", name]).map(|_| ())
}

#[tauri::command]
pub async fn git_branch_create(
    root: String,
    name: String,
    checkout: bool,
    start: Option<String>,
) -> Result<(), String> {
    crate::blocking::run(move || git_branch_create_blocking(root, name, checkout, start)).await
}

fn git_branch_create_blocking(
    root: String,
    name: String,
    checkout: bool,
    start: Option<String>,
) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty()
        || name.contains("..")
        || name.starts_with('-')
        || name.contains(char::is_whitespace)
    {
        return Err("Pick a branch name without spaces.".into());
    }
    let start = start
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(crate::git_ops::checked_ref)
        .transpose()?;
    let root = crate::roots::require(&root)?;
    let mut args = if checkout {
        vec!["checkout", "-b", name]
    } else {
        vec!["branch", name]
    };
    args.extend(start);
    git_ok(&root, &args).map(|_| ())
}

#[tauri::command]
pub async fn git_branch_delete(
    root: String,
    name: String,
    force: Option<bool>,
) -> Result<(), String> {
    let force = force.unwrap_or(false);
    crate::blocking::run(move || git_branch_delete_blocking(root, name, force)).await
}

fn git_branch_delete_blocking(root: String, name: String, force: bool) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.contains("..") || name.starts_with('-') {
        return Err("That is not a branch name.".into());
    }
    let root = crate::roots::require(&root)?;
    // `-D` only when asked: it drops commits no other branch has.
    let flag = if force { "-D" } else { "-d" };
    git_ok(&root, &["branch", flag, name]).map(|_| ())
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LogOptions {
    /// Commits to step over, for paging.
    pub skip: u32,
    /// Every branch, remote and tag rather than just HEAD.
    pub all: bool,
    /// Only commits whose message contains this, ignoring case.
    pub query: Option<String>,
}

/// One record per commit, fields split by NUL, records by RS.
const LOG_FORMAT: &str = "--format=%H%x00%h%x00%an%x00%ae%x00%at%x00%P%x00%D%x00%s%x1e";

#[tauri::command]
pub async fn git_log(
    root: String,
    limit: u32,
    options: Option<LogOptions>,
) -> Result<Vec<GitCommit>, String> {
    let options = options.unwrap_or_default();
    crate::blocking::run(move || git_log_blocking(root, limit, options)).await
}

fn git_log_blocking(
    root: String,
    limit: u32,
    options: LogOptions,
) -> Result<Vec<GitCommit>, String> {
    let root = crate::roots::require(&root)?;
    let count = format!("-n{}", limit.clamp(1, 5000));
    let skip = format!("--skip={}", options.skip);
    let mut args = vec![
        "log",
        "--date-order",
        count.as_str(),
        skip.as_str(),
        LOG_FORMAT,
    ];
    // Not `--all`: that would walk the stash too and hang it off the graph.
    if options.all {
        args.extend(["--branches", "--remotes", "--tags", "HEAD"]);
    }
    let grep = options
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(|q| format!("--grep={q}"));
    if let Some(grep) = grep.as_deref() {
        args.extend(["-i", "-F", grep]);
    }
    let output = git(&root, &args)?;
    if !output.status.success() {
        let err = user_err(&output.stderr);
        // A fresh repository has no history to show, which is not an error.
        if err.contains("does not have any commits") || err.contains("unknown revision") {
            return Ok(Vec::new());
        }
        return Err(if err.is_empty() {
            "git log failed".into()
        } else {
            err
        });
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let unpushed = unpushed_commits(&root);
    Ok(parse_log(&raw, &unpushed))
}

/// Commits on a local branch that no remote-tracking branch has yet. Empty
/// when there is no remote at all, where "unpushed" would mean nothing.
fn unpushed_commits(root: &Path) -> std::collections::HashSet<String> {
    let has_remote = git_ok(root, &["remote"])
        .map(|out| !out.trim().is_empty())
        .unwrap_or(false);
    if !has_remote {
        return Default::default();
    }
    git_ok(
        root,
        &["rev-list", "-n1000", "--branches", "--not", "--remotes"],
    )
    .map(|out| out.lines().map(|line| line.trim().to_string()).collect())
    .unwrap_or_default()
}

pub(crate) fn parse_log(raw: &str, unpushed: &std::collections::HashSet<String>) -> Vec<GitCommit> {
    let mut commits = Vec::new();
    for record in raw.split('\u{1e}') {
        let record = record.trim_matches(|c| c == '\n' || c == '\r');
        if record.is_empty() {
            continue;
        }
        let mut bits = record.split('\0');
        let hash = bits.next().unwrap_or("").to_string();
        let short = bits.next().unwrap_or("").to_string();
        let author = bits.next().unwrap_or("").to_string();
        let email = bits.next().unwrap_or("").to_string();
        let timestamp = bits.next().unwrap_or("0").parse().unwrap_or(0);
        let parents = bits
            .next()
            .unwrap_or("")
            .split_whitespace()
            .map(str::to_string)
            .collect();
        let refs = bits
            .next()
            .unwrap_or("")
            .split(", ")
            .map(str::trim)
            // `origin/HEAD` only says which branch the remote calls its default.
            .filter(|r| !r.is_empty() && !(r.ends_with("/HEAD") && !r.starts_with("tag: ")))
            .map(str::to_string)
            .collect();
        let subject = bits.next().unwrap_or("").to_string();
        if hash.is_empty() {
            continue;
        }
        commits.push(GitCommit {
            unpushed: unpushed.contains(&hash),
            hash,
            short,
            author,
            email,
            subject,
            timestamp,
            parents,
            refs,
        });
    }
    commits
}

const PR_FIELDS: &str = "number,title,url,state,isDraft,author,headRefName,baseRefName,updatedAt,reviewDecision,statusCheckRollup,additions,deletions";

#[derive(Debug, Deserialize)]
struct GhPr {
    number: u32,
    title: String,
    url: String,
    state: String,
    #[serde(rename = "isDraft", default)]
    is_draft: bool,
    #[serde(default)]
    author: GhAuthor,
    #[serde(rename = "headRefName", default)]
    head_ref_name: String,
    #[serde(rename = "baseRefName", default)]
    base_ref_name: String,
    #[serde(rename = "updatedAt", default)]
    updated_at: Option<String>,
    #[serde(rename = "reviewDecision", default)]
    review_decision: Option<String>,
    #[serde(rename = "statusCheckRollup", default)]
    status_check_rollup: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    additions: u32,
    #[serde(default)]
    deletions: u32,
}

impl From<GhPr> for PullRequest {
    fn from(pr: GhPr) -> Self {
        PullRequest {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            state: pr.state,
            draft: pr.is_draft,
            author: pr.author.login,
            head: pr.head_ref_name,
            base: pr.base_ref_name,
            updated_at: pr.updated_at.filter(|s| !s.is_empty()),
            review: pr.review_decision.filter(|s| !s.is_empty()),
            checks: pr.status_check_rollup.as_deref().and_then(summarize_checks),
            additions: pr.additions,
            deletions: pr.deletions,
        }
    }
}

/// Check runs report a status and a conclusion; commit statuses a state.
pub(crate) fn summarize_checks(rollup: &[serde_json::Value]) -> Option<PrChecks> {
    if rollup.is_empty() {
        return None;
    }
    let mut checks = PrChecks::default();
    for check in rollup {
        let field = |name: &str| {
            check
                .get(name)
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_ascii_uppercase()
        };
        let (status, conclusion, state) = (field("status"), field("conclusion"), field("state"));
        let verdict = if !state.is_empty() {
            state
        } else if status != "COMPLETED" {
            "PENDING".into()
        } else {
            conclusion
        };
        match verdict.as_str() {
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => checks.passed += 1,
            "PENDING" | "EXPECTED" | "QUEUED" | "IN_PROGRESS" | "WAITING" | "" => {
                checks.pending += 1
            }
            _ => checks.failed += 1,
        }
    }
    Some(checks)
}

#[derive(Debug, Default, Deserialize)]
struct GhAuthor {
    #[serde(default)]
    login: String,
}

#[tauri::command]
pub async fn pr_list(root: String) -> Result<PrList, String> {
    crate::blocking::run(move || pr_list_blocking(root)).await
}

fn pr_list_blocking(root: String) -> Result<PrList, String> {
    if !gh_installed() {
        return Ok(PrList {
            available: false,
            items: Vec::new(),
            error: Some("Install GitHub CLI (gh) to manage pull requests.".into()),
        });
    }
    let root = crate::roots::require(&root)?;
    let output = run_in(
        &root,
        "gh",
        &["pr", "list", "--json", PR_FIELDS, "--limit", "40"],
    )?;
    if !output.status.success() {
        let err = user_err(&output.stderr);
        return Ok(PrList {
            available: true,
            items: Vec::new(),
            error: Some(if err.is_empty() {
                "gh pr list failed".into()
            } else {
                err
            }),
        });
    }
    let parsed: Vec<GhPr> = serde_json::from_slice(&output.stdout)
        .map_err(|err| format!("Could not read pull requests: {err}"))?;
    Ok(PrList {
        available: true,
        items: parsed.into_iter().map(PullRequest::from).collect(),
        error: None,
    })
}

#[tauri::command]
pub async fn pr_create(
    root: String,
    title: String,
    body: String,
    base: Option<String>,
    draft: bool,
) -> Result<PullRequest, String> {
    crate::blocking::run(move || pr_create_blocking(root, title, body, base, draft)).await
}

fn pr_create_blocking(
    root: String,
    title: String,
    body: String,
    base: Option<String>,
    draft: bool,
) -> Result<PullRequest, String> {
    if !gh_installed() {
        return Err("Install GitHub CLI (gh) to open a pull request.".into());
    }
    let title = title.trim();
    if title.is_empty() {
        return Err("Give the pull request a title.".into());
    }
    let root = crate::roots::require(&root)?;
    let mut args = vec![
        "pr".into(),
        "create".into(),
        "--title".into(),
        title.to_string(),
        "--body".into(),
        body,
    ];
    if let Some(base) = base.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--base".into());
        args.push(base.to_string());
    }
    if draft {
        args.push("--draft".into());
    }
    let owned: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = run_in(&root, "gh", &owned)?;
    if !output.status.success() {
        let err = user_err(&output.stderr);
        return Err(if err.is_empty() {
            "gh pr create failed".into()
        } else {
            err
        });
    }
    // `gh pr create` has no `--json`; it prints the new pull request's URL.
    let url = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .rfind(|line| line.starts_with("https://"))
        .map(str::to_string)
        .ok_or_else(|| "Opened the pull request, but gh did not say where.".to_string())?;
    let viewed = run_in(&root, "gh", &["pr", "view", &url, "--json", PR_FIELDS])?;
    if !viewed.status.success() {
        return Err(format!("Opened {url}, but could not read it back."));
    }
    let pr: GhPr = serde_json::from_slice(&viewed.stdout)
        .map_err(|err| format!("Opened the pull request, but could not read it back: {err}"))?;
    Ok(pr.into())
}

#[tauri::command]
pub async fn pr_checkout(root: String, number: u32) -> Result<(), String> {
    crate::blocking::run(move || pr_checkout_blocking(root, number)).await
}

fn pr_checkout_blocking(root: String, number: u32) -> Result<(), String> {
    if !gh_installed() {
        return Err("Install GitHub CLI (gh) to check out a pull request.".into());
    }
    let root = crate::roots::require(&root)?;
    let n = number.to_string();
    let output = run_in(&root, "gh", &["pr", "checkout", &n])?;
    if output.status.success() {
        Ok(())
    } else {
        let err = user_err(&output.stderr);
        Err(if err.is_empty() {
            "gh pr checkout failed".into()
        } else {
            err
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_branch_and_files() {
        let raw = b"# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\x001 .M N... 100644 100644 100644 e08dc408d526231a88734b3b57ee5d017db882b3 e08dc408d526231a88734b3b57ee5d017db882b3 src/App.tsx\0? notes.md\0";
        let status = parse_status(raw);
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!(status.upstream.as_deref(), Some("origin/main"));
        assert_eq!(status.ahead, 2);
        assert_eq!(status.behind, 1);
        assert_eq!(status.files.len(), 2);
        assert_eq!(status.files[0].path, "src/App.tsx");
        assert!(status.files[0].unstaged);
        assert!(!status.files[0].staged);
        assert!(status.files[1].untracked);
    }

    #[test]
    fn parses_three_object_names_and_spaces_in_path() {
        let raw = b"1 .M N... 100644 100644 100644 e08dc408d526231a88734b3b57ee5d017db882b3 e08dc408d526231a88734b3b57ee5d017db882b3 92e94d02047ad3b255b04691a4057402b6dd6014 src/my file.ts\0";
        let status = parse_status(raw);
        assert_eq!(status.files.len(), 1);
        assert_eq!(status.files[0].path, "src/my file.ts");
        assert!(status.files[0].unstaged);
        assert!(!status.files[0].untracked);
    }

    #[test]
    fn status_of_this_repo() {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("crate is inside the repo")
            .to_path_buf();
        let raw = git(
            &root,
            &[
                "status",
                "--porcelain=v2",
                "-z",
                "--branch",
                "--untracked-files=all",
            ],
        )
        .expect("git status raw")
        .stdout;
        let status = parse_status(&raw);
        let tracked_records = raw
            .split(|b| *b == 0)
            .filter(|part| {
                part.starts_with(b"1 ") || part.starts_with(b"2 ") || part.starts_with(b"u ")
            })
            .count();
        let tracked_files = status.files.iter().filter(|file| !file.untracked).count();
        assert_eq!(
            tracked_files, tracked_records,
            "modified files were dropped; parser saw {tracked_files} of {tracked_records}"
        );
        assert!(status.git);
        assert!(status.repo);
        assert!(status.branch.is_some() || status.detached);
    }

    #[test]
    fn parses_unified_diff() {
        let raw = "--- a/a\n+++ b/a\n@@ -1,3 +1,4 @@\n keep\n-old\n+new\n+added\n keep\n";
        let diff = parse_diff(raw, "a");
        assert_eq!(diff.hunks.len(), 1);
        assert_eq!(diff.hunks[0].lines.len(), 5);
        assert_eq!(diff.hunks[0].lines[1].kind, "del");
        assert_eq!(diff.hunks[0].lines[2].kind, "add");
    }

    #[test]
    fn only_the_header_says_a_diff_is_binary() {
        // A text diff of code that talks about binary diffs.
        let text = "diff --git a/git.rs b/git.rs\n--- a/git.rs\n+++ b/git.rs\n@@ -1,2 +1,2 @@\n-    if raw.contains(\"Binary files \") {\n+    if is_binary_diff(raw) {\n // GIT binary patch\n";
        let diff = parse_diff(text, "git.rs");
        assert!(!diff.binary);
        assert_eq!(diff.hunks.len(), 1);
        assert_eq!(diff.hunks[0].lines.len(), 3);

        let binary = "diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n";
        assert!(parse_diff(binary, "logo.png").binary);
        let patch =
            "diff --git a/x.bin b/x.bin\r\nindex 1..2 100644\r\nGIT binary patch\r\nliteral 3\r\n";
        assert!(is_binary_diff(patch));
    }

    #[test]
    fn redact_git_output_hides_passwords_in_urls() {
        assert_eq!(
            redact_git_output(
                "fatal: could not read from 'https://user:s3cret@github.com/org/repo.git'"
            ),
            "fatal: could not read from 'https://***@github.com/org/repo.git'"
        );
        assert_eq!(
            redact_git_output("https://x-access-token:ghs_abc@github.com/org/repo"),
            "https://***@github.com/org/repo"
        );
        assert_eq!(
            redact_git_output("https://github.com/org/repo.git"),
            "https://github.com/org/repo.git"
        );
        assert_eq!(
            redact_git_output("from https://alice:one@host/a and https://bob:two@host/b"),
            "from https://***@host/a and https://***@host/b"
        );
    }

    #[test]
    fn numstat_reads_counts_renames_and_binaries() {
        let raw = b"3\t1\tsrc/a.ts\x002\t0\t\x00old.ts\x00new.ts\x00-\t-\tlogo.png\x00";
        let stats = parse_numstat(raw);
        assert_eq!(stats.len(), 3);
        assert_eq!(stats[0].0, "src/a.ts");
        assert_eq!((stats[0].1.added, stats[0].1.removed), (3, 1));
        assert_eq!(stats[1].0, "new.ts");
        assert_eq!(stats[1].1.added, 2);
        assert!(stats[2].1.binary);
    }

    #[test]
    fn upstream_track_reads_ahead_behind_and_gone() {
        assert_eq!(parse_track("[ahead 2, behind 3]"), (2, 3, false));
        assert_eq!(parse_track("[behind 1]"), (0, 1, false));
        assert_eq!(parse_track("[gone]"), (0, 0, true));
        assert_eq!(parse_track(""), (0, 0, false));
    }

    #[test]
    fn log_reads_parents_refs_and_pushed_state() {
        let raw = "aaa\0a\0Ann\0ann@x\x00100\0bbb ccc\0HEAD -> main, origin/main, origin/HEAD, tag: v1\0Merge\x1e\nbbb\0b\0Bo\0bo@x\x0090\0\0\0First\x1e\n";
        let unpushed = std::collections::HashSet::from(["aaa".to_string()]);
        let commits = parse_log(raw, &unpushed);
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].parents, vec!["bbb", "ccc"]);
        assert_eq!(
            commits[0].refs,
            vec!["HEAD -> main", "origin/main", "tag: v1"]
        );
        assert!(commits[0].unpushed);
        assert!(commits[1].parents.is_empty());
        assert!(!commits[1].unpushed);
        assert_eq!(commits[1].subject, "First");
    }

    #[test]
    fn checks_sum_runs_and_statuses() {
        let rollup: Vec<serde_json::Value> = serde_json::from_str(
            r#"[
                {"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"},
                {"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""},
                {"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"},
                {"__typename":"StatusContext","state":"SUCCESS"}
            ]"#,
        )
        .unwrap();
        let checks = summarize_checks(&rollup).unwrap();
        assert_eq!((checks.passed, checks.failed, checks.pending), (2, 1, 1));
        assert!(summarize_checks(&[]).is_none());
    }

    #[test]
    fn remote_names_reject_leading_dash() {
        assert!(valid_remote_name("origin"));
        assert!(valid_remote_name("my_remote.1"));
        assert!(valid_remote_name("upstream-1"));
        assert!(!valid_remote_name(""));
        assert!(!valid_remote_name("-u"));
        assert!(!valid_remote_name("-origin"));
        assert!(!valid_remote_name("origin/main"));
        assert!(!valid_remote_name("foo bar"));
        assert_eq!(pick_remote("-u\n").as_deref(), None);
        assert_eq!(pick_remote("-u\norigin\n").as_deref(), Some("origin"));
        assert_eq!(pick_remote("upstream\n").as_deref(), Some("upstream"));
        assert_eq!(pick_remote("").as_deref(), None);
    }

    struct Scratch(std::path::PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir()
                .join(format!("keel-git-{label}-{}-{nanos}", std::process::id()));
            std::fs::create_dir_all(&dir).expect("temp project");
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn untracked_diff_caps_huge_files() {
        let scratch = Scratch::new("diff-size");
        crate::roots::register(&scratch.0).expect("register");
        let path = scratch.0.join("huge.txt");
        std::fs::write(&path, vec![b'a'; (MAX_DIFF_BYTES as usize) + 1]).unwrap();
        let diff = untracked_file_diff("huge.txt".into(), &path);
        assert!(diff.binary);
        assert!(diff.hunks.is_empty());

        git(&scratch.0, &["init", "--quiet"]).expect("git init");
        let via_cmd = git_diff_blocking(
            scratch.0.to_string_lossy().into_owned(),
            "huge.txt".into(),
            false,
            None,
        )
        .expect("diff");
        assert!(via_cmd.binary);
        assert!(via_cmd.hunks.is_empty());
    }

    #[test]
    fn base_is_the_committed_copy() {
        let scratch = Scratch::new("base");
        crate::roots::register(&scratch.0).expect("register");
        let root = scratch.0.to_string_lossy().into_owned();
        git(&scratch.0, &["init", "--quiet"]).expect("git init");
        std::fs::create_dir_all(scratch.0.join("src")).unwrap();
        std::fs::write(scratch.0.join("src/kept.txt"), "one\ntwo\n").unwrap();
        std::fs::write(scratch.0.join(".gitignore"), "ignored.txt\n").unwrap();
        git(&scratch.0, &["add", "."]).expect("git add");
        let committed = git(
            &scratch.0,
            &[
                "-c",
                "user.name=Keel",
                "-c",
                "user.email=keel@example.com",
                "commit",
                "--quiet",
                "-m",
                "init",
            ],
        )
        .expect("git commit");
        assert!(
            committed.status.success(),
            "{}",
            user_err(&committed.stderr)
        );

        std::fs::write(scratch.0.join("src/kept.txt"), "one\nchanged\n").unwrap();
        std::fs::write(scratch.0.join("new.txt"), "fresh\n").unwrap();
        std::fs::write(scratch.0.join("ignored.txt"), "secret\n").unwrap();

        assert_eq!(
            git_base_blocking(root.clone(), "src/kept.txt".into()).unwrap(),
            Some("one\ntwo\n".into())
        );
        assert_eq!(
            git_base_blocking(root.clone(), "new.txt".into()).unwrap(),
            Some(String::new())
        );
        assert_eq!(git_base_blocking(root, "ignored.txt".into()).unwrap(), None);

        // A project opened on a folder inside the repo still finds its files.
        let nested = scratch.0.join("src");
        crate::roots::register(&nested).expect("register nested");
        assert_eq!(
            git_base_blocking(nested.to_string_lossy().into_owned(), "kept.txt".into()).unwrap(),
            Some("one\ntwo\n".into())
        );
    }

    #[test]
    fn a_remembered_head_and_remote_follow_commits_and_config() {
        let scratch = Scratch::new("facts");
        crate::roots::register(&scratch.0).expect("register");
        let root = scratch.0.to_string_lossy().into_owned();
        let run = |args: &[&str]| {
            let out = git(&scratch.0, args).expect("git");
            assert!(out.status.success(), "{}", user_err(&out.stderr));
        };
        let commit = |message: &str| {
            run(&[
                "-c",
                "user.name=Keel",
                "-c",
                "user.email=keel@example.com",
                "commit",
                "--quiet",
                "-m",
                message,
            ])
        };
        let short_head = || {
            git_ok(&scratch.0, &["rev-parse", "--short", "HEAD"])
                .unwrap()
                .trim()
                .to_string()
        };
        run(&["init", "--quiet"]);

        let unborn = git_status_blocking(root.clone()).unwrap();
        assert_eq!(unborn.head, None);
        assert!(!unborn.has_remote);

        std::fs::write(scratch.0.join("a.txt"), "one\n").unwrap();
        run(&["add", "."]);
        commit("first");
        let first = git_status_blocking(root.clone()).unwrap();
        assert_eq!(first.head.as_deref(), Some(short_head().as_str()));
        assert!(first.files.is_empty());

        std::fs::write(scratch.0.join("a.txt"), "one\ntwo\n").unwrap();
        run(&["add", "."]);
        std::fs::write(scratch.0.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        let dirty = git_status_blocking(root.clone()).unwrap();
        let file = &dirty.files[0];
        assert_eq!(file.staged_stat.map(|stat| stat.added), Some(1));
        assert_eq!(file.stat.map(|stat| stat.added), Some(1));

        commit("second");
        let second = git_status_blocking(root.clone()).unwrap();
        assert_ne!(second.head, first.head);
        assert_eq!(second.head.as_deref(), Some(short_head().as_str()));

        run(&["remote", "add", "origin", "https://example.com/keel.git"]);
        assert!(git_status_blocking(root.clone()).unwrap().has_remote);
        run(&["remote", "remove", "origin"]);
        assert!(!git_status_blocking(root).unwrap().has_remote);
    }

    #[test]
    fn untracked_diff_caps_line_count() {
        let scratch = Scratch::new("diff-lines");
        let path = scratch.0.join("many.txt");
        let mut text = String::new();
        for i in 0..(MAX_DIFF_LINES + 80) {
            text.push_str("line ");
            text.push_str(&i.to_string());
            text.push('\n');
        }
        std::fs::write(&path, text).unwrap();
        let diff = untracked_file_diff("many.txt".into(), &path);
        assert!(!diff.binary);
        assert_eq!(diff.hunks.len(), 1);
        let lines = &diff.hunks[0].lines;
        assert_eq!(lines.len(), MAX_DIFF_LINES + 1);
        assert_eq!(lines[MAX_DIFF_LINES].kind, "meta");
        assert_eq!(lines[MAX_DIFF_LINES].text, "diff truncated");
        assert_eq!(
            lines.iter().filter(|line| line.kind == "add").count(),
            MAX_DIFF_LINES
        );
    }

    #[test]
    fn parses_an_untracked_folder() {
        let status = parse_status(b"? node_modules/\0? notes.md\0");
        assert_eq!(status.file_count, 2);
        assert_eq!(status.files[0].path, "node_modules");
        assert!(status.files[0].folder);
        assert!(status.files[0].untracked);
        assert_eq!(status.files[1].path, "notes.md");
        assert!(!status.files[1].folder);
    }

    #[test]
    fn a_long_list_is_cut_short_but_keeps_its_conflicts() {
        let oid = "e08dc408d526231a88734b3b57ee5d017db882b3";
        let mut raw = Vec::new();
        for i in 0..MAX_STATUS_FILES + 10 {
            raw.extend_from_slice(format!("? file{i}.txt\0").as_bytes());
        }
        raw.extend_from_slice(
            format!("u UU N... 100644 100644 100644 100644 {oid} {oid} {oid} zz.txt\0").as_bytes(),
        );
        let mut status = parse_status(&raw);
        cap_files(&mut status);
        assert_eq!(status.files.len(), MAX_STATUS_FILES);
        assert_eq!(status.file_count as usize, MAX_STATUS_FILES + 11);
        assert!(status.files[0].conflict);
    }

    fn commit_all(root: &Path) {
        git(root, &["add", "."]).expect("git add");
        let out = git(
            root,
            &[
                "-c",
                "user.name=Keel",
                "-c",
                "user.email=keel@example.com",
                "commit",
                "--quiet",
                "-m",
                "init",
            ],
        )
        .expect("git commit");
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[test]
    fn a_flood_of_untracked_files_folds_into_folders() {
        let scratch = Scratch::new("flood");
        crate::roots::register(&scratch.0).expect("register");
        git(&scratch.0, &["init", "--quiet"]).expect("git init");
        std::fs::create_dir_all(scratch.0.join("src")).unwrap();
        std::fs::write(scratch.0.join("src/kept.txt"), "kept\n").unwrap();
        commit_all(&scratch.0);

        std::fs::write(scratch.0.join("src/new.txt"), "new\n").unwrap();
        let deps = scratch.0.join("node_modules/pkg");
        std::fs::create_dir_all(&deps).unwrap();
        for i in 0..=MAX_UNTRACKED_FILES {
            std::fs::write(deps.join(format!("{i}.js")), "x\n").unwrap();
        }

        let status = git_status_blocking(scratch.0.to_string_lossy().into_owned()).unwrap();
        let paths: Vec<_> = status
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.folder))
            .collect();
        assert_eq!(paths, vec![("node_modules", true), ("src/new.txt", false)]);
        assert_eq!(status.file_count, 2);
    }

    #[test]
    fn bulk_actions_take_more_paths_than_a_command_line_holds() {
        let scratch = Scratch::new("bulk");
        crate::roots::register(&scratch.0).expect("register");
        let root = scratch.0.to_string_lossy().into_owned();
        git(&scratch.0, &["init", "--quiet"]).expect("git init");
        let dir = scratch
            .0
            .join("a-rather-long-folder-name-to-fill-the-command-line");
        std::fs::create_dir_all(&dir).unwrap();
        // ~1,500 paths of ~80 characters: well past Windows' 32K limit.
        let paths: Vec<String> = (0..1500)
            .map(|i| {
                format!("a-rather-long-folder-name-to-fill-the-command-line/file-number-{i:05}.txt")
            })
            .collect();
        for path in &paths {
            std::fs::write(scratch.0.join(path), "one\n").unwrap();
        }
        commit_all(&scratch.0);
        for path in &paths {
            std::fs::write(scratch.0.join(path), "two\n").unwrap();
        }
        let staged = |root: &str| {
            git_status_blocking(root.to_string())
                .unwrap()
                .files
                .iter()
                .filter(|file| file.staged)
                .count()
        };

        git_stage_blocking(root.clone(), paths.clone(), false).expect("stage");
        assert_eq!(staged(&root), paths.len());
        git_unstage_blocking(root.clone(), paths.clone(), false).expect("unstage");
        assert_eq!(staged(&root), 0);
        git_stage_blocking(root.clone(), Vec::new(), true).expect("stage all");
        assert_eq!(staged(&root), paths.len());
        git_unstage_blocking(root.clone(), Vec::new(), true).expect("unstage all");
        assert_eq!(staged(&root), 0);

        git_discard_blocking(root.clone(), paths.clone(), false).expect("discard");
        assert!(git_status_blocking(root).unwrap().files.is_empty());
        let restored = std::fs::read_to_string(scratch.0.join(&paths[0])).unwrap();
        assert_eq!(restored.trim_end(), "one");
    }

    #[test]
    fn a_conflicted_file_says_so_instead_of_no_changes() {
        let scratch = Scratch::new("conflict-diff");
        crate::roots::register(&scratch.0).expect("register");
        let root = scratch.0.to_string_lossy().into_owned();
        let run = |args: &[&str]| {
            git(&scratch.0, args).expect("git");
        };
        let commit = |message: &str| {
            run(&[
                "-c",
                "user.name=Keel",
                "-c",
                "user.email=keel@example.com",
                "commit",
                "--quiet",
                "-am",
                message,
            ])
        };
        run(&["init", "--quiet", "-b", "main"]);
        std::fs::write(scratch.0.join("a.txt"), "base\n").unwrap();
        commit_all(&scratch.0);
        run(&["checkout", "--quiet", "-b", "other"]);
        std::fs::write(scratch.0.join("a.txt"), "theirs\n").unwrap();
        commit("theirs");
        run(&["checkout", "--quiet", "main"]);
        std::fs::write(scratch.0.join("a.txt"), "ours\n").unwrap();
        commit("ours");
        run(&[
            "-c",
            "user.name=Keel",
            "-c",
            "user.email=keel@example.com",
            "merge",
            "--quiet",
            "other",
        ]);

        let diff = git_diff_blocking(root, "a.txt".into(), false, None).unwrap();
        assert!(diff.conflict, "{diff:?}");
        assert!(diff.hunks.is_empty());
        assert!(!parse_diff("--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+@@@ y\n", "a").conflict);
    }

    #[test]
    fn a_fully_staged_file_has_no_working_changes_and_a_new_one_shows_whole() {
        let scratch = Scratch::new("staged-diff");
        crate::roots::register(&scratch.0).expect("register");
        let root = scratch.0.to_string_lossy().into_owned();
        git(&scratch.0, &["init", "--quiet"]).expect("git init");
        std::fs::write(scratch.0.join("a.txt"), "one\n").unwrap();
        commit_all(&scratch.0);
        std::fs::write(scratch.0.join("a.txt"), "one\ntwo\n").unwrap();
        git(&scratch.0, &["add", "a.txt"]).expect("stage");
        std::fs::write(scratch.0.join("new.txt"), "fresh\n").unwrap();

        let working = git_diff_blocking(root.clone(), "a.txt".into(), false, None).unwrap();
        assert!(working.hunks.is_empty(), "{working:?}");
        assert!(!working.binary);
        let staged = git_diff_blocking(root.clone(), "a.txt".into(), true, None).unwrap();
        assert_eq!(staged.hunks.len(), 1);
        assert!(!staged.hunks[0].fingerprint.is_empty());
        let untracked = git_diff_blocking(root, "new.txt".into(), false, None).unwrap();
        assert_eq!(untracked.hunks.len(), 1);
        assert_eq!(untracked.hunks[0].lines[0].text, "fresh");
    }

    #[test]
    fn discarding_a_file_the_bin_cant_take_leaves_it_and_says_which() {
        let scratch = Scratch::new("discard-no-bin");
        crate::roots::register(&scratch.0).expect("register");
        let root = scratch.0.to_string_lossy().into_owned();
        git(&scratch.0, &["init", "--quiet"]).expect("git init");
        git(&scratch.0, &["config", "core.autocrlf", "false"]).expect("config");
        std::fs::write(scratch.0.join("a.txt"), "one\n").unwrap();
        commit_all(&scratch.0);
        std::fs::write(scratch.0.join("disk.iso"), "too big for the bin\n").unwrap();
        std::fs::write(scratch.0.join("note.txt"), "small\n").unwrap();
        crate::trash::pretend_no_bin("disk.iso");

        let paths = vec!["disk.iso".to_string(), "note.txt".to_string()];
        let left = git_discard_with(root.clone(), paths, false, false).unwrap();
        assert_eq!(left, vec!["disk.iso".to_string()]);
        assert!(
            scratch.0.join("disk.iso").exists(),
            "never destroyed unasked"
        );
        assert!(!scratch.0.join("note.txt").exists());

        // Asked, and agreed to: for good.
        let left = git_discard_with(root, vec!["disk.iso".into()], false, true).unwrap();
        assert!(left.is_empty());
        assert!(!scratch.0.join("disk.iso").exists());
    }

    #[test]
    fn discarding_unstaged_changes_leaves_staged_work_alone() {
        let scratch = Scratch::new("discard-staged");
        crate::roots::register(&scratch.0).expect("register");
        let root = scratch.0.to_string_lossy().into_owned();
        git(&scratch.0, &["init", "--quiet"]).expect("git init");
        git(&scratch.0, &["config", "core.autocrlf", "false"]).expect("config");
        std::fs::write(scratch.0.join("a.txt"), "one\n").unwrap();
        commit_all(&scratch.0);
        let read = |rel: &str| std::fs::read_to_string(scratch.0.join(rel)).unwrap();
        let index = |rel: &str| git_ok(&scratch.0, &["show", &format!(":{rel}")]).unwrap();

        // Staged "two", then an unstaged "three" on top.
        std::fs::write(scratch.0.join("a.txt"), "two\n").unwrap();
        git(&scratch.0, &["add", "a.txt"]).expect("stage");
        std::fs::write(scratch.0.join("a.txt"), "three\n").unwrap();
        // A new file, staged, with an unstaged edit too.
        std::fs::write(scratch.0.join("new.txt"), "new\n").unwrap();
        git(&scratch.0, &["add", "new.txt"]).expect("stage new");
        std::fs::write(scratch.0.join("new.txt"), "new, edited\n").unwrap();

        git_discard_blocking(root.clone(), vec!["a.txt".into(), "new.txt".into()], false)
            .expect("discard unstaged");
        assert_eq!(read("a.txt"), "two\n");
        assert_eq!(index("a.txt"), "two\n");
        assert_eq!(read("new.txt"), "new\n");
        assert_eq!(index("new.txt"), "new\n");

        // Everything: back to the last commit, and a staged new file is
        // taken out of the index and off the disk, never just deleted by git.
        git_discard_blocking(root.clone(), vec!["a.txt".into(), "new.txt".into()], true)
            .expect("discard everything");
        assert_eq!(read("a.txt"), "one\n");
        assert_eq!(index("a.txt"), "one\n");
        assert!(!scratch.0.join("new.txt").exists());
        assert!(git_status_blocking(root).unwrap().files.is_empty());
    }
}
