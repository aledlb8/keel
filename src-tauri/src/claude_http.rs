//! Claude Code's `http` hooks, an opt-in alternative to its command hooks.
//!
//! With command hooks, Claude runs `Keel.exe --keel-agent-hook claude` through
//! Git Bash for every event: two process starts per tool call, for every Claude
//! session on the machine, each one scanned by the antivirus. An `http` hook is
//! a POST that Claude makes from inside its own process to Keel's loopback
//! listener (`agent_hooks`), and starts nothing.
//!
//! What Claude Code documents (code.claude.com/docs/en/hooks), and what this
//! module is built on:
//! - `http` hooks exist from Claude Code 2.1.63. Header values may name
//!   environment variables listed in `allowedEnvVars`; the URL may not. So the
//!   URL is fixed in settings.json, and the pane's capability travels in a
//!   header: `X-Keel-Token: $KEEL_HOOK_TOKEN`.
//! - SessionStart takes command hooks only, so that group stays a command
//!   hook. It runs once per session, not once per tool call.
//! - A refused connection, a timeout or a non-2xx status is a non-blocking
//!   error: the action goes ahead, but the transcript shows a hook error. A
//!   2xx with an empty body is "success, no output".
//! - What an older Claude does with a hook type it does not know is not
//!   documented, so nothing here writes an http hook unless every Claude Code
//!   install Keel can find is new enough.
//!
//! The URL needs a port that stays put, so the listener's port is saved in
//! `claude-hooks.json` in Keel's config folder and taken again at the next
//! launch. When it is busy, a second Keel holds it (a development build beside
//! the installed one), and that Keel answers for this one's panes too: the
//! hook's `X-Keel-Port` header names the port of the pane that sent it, and
//! the listener passes an event it has no route for on to that port. When
//! something else holds it, this Keel moves to a new port and rewrites the URL.
//!
//! Keel puts its command hooks back when it quits, so Claude sessions outside
//! Keel do not post to a port nobody answers. Only a crash leaves the http
//! hooks in place, until Keel starts again.
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

/// Where Claude posts. Never a token, so it cannot be taken for a helper's path.
pub const HOOK_PATH: &str = "/claude-hook";
pub const TOKEN_HEADER: &str = "x-keel-token";
pub const PORT_HEADER: &str = "x-keel-port";
/// The first Claude Code release with `type: "http"` hooks.
pub const MIN_VERSION: Version = (2, 1, 63);
const FILE: &str = "claude-hooks.json";

pub type Version = (u32, u32, u32);

/// `claude-hooks.json`. Shared by every Keel that uses this config folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Saved {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(default)]
    http: bool,
}

struct Context {
    file: PathBuf,
    accounts: PathBuf,
}

static CONTEXT: OnceLock<Context> = OnceLock::new();
/// This Keel's listener port, and whether it is the saved one Claude posts to.
static LISTENER: OnceLock<(u16, bool)> = OnceLock::new();
/// Which Claude Code is installed, and whether it can take http hooks.
static SUPPORT: Mutex<Option<Support>> = Mutex::new(None);
/// Settings files this Keel switched to http hooks, to switch back at exit.
static HTTP_FILES: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Support {
    /// The oldest Claude Code found, as `2.1.325`.
    pub version: Option<String>,
    /// Why http hooks cannot be used, in plain words.
    pub problem: Option<String>,
}

pub fn init(app: &AppHandle) {
    let Ok(config) = app.path().app_config_dir() else {
        return;
    };
    let _ = CONTEXT.set(Context {
        file: config.join(FILE),
        accounts: config.join("accounts"),
    });
    // Looking for Claude Code reads a few directories and version resources;
    // keep it off the main thread, which also starts the panes.
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("keel-claude-hooks".into())
        .spawn(move || {
            refresh_support(&app);
            // A pane that started before this finished got command hooks.
            // Without a listener yet, the first pane's install decides.
            if read_saved().http && LISTENER.get().is_some() {
                let _ = apply_everywhere();
            }
        });
}

// ---- Port ------------------------------------------------------------------

/// The port the listener tries first: the one Claude's hooks point at.
pub fn preferred_port() -> Option<u16> {
    CONTEXT.get()?;
    read_saved().port
}

/// The listener is up on `port`. Decide whether it is the one Claude posts to.
pub fn note_listener(port: u16) {
    let owner = CONTEXT.get().is_some_and(|context| {
        let mut saved = read_saved();
        if !adopt_port(saved.port, port, keel_listens_on) {
            return false;
        }
        if saved.port != Some(port) {
            saved.port = Some(port);
            return write_saved(&context.file, &saved).is_ok();
        }
        true
    });
    let _ = LISTENER.set((port, owner));
}

/// Whether a listener that got `bound` becomes the port in `claude-hooks.json`.
/// Another Keel on the saved port keeps it; anything else there loses it.
fn adopt_port(saved: Option<u16>, bound: u16, held_by_keel: impl Fn(u16) -> bool) -> bool {
    match saved {
        None => true,
        Some(port) if port == bound => true,
        Some(port) => !held_by_keel(port),
    }
}

/// A Keel (installed or a development build) listens on `port`.
fn keel_listens_on(port: u16) -> bool {
    let Some(image) = crate::tcp_owner::listener_owner(port).and_then(crate::tcp_owner::image_path)
    else {
        return false;
    };
    let own = std::env::current_exe().ok();
    let stem = |path: &Path| {
        path.file_stem()
            .map(|stem| stem.to_string_lossy().to_ascii_lowercase())
    };
    stem(&image).is_some() && own.as_deref().and_then(stem) == stem(&image)
}

fn url(port: u16) -> String {
    format!("http://127.0.0.1:{port}{HOOK_PATH}")
}

/// The port in one of Keel's hook URLs.
pub fn url_port(url: &str) -> Option<u16> {
    url.strip_prefix("http://127.0.0.1:")?
        .strip_suffix(HOOK_PATH)?
        .parse()
        .ok()
}

// ---- Which hooks a settings file gets --------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    /// The helper, run by Claude through a shell for each event.
    Command,
    /// Claude posts to this URL itself.
    Http(String),
    /// Another running Keel's http hooks are there; it answers for this one.
    Leave,
}

/// What Keel's Claude groups in `config` should be now.
pub fn claude_mode(config: &Value) -> Mode {
    if CONTEXT.get().is_none() {
        return Mode::Command;
    }
    let (port, owner) = LISTENER.get().copied().unwrap_or((0, false));
    let supported = SUPPORT
        .lock()
        .ok()
        .and_then(|support| support.clone())
        .is_some_and(|support| support.problem.is_none());
    decide_mode(
        read_saved().http,
        owner,
        supported,
        port,
        crate::hook_config::keel_http_port(config),
        keel_listens_on,
    )
}

fn decide_mode(
    wanted: bool,
    owner: bool,
    supported: bool,
    port: u16,
    installed: Option<u16>,
    held_by_keel: impl Fn(u16) -> bool,
) -> Mode {
    if cfg!(windows) && wanted && owner && supported && port != 0 {
        return Mode::Http(url(port));
    }
    // Rewriting another live Keel's hooks would make its panes go quiet, and
    // it would only write them back: leave them; it passes events on to us.
    if installed.is_some_and(|other| other != port && held_by_keel(other)) {
        return Mode::Leave;
    }
    Mode::Command
}

/// `path` now holds Keel's http hooks (`http`) or not.
pub fn note_written(path: &Path, http: bool) {
    if let Ok(mut files) = HTTP_FILES.lock() {
        if http {
            files.insert(path.to_path_buf());
        } else {
            files.remove(path);
        }
    }
}

/// Every Claude settings file Keel may have hooks in.
fn known_files() -> Vec<PathBuf> {
    let mut files: BTreeSet<PathBuf> = HTTP_FILES
        .lock()
        .map(|files| files.clone())
        .unwrap_or_default();
    if let Some(home) = default_claude_home() {
        files.insert(home.join("settings.json"));
    }
    if let Some(context) = CONTEXT.get() {
        if let Ok(entries) = std::fs::read_dir(&context.accounts) {
            for entry in entries.flatten() {
                files.insert(entry.path().join("settings.json"));
            }
        }
    }
    files.into_iter().filter(|path| path.is_file()).collect()
}

fn default_claude_home() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::pty::home_dir().map(|home| home.join(".claude")))
}

/// Bring every settings file that has Keel's Claude hooks in line with now.
fn apply_everywhere() -> Result<(), String> {
    let mut first_error = None;
    for path in known_files() {
        if let Err(error) = crate::hook_config::refresh_claude(&path, false) {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}

/// Keel is quitting: give back the command hooks it swapped out, so Claude
/// sessions outside Keel do not post to a port nobody answers.
pub fn shutdown() {
    let files = HTTP_FILES
        .lock()
        .map(|mut files| std::mem::take(&mut *files))
        .unwrap_or_default();
    for path in files {
        let _ = crate::hook_config::refresh_claude(&path, true);
    }
}

/// This Keel's listener port, when it is the one Claude posts to.
pub fn served_port() -> Option<u16> {
    LISTENER
        .get()
        .and_then(|(port, owner)| owner.then_some(*port))
}

// ---- The saved file --------------------------------------------------------

fn read_saved() -> Saved {
    CONTEXT
        .get()
        .map(|context| read_saved_file(&context.file))
        .unwrap_or_default()
}

fn read_saved_file(path: &Path) -> Saved {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_saved(path: &Path, saved: &Saved) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(saved).map_err(|e| e.to_string())?;
    crate::store::write_atomic(path, &text)
}

// ---- Which Claude Code is installed ----------------------------------------

fn refresh_support(app: &AppHandle) -> Support {
    let support = find_support(app);
    if let Ok(mut cached) = SUPPORT.lock() {
        *cached = Some(support.clone());
    }
    support
}

fn find_support(app: &AppHandle) -> Support {
    if !cfg!(windows) {
        return Support {
            version: None,
            problem: Some("Only on Windows for now.".into()),
        };
    }
    let installs: Vec<(PathBuf, Option<Version>)> = claude_installs(app)
        .into_iter()
        .map(|path| {
            let version = install_version(&path);
            (path, version)
        })
        .collect();
    let mut support = judge(&installs);
    if support.problem.is_none() {
        let settings = default_claude_home().map(|home| home.join("settings.json"));
        let config = settings
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        support.problem = config.as_ref().and_then(settings_problem);
    }
    support
}

/// Every Claude Code install must be new enough: settings.json is read by
/// whichever one starts, and an older one's reaction is undocumented.
fn judge(installs: &[(PathBuf, Option<Version>)]) -> Support {
    if installs.is_empty() {
        return Support {
            version: None,
            problem: Some("Keel can't find Claude Code on this computer.".into()),
        };
    }
    if let Some((path, _)) = installs.iter().find(|(_, version)| version.is_none()) {
        return Support {
            version: None,
            problem: Some(format!(
                "Keel can't tell which version of Claude Code {} is.",
                path.display()
            )),
        };
    }
    let (path, oldest) = installs
        .iter()
        .filter_map(|(path, version)| version.map(|version| (path, version)))
        .min_by_key(|(_, version)| *version)
        .expect("every install has a version");
    let version = Some(show(oldest));
    let problem = (oldest < MIN_VERSION).then(|| {
        format!(
            "Needs Claude Code {} or later, and {} is {}.",
            show(MIN_VERSION),
            path.display(),
            show(oldest)
        )
    });
    Support { version, problem }
}

/// Claude Code settings that would stop Keel's http hooks from working.
fn settings_problem(config: &Value) -> Option<String> {
    if config.get("allowedHttpHookUrls").is_some() {
        return Some(
            "Your Claude Code settings limit which addresses hooks may call (allowedHttpHookUrls)."
                .into(),
        );
    }
    let allowed = config.get("httpHookAllowedEnvVars")?;
    let lists = |name: &str| {
        allowed
            .as_array()
            .is_some_and(|names| names.iter().any(|value| value == name))
    };
    (!lists("KEEL_HOOK_TOKEN") || !lists("KEEL_HOOK_PORT")).then(|| {
        "Your Claude Code settings limit which variables hooks may send (httpHookAllowedEnvVars)."
            .into()
    })
}

fn show((major, minor, patch): Version) -> String {
    format!("{major}.{minor}.{patch}")
}

/// One Claude Code per folder on PATH or in the catalogue's search paths.
fn claude_installs(app: &AppHandle) -> Vec<PathBuf> {
    let found = crate::agents::executable(app, "claude");
    let bins: Vec<String> = found
        .as_ref()
        .map(|(spec, _)| spec.bins.clone())
        .filter(|bins| !bins.is_empty())
        .unwrap_or_else(|| vec!["claude".into()]);
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    if let Some((spec, path)) = &found {
        dirs.extend(
            spec.paths
                .iter()
                .filter_map(|pattern| crate::agents::expand(pattern)),
        );
        dirs.extend(path.parent().map(Path::to_path_buf));
    }
    let mut seen = BTreeSet::new();
    let mut installs = Vec::new();
    for dir in dirs {
        let key = dir.to_string_lossy().to_ascii_lowercase();
        if !seen.insert(key.trim_end_matches(['\\', '/']).to_string()) || !dir.is_dir() {
            continue;
        }
        // npm and pnpm leave three shims for one install; one is enough.
        let file = bins.iter().find_map(|bin| {
            ["exe", "cmd", "ps1"]
                .iter()
                .map(|ext| dir.join(format!("{bin}.{ext}")))
                .find(|file| file.is_file())
        });
        installs.extend(file);
    }
    installs
}

/// The version of the Claude Code a launcher starts, read without running it.
fn install_version(path: &Path) -> Option<Version> {
    let is_exe = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
    if is_exe {
        if let Some(version) = file_version(path) {
            return Some(version);
        }
        // npm's package keeps its native binary in bin/.
        let package = path.parent()?.parent()?.join("package.json");
        return package_version(&package);
    }
    let text = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&text[..text.len().min(64 * 1024)]);
    shim_version(&text).or_else(|| {
        package_version(
            &path
                .parent()?
                .join("node_modules")
                .join("@anthropic-ai")
                .join("claude-code")
                .join("package.json"),
        )
    })
}

/// pnpm names the package with its version in every path of its shims.
fn shim_version(text: &str) -> Option<Version> {
    let at = text.find("claude-code@")? + "claude-code@".len();
    let rest = &text[at..];
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(rest.len());
    parse_version(&rest[..end])
}

fn package_version(path: &Path) -> Option<Version> {
    let package: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    if package.get("name").and_then(Value::as_str) != Some("@anthropic-ai/claude-code") {
        return None;
    }
    parse_version(package.get("version")?.as_str()?)
}

fn parse_version(text: &str) -> Option<Version> {
    let mut parts = text.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts
        .next()?
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()?;
    Some((major, minor, patch))
}

/// The file version in an executable's version resource, as 2.1.325.
#[cfg(windows)]
fn file_version(path: &Path) -> Option<Version> {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::winver::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};

    /// The start of VS_FIXEDFILEINFO.
    #[repr(C)]
    struct Fixed {
        signature: u32,
        struct_version: u32,
        file_version_ms: u32,
        file_version_ls: u32,
    }

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let root: Vec<u16> = "\\".encode_utf16().chain(Some(0)).collect();
    unsafe {
        let size = GetFileVersionInfoSizeW(wide.as_ptr(), std::ptr::null_mut());
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        if GetFileVersionInfoW(wide.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 {
            return None;
        }
        let mut info: *mut winapi::ctypes::c_void = std::ptr::null_mut();
        let mut length: u32 = 0;
        if VerQueryValueW(data.as_ptr().cast(), root.as_ptr(), &mut info, &mut length) == 0
            || info.is_null()
            || (length as usize) < std::mem::size_of::<Fixed>()
        {
            return None;
        }
        let fixed = std::ptr::read_unaligned(info.cast::<Fixed>());
        if fixed.signature != 0xFEEF_04BD {
            return None;
        }
        let version = (
            fixed.file_version_ms >> 16,
            fixed.file_version_ms & 0xFFFF,
            fixed.file_version_ls >> 16,
        );
        (version != (0, 0, 0)).then_some(version)
    }
}

#[cfg(not(windows))]
fn file_version(_path: &Path) -> Option<Version> {
    None
}

// ---- What the Preferences row shows ----------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeHooksStatus {
    /// The saved preference.
    pub enabled: bool,
    /// This Keel writes http hooks into Claude's settings now.
    pub active: bool,
    /// Why it cannot be turned on here, in plain words.
    pub problem: Option<String>,
    /// The oldest Claude Code found.
    pub version: Option<String>,
    pub min_version: String,
}

fn status() -> ClaudeHooksStatus {
    let support = SUPPORT.lock().ok().and_then(|support| support.clone());
    let enabled = read_saved().http;
    let problem = match (CONTEXT.get(), LISTENER.get()) {
        (None, _) => Some("Keel has no config folder.".into()),
        (_, None) => Some("Keel's listener for agent events is not running.".into()),
        (_, Some((_, false))) => Some(
            "Another copy of Keel is running and answers for Claude Code. Change this there."
                .into(),
        ),
        _ => support.as_ref().and_then(|support| support.problem.clone()),
    };
    ClaudeHooksStatus {
        enabled,
        active: enabled && problem.is_none(),
        problem,
        version: support.and_then(|support| support.version),
        min_version: show(MIN_VERSION),
    }
}

#[tauri::command]
pub async fn claude_hooks_status(app: AppHandle) -> Result<ClaudeHooksStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_hooks::ensure_listener();
        refresh_support(&app);
        status()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Turn http hooks on or off, and rewrite Claude's settings to match.
#[tauri::command]
pub async fn claude_hooks_set(app: AppHandle, enabled: bool) -> Result<ClaudeHooksStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent_hooks::ensure_listener();
        refresh_support(&app);
        let context = CONTEXT.get().ok_or("Keel has no config folder.")?;
        if enabled {
            if let Some(problem) = status().problem {
                return Err(problem);
            }
        }
        let mut saved = read_saved();
        saved.http = enabled;
        write_saved(&context.file, &saved)?;
        apply_everywhere()?;
        Ok(status())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_saved_port_stays_unless_something_other_than_keel_took_it() {
        // First launch: whatever port the listener got becomes the one.
        assert!(adopt_port(None, 50_123, |_| unreachable!()));
        // The saved port was free.
        assert!(adopt_port(Some(50_123), 50_123, |_| unreachable!()));
        // Another Keel holds it: that one keeps it, this one is the sibling.
        assert!(!adopt_port(Some(50_123), 50_999, |port| port == 50_123));
        // Something else holds it: move, and rewrite the URL.
        assert!(adopt_port(Some(50_123), 50_999, |_| false));
    }

    #[test]
    fn a_busy_port_is_found_held_and_the_choice_is_saved() {
        let scratch = std::env::temp_dir().join(format!("keel-claude-port-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&scratch);
        let file = scratch.join(FILE);
        assert_eq!(read_saved_file(&file), Saved::default());
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = held.local_addr().unwrap().port();
        write_saved(
            &file,
            &Saved {
                port: Some(port),
                http: true,
            },
        )
        .unwrap();
        assert_eq!(
            read_saved_file(&file),
            Saved {
                port: Some(port),
                http: true
            }
        );
        // The listener cannot take a port this process already listens on.
        assert!(crate::agent_hooks::bind_loopback(port).is_err());
        // The same program holds it, as a second Keel would: it keeps it.
        if cfg!(windows) {
            assert!(keel_listens_on(port));
            assert!(!adopt_port(Some(port), port + 1, keel_listens_on));
        }
        drop(held);
        assert!(!keel_listens_on(port));
        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[test]
    fn http_hooks_only_from_the_keel_that_owns_the_port_and_only_when_supported() {
        let never = |_: u16| false;
        let url = format!("http://127.0.0.1:5000{HOOK_PATH}");
        let http = if cfg!(windows) {
            Mode::Http(url)
        } else {
            Mode::Command
        };
        assert_eq!(decide_mode(true, true, true, 5000, None, never), http);
        assert_eq!(
            decide_mode(false, true, true, 5000, Some(5000), never),
            Mode::Command
        );
        assert_eq!(
            decide_mode(true, true, false, 5000, None, never),
            Mode::Command
        );
        assert_eq!(
            decide_mode(true, false, true, 6000, None, never),
            Mode::Command
        );
        // A sibling never rewrites a live Keel's hooks, whatever it wants.
        let other = |port: u16| port == 5000;
        assert_eq!(
            decide_mode(false, false, true, 6000, Some(5000), other),
            Mode::Leave
        );
        assert_eq!(
            decide_mode(true, false, true, 6000, Some(5000), other),
            Mode::Leave
        );
        // Hooks for a port nobody answers on are replaced.
        assert_eq!(
            decide_mode(false, false, true, 6000, Some(5000), never),
            Mode::Command
        );
    }

    #[test]
    fn every_claude_install_must_be_known_and_new_enough() {
        let at = |path: &str, version: Option<Version>| (PathBuf::from(path), version);
        assert!(judge(&[]).problem.is_some());
        let fine = judge(&[at("a", Some((2, 1, 325))), at("b", Some((2, 1, 150)))]);
        assert_eq!(
            fine,
            Support {
                version: Some("2.1.150".into()),
                problem: None
            }
        );
        let old = judge(&[at("a", Some((2, 1, 325))), at("b", Some((2, 1, 62)))]);
        assert_eq!(old.version.as_deref(), Some("2.1.62"));
        assert!(old.problem.unwrap().contains("2.1.63"));
        assert!(judge(&[at("a", Some((2, 1, 325))), at("b", None)])
            .problem
            .is_some());
        assert!(judge(&[at("a", Some((2, 2, 0)))]).problem.is_none());
        assert!(judge(&[at("a", Some((3, 0, 0)))]).problem.is_none());
    }

    #[test]
    fn reads_versions_from_shims_and_packages() {
        let pnpm = r#"@"%~dp0\global\5\.pnpm\@anthropic-ai+claude-code@2.1.150\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*"#;
        assert_eq!(shim_version(pnpm), Some((2, 1, 150)));
        assert_eq!(shim_version("node cli.js"), None);
        assert_eq!(parse_version("2.1.325"), Some((2, 1, 325)));
        assert_eq!(parse_version("2.1.63-beta.1"), Some((2, 1, 63)));
        assert_eq!(parse_version("2.1"), None);
        let scratch = std::env::temp_dir().join(format!("keel-claude-pkg-{}", std::process::id()));
        let package = scratch.join("node_modules/@anthropic-ai/claude-code");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            package.join("package.json"),
            r#"{"name":"@anthropic-ai/claude-code","version":"2.1.70"}"#,
        )
        .unwrap();
        let shim = scratch.join("claude.cmd");
        std::fs::write(
            &shim,
            "@\"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*",
        )
        .unwrap();
        assert_eq!(install_version(&shim), Some((2, 1, 70)));
        std::fs::write(
            package.join("package.json"),
            r#"{"name":"other","version":"9.9.9"}"#,
        )
        .unwrap();
        assert_eq!(install_version(&shim), None);
        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[cfg(windows)]
    #[test]
    fn reads_the_file_version_of_an_executable() {
        // Every Windows install has notepad, with a version resource.
        let windows = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap();
        let version = file_version(&windows.join("System32").join("notepad.exe"));
        assert!(
            version.is_some_and(|(major, _, _)| major >= 6),
            "{version:?}"
        );
        assert_eq!(file_version(Path::new(r"C:\does\not\exist.exe")), None);
    }

    #[test]
    fn settings_that_would_block_keels_hooks_are_named() {
        assert!(settings_problem(&serde_json::json!({})).is_none());
        assert!(settings_problem(&serde_json::json!({"allowedHttpHookUrls": []})).is_some());
        assert!(settings_problem(&serde_json::json!({"httpHookAllowedEnvVars": ["X"]})).is_some());
        assert!(settings_problem(
            &serde_json::json!({"httpHookAllowedEnvVars": ["KEEL_HOOK_TOKEN", "KEEL_HOOK_PORT"]})
        )
        .is_none());
    }

    #[test]
    fn hook_urls_round_trip_their_port() {
        assert_eq!(url_port(&url(51_234)), Some(51_234));
        assert_eq!(url_port("http://127.0.0.1:51234/elsewhere"), None);
        assert_eq!(url_port("https://127.0.0.1:51234/claude-hook"), None);
    }
}
