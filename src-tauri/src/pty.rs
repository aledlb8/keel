//! PTY ownership. Every terminal pane in the UI is one entry in [`PtyManager`].
//!
//! Rust owns the process lifecycle and the terminal's state; a window only
//! draws it. We spawn the user's *shell* — never the agent directly — then type
//! the agent command into it, so the pane outlives the agent exiting.
//!
//! Every byte a shell writes is parsed into the pane's [`Vt`] first, and then
//! goes to whichever window is showing the pane — at most one, possibly none.
//! A window that starts showing a pane attaches to it and is sent a replay of
//! its screen and scrollback before anything new. That is how a terminal moves
//! between windows without its process noticing.
//!
//! Output leaves here as raw bytes on a `Channel`, never as JSON events. That is
//! the difference between a terminal that feels native and one that feels laggy.
//! What the main window needs to *know* about a pane — that it printed, what its
//! screen says, a title or folder it reported, an agent hook — goes to the main
//! window as events, whichever window is drawing it.
//!
//! What the shell *says* on the way up is also this file's problem, because it is
//! the only place that knows how the shell was launched. A pane should open
//! silent: no banner, no update nag, and a prompt that is a folder name and a
//! caret rather than an absolute path.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::procs;
use crate::vt::{AgentScreen, Effect, Vt};

/// The window that holds Keel's state. Pane activity is reported here.
pub const MAIN_WINDOW: &str = "main";

/// Read buffer per pane. A blocking `read` returns whatever is available up to
/// this size — which from ConPTY is usually a few hundred bytes, not this.
const READ_BUFFER: usize = 64 * 1024;
/// How long output waits for more before it is sent. ConPTY hands a repaint
/// over in small pieces, and every send is a script evaluation on the webview's
/// UI thread; a dozen busy agents made thousands of them a second. A few
/// milliseconds turns a repaint into one message, well inside a frame, so
/// typing does not feel it.
const COALESCE_WINDOW: Duration = Duration::from_millis(4);
/// Send at once when this much has gathered, whatever the window says.
const COALESCE_MAX: usize = 256 * 1024;
/// Reads waiting to be forwarded. Past this the reader stops reading, and the
/// process blocks on its own output instead of Keel buffering it all.
const COALESCE_QUEUE: usize = 256;
/// Reject a single `pty_write` larger than this so a stuck paste cannot pin RAM.
const MAX_PTY_WRITE: usize = 1_048_576;
const WRITE_CHUNK: usize = 64 * 1024;
/// ConPTY / xterm still work at this size; anything larger is a hostile resize.
const PTY_MAX_DIM: u16 = 512;
/// How long output must pause before the screen is read for agent status. A
/// screen read mid-repaint mixes two frames.
const SCREEN_QUIET: Duration = Duration::from_millis(50);
/// Least time between two "it printed" notes to the main window. The first
/// output after a screen read is always noted.
const OUTPUT_NOTE: Duration = Duration::from_millis(100);

type PtyWriter = Arc<Mutex<Box<dyn Write + Send>>>;
type PtyWriterGuard<'a> = std::sync::MutexGuard<'a, Box<dyn Write + Send>>;

/// A pane's terminal, and the one view its bytes go to.
struct Output {
    vt: Vt,
    view: Option<Channel<Response>>,
    /// The main window still reads this pane's screen for agent status.
    screen_wanted: bool,
    last_screen: Option<AgentScreen>,
    noted_at: Option<Instant>,
    printed_at: Option<Instant>,
}

type SharedOutput = Arc<Mutex<Output>>;

fn lock_output(output: &SharedOutput) -> std::sync::MutexGuard<'_, Output> {
    output
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

type SharedMaster = Arc<Mutex<Box<dyn MasterPty + Send>>>;

pub struct PtySession {
    /// Shared so a resize can let go of the session map before it waits on
    /// this pane; see `pty_resize`.
    master: SharedMaster,
    writer: PtyWriter,
    child: Box<dyn Child + Send + Sync>,
    alive: Arc<AtomicBool>,
    generation: u64,
    output: SharedOutput,
    /// Dropping the process revokes its hook capability, including delayed calls.
    _hooks: Option<crate::agent_hooks::HookLease>,
    /// Windows job so the shell tree dies with the pane. Held for `Drop`.
    #[allow(dead_code)]
    _job: Option<procs::KillOnCloseJob>,
}

/// Watches a shell for a catalogue CLI among its descendants.
///
/// Every pane is watched, not only ones Keel typed a command into. The user
/// can start Claude, quit back to the prompt, and start Codex in the same
/// shell; each of those is a different child process of this pid.
struct AgentWatch {
    shell_pid: u32,
    generation: u64,
    alive: Arc<AtomicBool>,
    /// Catalogue id currently attributed to this shell. `None` is an idle prompt.
    agent_id: Option<String>,
    process_id: Option<String>,
    /// Agent Keel typed at launch. Used only until the first time that process
    /// is gone, and only when its executable is not one we can name.
    expected: Option<String>,
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Mutex<HashMap<String, PtySession>>,
    watches: Mutex<HashMap<String, AgentWatch>>,
}

impl PtyManager {
    /// The pane's shell process, while it is running.
    pub fn shell_pid(&self, id: &str) -> Option<u32> {
        let sessions = self.sessions.lock().ok()?;
        let session = sessions.get(id)?;
        if !session.alive.load(Ordering::SeqCst) {
            return None;
        }
        session.child.process_id()
    }

    /// Every pane whose shell is running, with the agent CLI the watcher last
    /// saw in it, for work that follows a pane's whole process tree.
    pub fn pane_pids(&self) -> Vec<PanePids> {
        let mut panes: Vec<PanePids> = match self.sessions.lock() {
            Ok(sessions) => sessions
                .iter()
                .filter(|(_, session)| session.alive.load(Ordering::SeqCst))
                .filter_map(|(id, session)| {
                    Some(PanePids {
                        id: id.clone(),
                        shell: session.child.process_id()?,
                        agent: None,
                    })
                })
                .collect(),
            Err(_) => return Vec::new(),
        };
        if let Ok(watches) = self.watches.lock() {
            for pane in &mut panes {
                pane.agent = watches
                    .get(&pane.id)
                    .filter(|watch| watch.shell_pid == pane.shell)
                    .and_then(|watch| watch.process_id.as_deref())
                    .and_then(|identity| identity.split(':').next()?.parse().ok());
            }
        }
        panes
    }

    pub fn shutdown_all(&self) {
        let mut sessions = match self.sessions.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        for (_, mut session) in sessions.drain() {
            session.alive.store(false, Ordering::SeqCst);
            let _ = session.child.kill();
        }
        if let Ok(mut watches) = self.watches.lock() {
            watches.clear();
        }
    }
}

/// A running pane's shell, and the agent CLI in it when the watcher has one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PanePids {
    pub id: String,
    pub shell: u32,
    pub agent: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOptions {
    /// Frontend-generated pane id. Stable for the life of the pane.
    pub id: String,
    #[serde(default)]
    pub generation: u64,
    /// Shell to run. `None` means "whatever this machine's default is".
    #[serde(default)]
    pub shell: Option<String>,
    /// Working directory the shell starts in.
    #[serde(default)]
    pub cwd: Option<String>,
    /// Typed into the shell once it is up — this is how agents get launched.
    #[serde(default)]
    pub command: Option<String>,
    /// Catalogue id of `command`, when Keel typed it. A shell the user opened
    /// leaves this empty; a CLI they start later is recognised by process name.
    #[serde(default)]
    pub agent_id: Option<String>,
    /// CLI-specific variable that relocates user/auth storage for a named account.
    #[serde(default)]
    pub account_env: Option<String>,
    /// Keel-generated account id. Its directory is resolved server-side.
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyExit {
    pub id: String,
    pub generation: u64,
    pub process_id: Option<String>,
}

/// Output arrived, or the screen settled after it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyActivity {
    pub id: String,
    pub generation: u64,
    /// `output` or `screen`.
    pub kind: &'static str,
    /// For `screen`: what it shows, or `None` when that is what it showed last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen: Option<AgentScreen>,
}

/// OSC 0 / OSC 2 from a pane.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyTitle {
    pub id: String,
    pub generation: u64,
    pub title: String,
}

/// OSC 7 / OSC 9 from a pane: the shell reporting its folder.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyOsc {
    pub id: String,
    pub generation: u64,
    pub ident: u8,
    pub data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyAgentEvent {
    pub id: String,
    pub generation: u64,
    pub event: crate::agent_hooks::AgentEvent,
}

/// What a window that attached is drawing: the grid size the replay is for.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    pub cols: u16,
    pub rows: u16,
    /// False once the shell has exited. The replay is all there will be.
    pub alive: bool,
}

/// A catalogue CLI appeared in a shell that was idle, or replaced another one.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyAgent {
    pub id: String,
    pub generation: u64,
    pub agent_id: String,
    pub process_id: Option<String>,
}

/// The default contents of `shell-init.ps1`.
///
/// Written once and then owned by the user — Keel never rewrites a file that is
/// already there. Delete it to get this back.
const POWERSHELL_INIT: &str = r####"# Keel — how a shell looks inside a Keel pane.
#
# Keel writes this file the first time it opens a PowerShell pane and never
# touches it again. Edit it and every new terminal picks up your version; delete
# it and the next launch writes a fresh copy of this default.
#
# It runs *after* your own PowerShell profile, so anything set here wins.

function global:prompt {
    # $? has to be read before anything else in here runs, or we would be
    # reporting on our own assignments instead of on the command you just ran.
    $ok = $?

    $e = [char]27
    $dim = "$e[38;2;161;161;161m"
    $off = "$e[0m"
    $caret = if ($ok) { "$e[38;2;237;237;237m" } else { "$e[38;2;236;93;94m" }

    # The folder, not the full path: the pane already knows where it is, and the
    # status bar along the bottom of the window is showing it.
    $here = $PWD.Path
    $leaf = Split-Path -Leaf $here
    if ([string]::IsNullOrWhiteSpace($leaf)) { $leaf = $here }

    "$dim$leaf$off $caret$([char]0x276F)$off "
}

# Match PSReadLine's syntax colours to the pane around them. Guarded, because
# PSReadLine is not guaranteed to be loaded and a shell that fails to open is a
# lot worse than one that is the wrong colour.
try {
    Set-PSReadLineOption -ErrorAction Stop -Colors @{
        Command          = '#ededed'
        Parameter        = '#a1a1a1'
        Operator         = '#a1a1a1'
        String           = '#4cc38a'
        Number           = '#e9a23b'
        Comment          = '#6e6e6e'
        Member           = '#c7c7c7'
        Type             = '#3fc1b0'
        Variable         = '#e07fb7'
        InlinePrediction = '#4a4a4a'
    }
} catch {
    # No PSReadLine here. The defaults will do.
}
"####;

/// The contents of `keel-term.ps1`, Keel's terminal integration.
///
/// This file is Keel's, not the user's: it carries no choices of its own — the
/// prompt they stare at lives in `shell-init.ps1` — so Keel keeps it in step
/// with the binary on every launch, and a fix here reaches every machine the
/// moment it ships.
const POWERSHELL_INTEGRATION: &str = r####"# Keel — terminal integration. Keel writes and updates this file; what you
# personalise lives in shell-init.ps1 beside it.
#
# The job: say where the shell is, every time a prompt comes up. Keel then
# reopens a restarted pane in the folder you actually reached, not the one it
# launched in. `9;9` is the ConEmu spelling Windows Terminal reads and takes
# the raw path; `7` is the POSIX one and takes a file URL. Both are escape
# codes the terminal eats — you never see them.
#
# This runs last, so it wraps whichever prompt exists: the one you wrote in
# your profile, or Keel's default. Your prompt stays yours.

if (Get-Command keel-report-cwd -ErrorAction SilentlyContinue) { return }

function global:keel-report-cwd {
    $e = [char]27
    $bell = [char]7
    $here = $PWD.Path
    $where = "$e]9;9;$here$bell"
    try {
        # The property access has to happen inside $() — an interpolation
        # reads `$here` and then stops, leaving `.AbsoluteUri` as words.
        $where += "$e]7;$( ([System.Uri]$here).AbsoluteUri )$bell"
    } catch {
        # Not a filesystem location — a registry drive, say. The raw form
        # above already said where we are; a prompt that fails to print is a
        # lot worse than a missing second spelling.
    }
    # One string. Two returns in an interpolation join with a space, and the
    # space would land inside the terminal's escape soup for no reason.
    $where
}

# Keep the prompt you have and run it after the report. A prompt defined
# later — a `Set-PSReadLineOption`-style module, say — wins over the wrap;
# Keel says where it is, not how your prompt looks.
$global:keelPrompt = if ($function:prompt) { $function:prompt } else { { "PS> " } }
function global:prompt {
    "$(& keel-report-cwd)$(& $global:keelPrompt)"
}
"####;

/// What `keel-term.ps1` should say, given what is already on disk.
///
/// The file is refreshed whenever its contents drift from the binary — a copy
/// from an older build is exactly the case that must catch up. If the write
/// fails the caller simply launches without it: a shell that opens beats an
/// integration that does not.
fn next_terminal_integration(existing: Option<&str>) -> Option<&'static str> {
    match existing {
        Some(content) if content == POWERSHELL_INTEGRATION => None,
        _ => Some(POWERSHELL_INTEGRATION),
    }
}

/// A dot-source line for `path`, with the path quoted the way PowerShell
/// quotes: single quotes, and an embedded one doubled.
fn dot_source(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\'', "''");
    format!(". '{}'; ", text)
}

/// Where the per-user shell setup lives, written on first use.
///
/// A pane is chrome the user stares at all day, and stock PowerShell opens it
/// with a copyright banner and then prints an absolute path on every single
/// line. Both go. It is done through a file in the config folder rather than a
/// string baked into the binary so that the prompt stays the user's to change —
/// the same way the agent catalogue is.
///
/// Returns `None` if the file cannot be written, and the caller just launches a
/// plain shell: a stock prompt beats no terminal.
fn powershell_init(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    let file = dir.join("shell-init.ps1");
    if !file.is_file() {
        std::fs::write(&file, POWERSHELL_INIT).ok()?;
    }
    Some(file)
}

/// Where Keel's terminal integration lives, kept in step on every launch.
///
/// Returns `None` if it cannot be written; the shell then runs without cwd
/// reporting, which is a missing nicety, not a broken terminal.
fn terminal_integration(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    let file = dir.join("keel-term.ps1");
    let existing = std::fs::read_to_string(&file).ok();
    if let Some(content) = next_terminal_integration(existing.as_deref()) {
        std::fs::write(&file, content).ok()?;
    }
    Some(file)
}

/// The shell we drop the user into when a pane does not name one.
pub fn default_shell() -> String {
    #[cfg(windows)]
    {
        // Prefer PowerShell 7 when it is installed, fall back to the one that
        // ships with Windows. `cmd` is deliberately last-resort only.
        if let Some(pwsh) = which("pwsh.exe") {
            return pwsh;
        }
        if let Some(ps) = which("powershell.exe") {
            return ps;
        }
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
    }
}

/// Minimal PATH lookup — too small a job to take a dependency for.
pub fn which(program: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(program);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

/// Letters, digits and underscores, not starting with a digit.
pub fn is_env_name(key: &str) -> bool {
    !key.is_empty()
        && key.chars().enumerate().all(|(index, ch)| {
            ch == '_' || ch.is_ascii_alphanumeric() && (index > 0 || !ch.is_ascii_digit())
        })
}

/// `CreateProcess` / portable-pty abort on NUL in an environment value.
pub fn is_env_value(value: &str) -> bool {
    !value.as_bytes().contains(&0)
}

fn clamp_pty_dims(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(1, PTY_MAX_DIM), rows.clamp(1, PTY_MAX_DIM))
}

/// Forward PTY output in batches: the first chunk opens a window of
/// [`COALESCE_WINDOW`], and everything that arrives inside it goes in one send.
/// Returns when the reader hangs up (after sending what it left) or a send fails.
/// Gather reads into batches for `send`, and call `quiet` once output has
/// paused for `SCREEN_QUIET` after a batch — or the pane closed straight after.
fn forward_output(
    chunks: &mpsc::Receiver<Vec<u8>>,
    mut send: impl FnMut(Vec<u8>),
    mut quiet: impl FnMut(),
) {
    let mut unsettled = false;
    loop {
        let mut batch = if unsettled {
            match chunks.recv_timeout(SCREEN_QUIET) {
                Ok(chunk) => chunk,
                Err(RecvTimeoutError::Timeout) => {
                    unsettled = false;
                    quiet();
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => {
                    quiet();
                    return;
                }
            }
        } else {
            match chunks.recv() {
                Ok(chunk) => chunk,
                Err(_) => return,
            }
        };
        let deadline = Instant::now() + COALESCE_WINDOW;
        let mut hung_up = false;
        while batch.len() < COALESCE_MAX {
            match chunks.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(more) => batch.extend_from_slice(&more),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    hung_up = true;
                    break;
                }
            }
        }
        send(batch);
        unsettled = true;
        if hung_up {
            quiet();
            return;
        }
    }
}

/// Feed one batch to the pane's terminal and on to its view. With no view the
/// terminal's own replies go back to the shell, so a program asking where its
/// cursor is does not hang because no window is drawing it.
fn take_batch(
    app: &AppHandle,
    id: &str,
    generation: u64,
    output: &SharedOutput,
    writer: &PtyWriter,
    bytes: Vec<u8>,
) {
    let mut out = lock_output(output);
    let effects = out.vt.feed(&bytes);
    let now = Instant::now();
    out.printed_at = Some(now);
    let note = out
        .noted_at
        .is_none_or(|at| now.duration_since(at) >= OUTPUT_NOTE);
    if note {
        out.noted_at = Some(now);
    }
    if let Some(view) = &out.view {
        if view.send(Response::new(bytes)).is_err() {
            out.view = None;
        }
    }
    let answer = out.view.is_none();
    drop(out);

    let mut replies = String::new();
    for effect in effects {
        match effect {
            Effect::Reply(reply) => {
                if answer {
                    replies.push_str(&reply);
                }
            }
            Effect::Title(title) => {
                let _ = app.emit_to(
                    MAIN_WINDOW,
                    "pty:title",
                    PtyTitle {
                        id: id.to_string(),
                        generation,
                        title,
                    },
                );
            }
            Effect::Osc { ident, data } => {
                let _ = app.emit_to(
                    MAIN_WINDOW,
                    "pty:osc",
                    PtyOsc {
                        id: id.to_string(),
                        generation,
                        ident,
                        data,
                    },
                );
            }
        }
    }
    if !replies.is_empty() {
        // Off this thread: a shell that is not reading its input must not stop
        // us reading its output.
        let writer = Arc::clone(writer);
        let _ = std::thread::Builder::new()
            .name("keel-pty-reply".into())
            .spawn(move || {
                if let Ok(mut guard) = lock_writer(&writer) {
                    let _ = write_pty_bytes(&mut **guard, replies.as_bytes());
                }
            });
    }
    if note {
        let _ = app.emit_to(
            MAIN_WINDOW,
            "pty:activity",
            PtyActivity {
                id: id.to_string(),
                generation,
                kind: "output",
                screen: None,
            },
        );
    }
}

/// Output has paused: read the screen for agent status, if it is still wanted.
/// An unchanged screen is reported as unchanged — the main window still has to
/// hear that the repaint it was told about has finished.
fn settle_screen(app: &AppHandle, id: &str, generation: u64, output: &SharedOutput, force: bool) {
    let mut out = lock_output(output);
    out.noted_at = None;
    if !out.screen_wanted && !force {
        return;
    }
    let screen = out.vt.agent_screen();
    let unchanged = !force && out.last_screen.as_ref() == Some(&screen);
    if !unchanged {
        out.last_screen = Some(screen.clone());
    }
    drop(out);
    let _ = app.emit_to(
        MAIN_WINDOW,
        "pty:activity",
        PtyActivity {
            id: id.to_string(),
            generation,
            kind: "screen",
            screen: (!unchanged).then_some(screen),
        },
    );
}

fn write_pty_bytes(writer: &mut dyn Write, data: &[u8]) -> Result<(), String> {
    for chunk in data.chunks(WRITE_CHUNK) {
        writer.write_all(chunk).map_err(|err| err.to_string())?;
    }
    writer.flush().map_err(|err| err.to_string())
}

fn pty_write_too_large(len: usize) -> bool {
    len > MAX_PTY_WRITE
}

fn lock_writer(writer: &PtyWriter) -> Result<PtyWriterGuard<'_>, String> {
    writer
        .lock()
        .map_err(|_| "pty writer is poisoned".to_string())
}

pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// A pane's process started; windows waiting to draw it can attach now.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawned {
    pub id: String,
    pub generation: u64,
}

/// Start a pane's shell. No window draws it yet; one attaches when it wants to.
///
/// A pane that is restarted keeps its terminal: the new process writes below
/// what the old one left, the way it does in a terminal you rerun something in.
///
/// Deliberately a synchronous command, which Tauri runs on the main thread,
/// so it is ordered against every other call the webview makes. That is what
/// keeps a `pty_kill` sent after it (a pane closed while it is still starting)
/// from running first and leaving the new shell orphaned, and two generations
/// of a pane restarted in quick succession from landing in the wrong order.
/// Moving it off the main thread needs a per-pane gate that spawn and kill
/// both take, and a kill that arrives first has to be remembered.
#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    manager: State<'_, PtyManager>,
    options: SpawnOptions,
) -> Result<(), String> {
    // Asking twice for the same generation must not kill the running process.
    if let Some((_, generation, true)) = session_output(&app, &options.id)? {
        if generation == options.generation {
            return Ok(());
        }
    }
    let pty_system = portable_pty::native_pty_system();
    let (cols, rows) = clamp_pty_dims(options.cols, options.rows);
    let size = PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    };

    let pair = pty_system
        .openpty(size)
        .map_err(|err| format!("could not open a pty: {err}"))?;

    let shell = options.shell.clone().unwrap_or_else(default_shell);
    let mut cmd = CommandBuilder::new(&shell);

    // A login shell on unix so the PATH matches the user's own terminal — agent
    // CLIs live in places only the shell profile knows about.
    let shell_base = std::path::Path::new(&shell)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(shell.as_str());
    let shell_base_lower = shell_base.to_ascii_lowercase();
    let shell_stem = shell_base_lower
        .strip_suffix(".exe")
        .unwrap_or(shell_base_lower.as_str());

    #[cfg(not(windows))]
    if shell_stem == "bash" || shell_stem == "zsh" || shell_stem == "fish" {
        cmd.arg("-l");
    }

    // Everything PowerShell says before you have typed anything, silenced. Same
    // idea as the unix `-l` above, and decided server-side so the webview never
    // gets to pass freeform shell arguments.
    if shell_stem == "pwsh" || shell_stem == "powershell" {
        // The version banner and copyright line.
        cmd.arg("-NoLogo");
        // "A new PowerShell stable release is available" — a nag in a pane that
        // is about to have an agent typed into it.
        cmd.env("POWERSHELL_UPDATECHECK", "Off");
        // Dot-sourced in order — profile, the user's prompt setup, then Keel's
        // integration — and then an ordinary interactive session. The
        // integration loads last so it wraps whichever prompt exists.
        let user_init = powershell_init(&app);
        let integration = terminal_integration(&app);
        if user_init.is_some() || integration.is_some() {
            let mut script = String::new();
            for path in [user_init, integration].into_iter().flatten() {
                script.push_str(&dot_source(&path));
            }
            cmd.arg("-NoExit");
            cmd.arg("-Command");
            cmd.arg(script.trim_end());
        }
    }

    let cwd = options
        .cwd
        .as_deref()
        .filter(|cwd| crate::roots::is_under_registered(Path::new(cwd)))
        .map(PathBuf::from)
        .or_else(home_dir);
    if let Some(cwd) = cwd {
        cmd.cwd(cwd);
    }

    // Grok also runs the hooks in ~/.claude/settings.json, where Keel's Claude
    // observer lives. On Windows Grok starts each one through a console shell,
    // which flashes a window per event, and Keel ignores what they report from
    // Grok anyway. Set for the whole shell so a Grok typed by hand is covered.
    #[cfg(windows)]
    cmd.env("GROK_CLAUDE_HOOKS_ENABLED", "0");
    for (key, value) in &options.env {
        if is_env_name(key) && is_env_value(value) {
            cmd.env(key, value);
        }
    }
    let mut account_home = None;
    if let (Some(key), Some(account_id)) = (&options.account_env, &options.account_id) {
        let valid_key = is_env_name(key);
        let valid_id = account_id
            .chars()
            .all(|ch| ch == '_' || ch == '-' || ch.is_ascii_alphanumeric());
        if !valid_key || !valid_id {
            return Err("invalid account profile metadata".to_string());
        }
        let account_dir = app
            .path()
            .app_config_dir()
            .map_err(|err| format!("no config directory: {err}"))?
            .join("accounts")
            .join(account_id);
        std::fs::create_dir_all(&account_dir).map_err(|err| err.to_string())?;
        cmd.env(key, &account_dir);
        account_home = Some(account_dir);
    }
    let on_agent_event: crate::agent_hooks::EventSink = {
        let app = app.clone();
        let id = options.id.clone();
        let generation = options.generation;
        Arc::new(move |event| {
            app.emit_to(
                MAIN_WINDOW,
                "pty:agent-event",
                PtyAgentEvent {
                    id: id.clone(),
                    generation,
                    event,
                },
            )
            .is_ok()
        })
    };
    let hooks = crate::agent_hooks::register(Arc::clone(&on_agent_event))?;
    cmd.env("KEEL_HOOK_PORT", hooks.port.to_string());
    cmd.env("KEEL_HOOK_TOKEN", hooks.token());
    if let Some(agent) = options
        .agent_id
        .as_deref()
        .filter(|id| crate::hook_config::supported(id))
    {
        let installed = crate::hook_config::install(agent, account_home.as_deref(), &options.env);
        if let Err(error) = &installed {
            eprintln!("Keel {agent} activity integration: {error}");
        }
        on_agent_event(crate::agent_hooks::AgentEvent {
            agent_id: agent.into(),
            session_id: String::new(),
            kind: if installed.is_ok() {
                "connected"
            } else {
                "unavailable"
            }
            .into(),
            sequence: 0,
            process_id: None,
            turn_id: None,
            transport: None,
        });
    }
    // Agents read these to decide how much colour they are allowed to use.
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    // Private OpenVPN tunnel: only this pane's processes should use it.
    if let Some(vpn) = app.try_state::<crate::vpn::VpnManager>() {
        for (key, value) in vpn.proxy_env() {
            cmd.env(key, value);
        }
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|err| format!("could not start `{shell}`: {err}"))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|err| format!("could not read from the pty: {err}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|err| format!("could not write to the pty: {err}"))?;
    let writer: PtyWriter = Arc::new(Mutex::new(writer));

    let alive = hooks.alive.clone();
    // The previous process's terminal, if this pane had one, carries on.
    let vt = session_output(&app, &options.id)?
        .map(|(previous, _, _)| {
            let mut previous = lock_output(&previous);
            previous.view = None;
            std::mem::replace(&mut previous.vt, Vt::new(2, 1))
        })
        .map(|mut vt| {
            vt.resize(cols, rows);
            vt
        })
        .unwrap_or_else(|| Vt::new(cols, rows));
    let output: SharedOutput = Arc::new(Mutex::new(Output {
        vt,
        view: None,
        screen_wanted: true,
        last_screen: None,
        noted_at: None,
        printed_at: None,
    }));
    if let Some(shell_pid) = child.process_id() {
        // Bind before typing the launch command; hooks can beat the watcher.
        hooks.bind_process(shell_pid, crate::agents::agent_needles(&app));
    }
    let job = child.process_id().and_then(procs::adopt_kill_on_close);
    // Before the agent is typed in, so it and everything it runs inherit it.
    crate::priority::class_new_shell(&app, &options.id, &*child);

    {
        let id = options.id.clone();
        let generation = options.generation;
        let alive = Arc::clone(&alive);
        let app = app.clone();
        let (chunks, batches) = mpsc::sync_channel::<Vec<u8>>(COALESCE_QUEUE);
        let forwarder = {
            let app = app.clone();
            let id = id.clone();
            let output = Arc::clone(&output);
            let writer = Arc::clone(&writer);
            std::thread::Builder::new()
                .name(format!("keel-pty-out-{id}"))
                .spawn(move || {
                    forward_output(
                        &batches,
                        |bytes| take_batch(&app, &id, generation, &output, &writer, bytes),
                        || settle_screen(&app, &id, generation, &output, false),
                    );
                })
                .map_err(|err| format!("could not start the output thread: {err}"))?
        };
        std::thread::Builder::new()
            .name(format!("keel-pty-{id}"))
            .spawn(move || {
                let mut buffer = vec![0u8; READ_BUFFER];
                loop {
                    match reader.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => {
                            if !alive.load(Ordering::SeqCst) {
                                break;
                            }
                            if chunks.send(buffer[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                // The last bytes reach the terminal before it hears the exit.
                drop(chunks);
                let _ = forwarder.join();
                alive.store(false, Ordering::SeqCst);
                // A pane that is relaunched or switches profile gets a fresh
                // session under the same id before this old reader winds down.
                // Only report an exit if this reader's session is still the one
                // on record; otherwise the new, live shell gets marked as dead.
                let still_current = app
                    .state::<PtyManager>()
                    .sessions
                    .lock()
                    .map(|sessions| {
                        sessions
                            .get(&id)
                            .is_some_and(|session| Arc::ptr_eq(&session.alive, &alive))
                    })
                    .unwrap_or(false);
                if still_current {
                    let _ = app.emit_to(
                        MAIN_WINDOW,
                        "pty:exit",
                        PtyExit {
                            id,
                            generation,
                            process_id: None,
                        },
                    );
                }
            })
            .map_err(|err| format!("could not start the reader thread: {err}"))?;
    }

    let session = PtySession {
        master: Arc::new(Mutex::new(pair.master)),
        writer: Arc::clone(&writer),
        child,
        alive: Arc::clone(&alive),
        generation: options.generation,
        output,
        _hooks: Some(hooks),
        _job: job,
    };
    let shell_pid = session.child.process_id();

    let mut sessions = manager
        .sessions
        .lock()
        .map_err(|_| "pty state is poisoned".to_string())?;
    if let Some(mut previous) = sessions.insert(options.id.clone(), session) {
        previous.alive.store(false, Ordering::SeqCst);
        let _ = previous.child.kill();
    }
    drop(sessions);
    let _ = app.emit(
        "pty:spawned",
        PtySpawned {
            id: options.id.clone(),
            generation: options.generation,
        },
    );

    // Typed in, not exec'd, so the shell is still there when the agent quits.
    // Writer lock only — never the session map — so a blocked stdin cannot
    // freeze resize/kill of other panes.
    let typed_command = options
        .command
        .as_ref()
        .filter(|command| !command.trim().is_empty())
        .cloned();
    if let Some(command) = typed_command.as_deref() {
        #[cfg(windows)]
        let command = if options.agent_id.as_deref() == Some("codex") {
            codex_in_pane_console(command)
        } else {
            command.to_string()
        };
        let line = format!("{command}\r");
        let mut guard = lock_writer(&writer)?;
        write_pty_bytes(&mut **guard, line.as_bytes())
            .map_err(|err| format!("could not send the startup command: {err}"))?;
    }
    // Every shell is watched. A command Keel typed is remembered so an unnamed
    // wrapper still counts as that agent until it exits; after that, only a
    // recognised executable promotes the pane.
    if let Some(pid) = shell_pid {
        let expected = options
            .agent_id
            .as_deref()
            .filter(|id| typed_command.is_some() && is_agent_id(id))
            .map(str::to_string);
        watch_agent(
            &manager,
            &app,
            options.id.clone(),
            options.generation,
            pid,
            alive,
            expected,
        );
    }

    Ok(())
}

/// Codex hands the session to a shared background daemon that has no console.
/// On Windows every console program it starts (pwsh per tool call, git, the
/// `notify` program) is given a new console, and Windows Terminal shows each
/// one as a window that flashes over the desktop. `--no-daemon` keeps the
/// server inside the pane's console, so those children inherit it instead.
/// `--remote` already names a server and Codex rejects the two together.
#[cfg_attr(not(windows), allow(dead_code))]
fn codex_in_pane_console(command: &str) -> String {
    let opted_out = command
        .split_whitespace()
        .any(|word| word == "--no-daemon" || word == "--remote" || word.starts_with("--remote="));
    if opted_out {
        command.to_string()
    } else {
        format!("{command} --no-daemon")
    }
}

/// How often we look at the process tree for typed-in agents that have exited.
const AGENT_WATCH_MS: u64 = 400;

fn is_agent_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

fn watch_agent(
    manager: &PtyManager,
    app: &AppHandle,
    id: String,
    generation: u64,
    shell_pid: u32,
    alive: Arc<AtomicBool>,
    expected: Option<String>,
) {
    if let Ok(mut watches) = manager.watches.lock() {
        watches.insert(
            id,
            AgentWatch {
                shell_pid,
                generation,
                alive,
                agent_id: None,
                process_id: None,
                expected,
            },
        );
    }
    start_agent_watcher(app.clone());
}

enum AgentChange {
    Started(PtyAgent),
    Stopped(PtyExit),
}

fn start_agent_watcher(app: AppHandle) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ =
        std::thread::Builder::new()
            .name("keel-pty-watch".into())
            .spawn(move || {
                let mut needles = Vec::new();
                let mut fetched: Option<std::time::Instant> = None;
                loop {
                    std::thread::sleep(Duration::from_millis(AGENT_WATCH_MS));
                    let refresh = match fetched {
                        Some(at) => at.elapsed() >= Duration::from_secs(2),
                        None => true,
                    };
                    if refresh {
                        needles = crate::agents::agent_needles(&app);
                        fetched = Some(std::time::Instant::now());
                    }
                    for event in collect_agent_events(&app, &needles) {
                        match event {
                            AgentChange::Started(start) => {
                                let _ = app.emit_to(MAIN_WINDOW, "pty:agent-start", start);
                            }
                            AgentChange::Stopped(exit) => {
                                // A restart under the same pane id replaces the watch
                                // before we emit. That generation is a new shell and
                                // must not be told the previous CLI exited.
                                let current =
                                    app.state::<PtyManager>().watches.lock().ok().and_then(
                                        |watches| {
                                            watches.get(&exit.id).map(|watch| watch.generation)
                                        },
                                    );
                                if current.is_some_and(|generation| generation != exit.generation) {
                                    continue;
                                }
                                let _ = app.emit_to(MAIN_WINDOW, "pty:agent-exit", exit);
                            }
                        }
                    }
                }
            });
}

fn collect_agent_events(app: &AppHandle, needles: &[procs::AgentNeedle]) -> Vec<AgentChange> {
    let manager = app.state::<PtyManager>();
    let mut watches = match manager.watches.lock() {
        Ok(guard) => guard,
        Err(_) => return Vec::new(),
    };
    if watches.is_empty() {
        return Vec::new();
    }
    let rows = procs::process_snapshot();
    // A failed snapshot must not look like every CLI just exited.
    if rows.is_empty() {
        return Vec::new();
    }
    let alive: std::collections::HashSet<u32> = rows.iter().map(|row| row.pid).collect();

    let mut events = Vec::new();
    watches.retain(|id, watch| {
        if !watch.alive.load(Ordering::SeqCst) {
            return false;
        }
        if !alive.contains(&watch.shell_pid) {
            // The shell itself is gone; `pty:exit` is the event that matters.
            return false;
        }
        let found = procs::attribute_agent(
            &rows,
            watch.shell_pid,
            needles,
            watch.agent_id.as_deref(),
            watch.expected.as_deref(),
            procs::command_args,
        );
        let next = found.as_ref().map(|agent| agent.id.clone());
        let process_id = found
            .as_ref()
            .and_then(|agent| agent.pid)
            .map(procs::process_identity);
        if next != watch.agent_id || process_id != watch.process_id {
            // Exit first, then start, so a shell that left Claude and entered
            // Codex is idle for one step and then Codex — not the other way round.
            if watch.agent_id.is_some() {
                events.push(AgentChange::Stopped(PtyExit {
                    id: id.clone(),
                    generation: watch.generation,
                    process_id: watch.process_id.clone(),
                }));
            }
            if let Some(agent) = found {
                events.push(AgentChange::Started(PtyAgent {
                    id: id.clone(),
                    generation: watch.generation,
                    agent_id: agent.id,
                    process_id: process_id.clone(),
                }));
            } else {
                // The launched CLI has gone. A later `git` must not count as it.
                watch.expected = None;
            }
            watch.agent_id = next;
            watch.process_id = process_id;
        }
        true
    });
    events
}

#[tauri::command(async)]
pub async fn pty_write(app: AppHandle, id: String, data: String) -> Result<(), String> {
    if pty_write_too_large(data.len()) {
        return Err(format!(
            "terminal write is limited to {MAX_PTY_WRITE} bytes"
        ));
    }
    crate::blocking::run(move || {
        let writer = {
            let manager = app.state::<PtyManager>();
            let sessions = manager
                .sessions
                .lock()
                .map_err(|_| "pty state is poisoned".to_string())?;
            let session = sessions
                .get(&id)
                .ok_or_else(|| format!("no terminal named {id}"))?;
            Arc::clone(&session.writer)
        };
        let mut guard = lock_writer(&writer)?;
        write_pty_bytes(&mut **guard, data.as_bytes())
    })
    .await
}

#[tauri::command(async)]
pub async fn pty_resize(app: AppHandle, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let (cols, rows) = clamp_pty_dims(cols, rows);
    crate::blocking::run(move || {
        // Out of the map first, and the map let go, before waiting on the
        // pane: its terminal can be busy for a while (a big burst of output, a
        // replay), and holding the map meanwhile stalled typing in every pane.
        let (master, output) = {
            let manager = app.state::<PtyManager>();
            let sessions = manager
                .sessions
                .lock()
                .map_err(|_| "pty state is poisoned".to_string())?;
            let Some(session) = sessions.get(&id) else {
                // Resizes race with closing panes; a missing pane is not an error.
                return Ok(());
            };
            (Arc::clone(&session.master), Arc::clone(&session.output))
        };
        // Held across both, so two resizes of one pane cannot interleave and
        // leave its terminal and its PTY different sizes.
        let master = master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        lock_output(&output).vt.resize(cols, rows);
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| err.to_string())
    })
    .await
}

/// A pane's terminal, its generation, and whether its shell is still running.
fn session_output(app: &AppHandle, id: &str) -> Result<Option<(SharedOutput, u64, bool)>, String> {
    let manager = app.state::<PtyManager>();
    let sessions = manager
        .sessions
        .lock()
        .map_err(|_| "pty state is poisoned".to_string())?;
    Ok(sessions.get(id).map(|session| {
        (
            Arc::clone(&session.output),
            session.generation,
            session.alive.load(Ordering::SeqCst),
        )
    }))
}

/// Start drawing a pane in the window that owns `on_data`. A replay of its
/// screen and scrollback is the first message on that channel, ahead of any new
/// output, and whichever window was drawing it before is sent nothing more.
/// `None` when this generation of the pane has no terminal: start one instead.
#[tauri::command(async)]
pub async fn pty_attach(
    app: AppHandle,
    id: String,
    generation: u64,
    on_data: Channel<Response>,
) -> Result<Option<Attached>, String> {
    crate::blocking::run(move || {
        let Some((output, current, alive)) = session_output(&app, &id)? else {
            return Ok(None);
        };
        if current != generation {
            return Ok(None);
        }
        let mut out = lock_output(&output);
        let (cols, rows) = out.vt.size();
        on_data
            .send(Response::new(out.vt.replay()))
            .map_err(|err| format!("could not replay the terminal: {err}"))?;
        out.view = Some(on_data);
        Ok(Some(Attached { cols, rows, alive }))
    })
    .await
}

/// Stop sending a pane's output to `channel`. A window that has attached since
/// is left alone.
#[tauri::command(async)]
pub async fn pty_detach(app: AppHandle, id: String, channel: u32) -> Result<(), String> {
    crate::blocking::run(move || {
        if let Some((output, _, _)) = session_output(&app, &id)? {
            let mut out = lock_output(&output);
            if out.view.as_ref().is_some_and(|view| view.id() == channel) {
                out.view = None;
            }
        }
        Ok(())
    })
    .await
}

/// The bottom `lines` rows of a pane as plain text, whichever window has it.
#[tauri::command(async)]
pub async fn pty_text(app: AppHandle, id: String, lines: usize) -> Result<Option<String>, String> {
    crate::blocking::run(move || {
        Ok(session_output(&app, &id)?.map(|(output, _, _)| {
            lock_output(&output)
                .vt
                .text(lines.min(crate::vt::SCROLLBACK))
        }))
    })
    .await
}

/// Paste into a pane the way xterm would — bracketed if the program asked — for
/// a pane this window is not drawing. Returns exactly what was sent.
#[tauri::command(async)]
pub async fn pty_paste(app: AppHandle, id: String, text: String) -> Result<Option<String>, String> {
    if pty_write_too_large(text.len()) {
        return Err(format!(
            "terminal write is limited to {MAX_PTY_WRITE} bytes"
        ));
    }
    crate::blocking::run(move || {
        // The map is let go before the pane's terminal is asked anything, for
        // the same reason as in `pty_resize`.
        let (writer, output) = {
            let manager = app.state::<PtyManager>();
            let sessions = manager
                .sessions
                .lock()
                .map_err(|_| "pty state is poisoned".to_string())?;
            let Some(session) = sessions.get(&id) else {
                return Ok(None);
            };
            (Arc::clone(&session.writer), Arc::clone(&session.output))
        };
        let data = lock_output(&output).vt.paste_bytes(&text);
        let mut guard = lock_writer(&writer)?;
        write_pty_bytes(&mut **guard, data.as_bytes())?;
        Ok(Some(data))
    })
    .await
}

/// Read a pane's screen for agent status now, whatever it said last time.
#[tauri::command(async)]
pub async fn pty_sample(app: AppHandle, id: String, generation: u64) -> Result<(), String> {
    crate::blocking::run(move || {
        if let Some((output, current, _)) = session_output(&app, &id)? {
            if current == generation {
                settle_screen(&app, &id, generation, &output, true);
            }
        }
        Ok(())
    })
    .await
}

/// Whether the main window still reads this pane's screen for agent status.
/// Agents that report through hooks stop needing it.
#[tauri::command(async)]
pub async fn pty_screen_wanted(
    app: AppHandle,
    id: String,
    generation: u64,
    wanted: bool,
) -> Result<(), String> {
    crate::blocking::run(move || {
        if let Some((output, current, _)) = session_output(&app, &id)? {
            if current == generation {
                let mut out = lock_output(&output);
                out.screen_wanted = wanted;
                if wanted {
                    out.last_screen = None;
                }
            }
        }
        Ok(())
    })
    .await
}

/// Milliseconds since a pane last printed. `None` with no terminal, `u64::MAX`
/// when it has printed nothing yet.
#[tauri::command(async)]
pub async fn pty_quiet(app: AppHandle, id: String) -> Result<Option<u64>, String> {
    crate::blocking::run(move || {
        Ok(session_output(&app, &id)?.map(|(output, _, _)| {
            lock_output(&output).printed_at.map_or(u64::MAX, |at| {
                u64::try_from(at.elapsed().as_millis()).unwrap_or(u64::MAX - 1)
            })
        }))
    })
    .await
}

/// Clear a pane's history the way its view just cleared its own (xterm's
/// `clear`), so it stays gone the next time the pane is drawn and the main
/// agent no longer reads it.
#[tauri::command(async)]
pub async fn pty_clear(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking::run(move || {
        if let Some((output, _, _)) = session_output(&app, &id)? {
            lock_output(&output).vt.clear();
        }
        Ok(())
    })
    .await
}

/// Whether a pane's shell is running something: any process under it that is
/// not just a console host. Closing such a shell asks first.
#[tauri::command(async)]
pub async fn pty_busy(app: AppHandle, id: String) -> Result<bool, String> {
    crate::blocking::run(move || {
        let Some(shell) = app.state::<PtyManager>().shell_pid(&id) else {
            return Ok(false);
        };
        let rows = procs::process_snapshot();
        Ok(procs::has_substantive_descendant(&rows, shell))
    })
    .await
}

#[tauri::command(async)]
pub async fn pty_kill(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking::run(move || {
        let session = {
            let manager = app.state::<PtyManager>();
            let mut sessions = manager
                .sessions
                .lock()
                .map_err(|_| "pty state is poisoned".to_string())?;
            sessions.remove(&id)
        };
        let Some(mut session) = session else {
            return Ok(());
        };
        session.alive.store(false, Ordering::SeqCst);
        session.child.kill().map_err(|err| err.to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_queued_together_goes_out_as_one_send() {
        let (chunks, batches) = mpsc::sync_channel(COALESCE_QUEUE);
        for piece in [&b"one "[..], b"two ", b"three"] {
            chunks.send(piece.to_vec()).unwrap();
        }
        drop(chunks);
        let mut sent = Vec::new();
        forward_output(&batches, |bytes| sent.push(bytes), || {});
        assert_eq!(sent, vec![b"one two three".to_vec()]);
    }

    #[test]
    fn output_after_a_pause_goes_out_separately() {
        let (chunks, batches) = mpsc::sync_channel(COALESCE_QUEUE);
        let writer = std::thread::spawn(move || {
            chunks.send(b"first".to_vec()).unwrap();
            std::thread::sleep(COALESCE_WINDOW * 10);
            chunks.send(b"second".to_vec()).unwrap();
        });
        let mut sent = Vec::new();
        forward_output(&batches, |bytes| sent.push(bytes), || {});
        writer.join().unwrap();
        assert_eq!(sent, vec![b"first".to_vec(), b"second".to_vec()]);
    }

    #[test]
    fn a_full_batch_does_not_wait_for_the_window() {
        let (chunks, batches) = mpsc::sync_channel(COALESCE_QUEUE);
        chunks.send(vec![b'a'; COALESCE_MAX]).unwrap();
        chunks.send(b"rest".to_vec()).unwrap();
        drop(chunks);
        let mut sizes = Vec::new();
        forward_output(&batches, |bytes| sizes.push(bytes.len()), || {});
        assert_eq!(sizes, vec![COALESCE_MAX, 4]);
    }

    #[test]
    fn the_screen_is_read_once_output_pauses() {
        let (chunks, batches) = mpsc::sync_channel(COALESCE_QUEUE);
        let writer = std::thread::spawn(move || {
            chunks.send(b"a".to_vec()).unwrap();
            std::thread::sleep(SCREEN_QUIET * 3);
            chunks.send(b"b".to_vec()).unwrap();
            std::thread::sleep(SCREEN_QUIET * 3);
        });
        let events = std::cell::RefCell::new(Vec::<String>::new());
        forward_output(
            &batches,
            |bytes| events.borrow_mut().push(String::from_utf8(bytes).unwrap()),
            || events.borrow_mut().push("quiet".into()),
        );
        writer.join().unwrap();
        assert_eq!(events.into_inner(), ["a", "quiet", "b", "quiet"]);
    }

    #[test]
    fn a_pane_that_never_printed_is_never_read() {
        let (chunks, batches) = mpsc::sync_channel::<Vec<u8>>(COALESCE_QUEUE);
        drop(chunks);
        let mut quiet = 0;
        forward_output(&batches, |_| {}, || quiet += 1);
        assert_eq!(quiet, 0);
    }

    #[test]
    fn env_name_accepts_shell_variables() {
        assert!(is_env_name("PATH"));
        assert!(is_env_name("_"));
        assert!(is_env_name("FOO_BAR"));
        assert!(is_env_name("A1"));
    }

    #[test]
    fn env_name_rejects_empty_digits_and_punctuation() {
        assert!(!is_env_name(""));
        assert!(!is_env_name("1ABC"));
        assert!(!is_env_name("FOO-BAR"));
        assert!(!is_env_name("FOO=BAR"));
        assert!(!is_env_name("FOO\0BAR"));
        assert!(!is_env_name("FOO BAR"));
    }

    #[test]
    fn codex_keeps_its_server_in_the_pane_console() {
        assert_eq!(codex_in_pane_console("codex"), "codex --no-daemon");
        assert_eq!(
            codex_in_pane_console(r#"codex resume "019a-abc""#),
            r#"codex resume "019a-abc" --no-daemon"#
        );
        assert_eq!(
            codex_in_pane_console(r"& 'C:\Program Files\Codex\codex.exe'"),
            r"& 'C:\Program Files\Codex\codex.exe' --no-daemon"
        );
        for kept in [
            "codex --no-daemon",
            "codex --remote ws://h:1",
            "codex --remote=ws://h:1",
        ] {
            assert_eq!(codex_in_pane_console(kept), kept);
        }
    }

    #[test]
    fn env_value_rejects_nul() {
        assert!(is_env_value(""));
        assert!(is_env_value(r"C:\Windows\system32"));
        assert!(is_env_value(".EXE;.BAT"));
        assert!(!is_env_value("a\0b"));
        assert!(!is_env_value("\0"));
    }

    #[test]
    fn clamp_pty_dims_floors_and_caps() {
        assert_eq!(clamp_pty_dims(0, 0), (1, 1));
        assert_eq!(clamp_pty_dims(80, 24), (80, 24));
        assert_eq!(clamp_pty_dims(512, 512), (512, 512));
        assert_eq!(clamp_pty_dims(1000, 2000), (512, 512));
        assert_eq!(clamp_pty_dims(u16::MAX, 1), (512, 1));
    }

    #[test]
    fn write_payload_rejects_over_one_mib() {
        assert!(!pty_write_too_large(0));
        assert!(!pty_write_too_large(MAX_PTY_WRITE));
        assert!(pty_write_too_large(MAX_PTY_WRITE + 1));
    }

    #[test]
    fn a_missing_integration_file_is_written() {
        assert_eq!(
            next_terminal_integration(None),
            Some(POWERSHELL_INTEGRATION)
        );
    }

    #[test]
    fn a_current_integration_file_is_left_alone() {
        assert_eq!(
            next_terminal_integration(Some(POWERSHELL_INTEGRATION)),
            None
        );
    }

    #[test]
    fn an_integration_file_from_an_older_build_is_refreshed() {
        assert_eq!(
            next_terminal_integration(Some("an older build's copy")),
            Some(POWERSHELL_INTEGRATION)
        );
    }

    #[test]
    fn dot_source_quotes_the_powershell_way() {
        assert_eq!(
            dot_source(Path::new(r"C:\O'Brien's App\keel-term.ps1")),
            r". 'C:\O''Brien''s App\keel-term.ps1'; "
        );
        assert_eq!(
            dot_source(Path::new(r"C:\My Code\keel-term.ps1")),
            r". 'C:\My Code\keel-term.ps1'; "
        );
    }
}
