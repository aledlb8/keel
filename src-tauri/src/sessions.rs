//! Conversation identity validation and a narrowly scoped legacy migration.
//! Live ownership comes from pane-scoped provider events, with two exceptions
//! on Windows, where Grok's and Codex's hooks would flash a console window per
//! event: Grok's registry of live chats names the owning process
//! (`grok_pane_session`), and a Codex rollout is matched to the one Codex in
//! its folder that could have begun it (`codex_pane_session`), or to nothing.

use std::path::{Component, Path};
use tauri::{AppHandle, Manager};

/// Repair the old Claude-observer replay bug only when the saved ID actually
/// exists in the original Grok account. Never choose a recent/nearby transcript.
pub(crate) fn repair_imported_grok_panes(
    document: &mut serde_json::Value,
    mut exists: impl FnMut(&str, &str, Option<&str>) -> bool,
) {
    let Some(projects) = document.get_mut("projects").and_then(|v| v.as_array_mut()) else {
        return;
    };
    for project in projects {
        let path = project
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        let Some(decks) = project.get_mut("decks").and_then(|v| v.as_array_mut()) else {
            continue;
        };
        for deck in decks {
            let Some(panes) = deck.get_mut("panes").and_then(|v| v.as_object_mut()) else {
                continue;
            };
            for pane in panes.values_mut() {
                if pane["agentId"] != "claude"
                    || pane["agentHome"]["agentId"] != "grok"
                    || !pane["accountId"].is_null()
                    || !pane["editor"].is_null()
                {
                    continue;
                }
                let Some(id) = pane["sessionId"].as_str().filter(|id| is_session_id(id)) else {
                    continue;
                };
                let cwd = pane["cwd"].as_str().unwrap_or(&path);
                let account = pane["agentHome"]["accountId"].as_str();
                if !exists(id, cwd, account) {
                    continue;
                }
                let home = pane["agentHome"].clone();
                pane["agentId"] = "grok".into();
                pane["accountId"] = home["accountId"].clone();
                pane["sessionReady"] = true.into();
                // Preserve a later /new chat ID; the saved home may be older.
                if pane["titleLocked"] != true
                    && matches!(pane["title"].as_str(), Some("Claude Code" | "claude"))
                {
                    pane["title"] = home["title"].clone();
                }
                if let Some(object) = pane.as_object_mut() {
                    object.remove("agentHome");
                }
            }
        }
    }
}

pub(crate) fn grok_session_exists(
    app: &AppHandle,
    id: &str,
    cwd: &str,
    account: Option<&str>,
) -> bool {
    if !is_session_id(id) || !cwd_is_listable(cwd) {
        return false;
    }
    let encoded = percent_encode(cwd);
    if !is_encoded_segment(&encoded) || !is_encoded_segment(id) {
        return false;
    }
    grok_home(app, account)
        .is_some_and(|root| root.join("sessions").join(encoded).join(id).is_dir())
}

#[derive(serde::Deserialize)]
struct ActiveSession {
    session_id: String,
    pid: u32,
    #[serde(default)]
    opened_at: Option<String>,
}

/// The chat a Grok process in this pane has open, read from Grok's registry of
/// live sessions (`active_sessions.json`). On Windows no Grok hook can report
/// it without a console window. Matched by owning process, never by time.
#[tauri::command]
pub async fn grok_pane_session(
    app: AppHandle,
    pane_id: String,
    account_id: Option<String>,
) -> Result<Option<String>, String> {
    let Some(shell) = app.state::<crate::pty::PtyManager>().shell_pid(&pane_id) else {
        return Ok(None);
    };
    crate::blocking::run(move || {
        let Some(home) = grok_home(&app, account_id.as_deref()) else {
            return Ok(None);
        };
        let Ok(text) = std::fs::read_to_string(home.join("active_sessions.json")) else {
            return Ok(None);
        };
        let entries: Vec<ActiveSession> = serde_json::from_str(&text).unwrap_or_default();
        Ok(pane_session(
            &entries,
            &crate::procs::process_snapshot(),
            shell,
            crate::procs::process_started_ms,
        ))
    })
    .await
}

/// The newest entry owned by a `grok` process under this shell. An entry
/// opened before its process started belongs to an earlier holder of the PID.
fn pane_session(
    entries: &[ActiveSession],
    rows: &[crate::procs::ProcessRow],
    shell: u32,
    started_ms: impl Fn(u32) -> Option<u64>,
) -> Option<String> {
    let mut grok = std::collections::HashSet::new();
    let mut frontier = vec![shell];
    let mut seen = std::collections::HashSet::from([shell]);
    while let Some(parent) = frontier.pop() {
        for row in rows.iter().filter(|row| row.parent == parent) {
            if row.pid == 0 || !seen.insert(row.pid) {
                continue;
            }
            if crate::procs::executable_stem(&row.image) == "grok" {
                grok.insert(row.pid);
            }
            frontier.push(row.pid);
        }
    }
    let opened = |entry: &ActiveSession| {
        let text = entry.opened_at.as_deref()?;
        let at = time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)
            .ok()?;
        u64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok()
    };
    entries
        .iter()
        .filter(|entry| grok.contains(&entry.pid) && is_session_id(&entry.session_id))
        .filter(|entry| match (started_ms(entry.pid), opened(entry)) {
            // A second of slack for clocks read by different processes.
            (Some(started), Some(opened)) => opened + 1_000 >= started,
            _ => true,
        })
        .max_by_key(|entry| opened(entry).unwrap_or(0))
        .map(|entry| entry.session_id.clone())
}

/// Clocks read by different processes, and a timestamp written a moment
/// after the process that wrote it started.
const SLACK_MS: u64 = 1_000;
/// How long after an Enter Codex may take to write the first line of the
/// conversation that Enter began. It writes it as the turn starts, which is
/// at once unless the CLI is still starting up; Keel looks 2 and 10 seconds
/// after the Enter.
const WRITE_WINDOW_MS: u64 = 12_000;
const DAY_MS: u64 = 24 * 60 * 60 * 1_000;
/// A rollout's first line carries Codex's whole system prompt.
const META_BYTES: u64 = 1024 * 1024;

/// What the first line of a Codex rollout (`session_meta`) says.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CodexSession {
    id: String,
    cwd: String,
    /// When Codex opened the conversation: at its start, or at `/new`.
    started_ms: u64,
    /// When that first line was written. Codex (0.166) writes nothing until
    /// the conversation's first message is sent, so this is that Enter's
    /// moment, often long after `started_ms`.
    written_ms: u64,
}

/// Another pane running Codex on the same login in the same folder, and when
/// Enter was pressed in it lately (epoch ms, the window's clock).
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RivalPane {
    pane_id: String,
    #[serde(default)]
    submits: Vec<u64>,
}

/// The Codex in a rival pane, as the pick needs it.
#[derive(Debug, Clone)]
struct Rival {
    started_ms: u64,
    submits: Vec<u64>,
}

impl Rival {
    /// It was running, and an Enter was pressed in it, early enough to have
    /// written this conversation's first line.
    fn could_have_begun(&self, session: &CodexSession) -> bool {
        self.started_ms <= session.written_ms + SLACK_MS
            && self.submits.iter().any(|at| {
                *at <= session.written_ms + SLACK_MS
                    && at + WRITE_WINDOW_MS + SLACK_MS >= session.written_ms
            })
    }
}

/// What a capture concluded about a pane's conversation.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", content = "id", rename_all = "camelCase")]
pub enum CodexCapture {
    /// This conversation is the pane's.
    Bind(String),
    /// The conversation the pane has linked is no longer the one it is in,
    /// and which one it is in now cannot be told: better to start fresh than
    /// to resume the wrong one.
    Unlink,
}

/// The conversation this pane's Codex has open. On Windows no Codex hook can
/// report it without a console window per event, so after Enter the window
/// asks here (`entered_ms` is that Enter). A conversation is this pane's only
/// when its first line was written in this pane's folder right after that
/// Enter — never one begun before it, nor one another pane holds (`taken`,
/// open panes and recently closed ones). If the conversation the pane has
/// linked (`linked`) was written to since, the Enter went there, and nothing
/// changes. If another pane's Codex in the folder (`rivals`) had an Enter
/// pressed then too, or two began at once, it cannot be told which is whose:
/// nothing is bound, and a linked pane is unlinked. Codex started outside Keel
/// is not seen, which the window after the Enter keeps narrow.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn codex_pane_session(
    app: AppHandle,
    pane_id: String,
    account_id: Option<String>,
    cwd: String,
    rivals: Vec<RivalPane>,
    taken: Vec<String>,
    entered_ms: u64,
    linked: Option<String>,
) -> Result<Option<CodexCapture>, String> {
    // Elsewhere Codex's hooks report it.
    if !cfg!(windows) {
        return Ok(None);
    }
    let manager = app.state::<crate::pty::PtyManager>();
    let Some(shell) = manager.shell_pid(&pane_id) else {
        return Ok(None);
    };
    let rival_shells: Vec<(u32, Vec<u64>)> = rivals
        .into_iter()
        .filter(|rival| rival.pane_id != pane_id)
        .filter_map(|rival| Some((manager.shell_pid(&rival.pane_id)?, rival.submits)))
        .collect();
    let linked = linked.filter(|id| is_session_id(id));
    crate::blocking::run(move || {
        let Some(home) = crate::usage::config_home(&app, "codex", account_id.as_deref()) else {
            return Ok(None);
        };
        let rows = crate::procs::process_snapshot();
        let needles = crate::agents::agent_needles(&app);
        let started = |shell: u32| {
            let found = crate::procs::attribute_agent(
                &rows,
                shell,
                &needles,
                Some("codex"),
                None,
                crate::procs::command_args,
            )?;
            if found.id != "codex" {
                return None;
            }
            crate::procs::process_started_ms(found.pid?)
        };
        let Some(mine) = started(shell) else {
            return Ok(None);
        };
        let rivals: Vec<Rival> = rival_shells
            .into_iter()
            .filter_map(|(shell, submits)| {
                Some(Rival {
                    started_ms: started(shell)?,
                    submits,
                })
            })
            .collect();
        let floor = mine.max(entered_ms).saturating_sub(SLACK_MS);
        let sessions = codex_sessions(&home.join("sessions"), mine.saturating_sub(SLACK_MS), floor);
        let written_since = |id: &str, since: u64| {
            crate::handoff::codex_rollout(&home, id)
                .and_then(|path| std::fs::metadata(path).ok()?.modified().ok())
                .is_some_and(|modified| {
                    modified >= std::time::UNIX_EPOCH + std::time::Duration::from_millis(since)
                })
        };
        Ok(pick_codex_session(
            &sessions,
            &PickContext {
                cwd: &cwd,
                mine,
                entered: entered_ms,
                rivals: &rivals,
                taken: &taken,
                linked: linked.as_deref(),
            },
            written_since,
        ))
    })
    .await
}

/// Everything a pick weighs besides the rollouts themselves.
struct PickContext<'a> {
    cwd: &'a str,
    /// When this pane's Codex started.
    mine: u64,
    /// The Enter that asked.
    entered: u64,
    rivals: &'a [Rival],
    taken: &'a [String],
    linked: Option<&'a str>,
}

/// What the rollouts say about this pane's conversation: see
/// `codex_pane_session`. `written_since(id, ms)` says whether a conversation's
/// file was written to at or after `ms`. `None` leaves the pane as it is.
fn pick_codex_session(
    sessions: &[CodexSession],
    at: &PickContext,
    written_since: impl FnOnce(&str, u64) -> bool,
) -> Option<CodexCapture> {
    let floor = at.mine.max(at.entered).saturating_sub(SLACK_MS);
    let latest = at.entered + WRITE_WINDOW_MS;
    let candidates: Vec<&CodexSession> = sessions
        .iter()
        .filter(|session| same_folder(&session.cwd, at.cwd))
        .filter(|session| session.started_ms + SLACK_MS >= at.mine)
        .filter(|session| (floor..=latest).contains(&session.written_ms))
        .filter(|session| !at.taken.contains(&session.id))
        .filter(|session| Some(session.id.as_str()) != at.linked)
        .collect();
    if candidates.is_empty() {
        return None;
    }
    // The Enter went on in the conversation the pane has: whatever began
    // elsewhere in the folder at that moment is not this pane's.
    if at.linked.is_some_and(|id| written_since(id, floor)) {
        return None;
    }
    if let [only] = candidates.as_slice() {
        if !at.rivals.iter().any(|rival| rival.could_have_begun(only)) {
            return Some(CodexCapture::Bind(only.id.clone()));
        }
    }
    at.linked.map(|_| CodexCapture::Unlink)
}

fn same_folder(a: &str, b: &str) -> bool {
    let key = |path: &str| {
        let path = path
            .trim()
            .trim_start_matches(r"\\?\")
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string();
        if cfg!(windows) {
            path.to_lowercase()
        } else {
            path
        }
    };
    !a.trim().is_empty() && key(a) == key(b)
}

/// Rollouts opened since `opened_ms` whose first line was written since
/// `written_ms`, from Codex's `sessions/YYYY/MM/DD`. A rollout sits in the
/// folder of the day it was opened, named for the local date, so a day before
/// the UTC date covers every time zone; within them only files written to
/// since `written_ms` are opened, and only their first line is read.
fn codex_sessions(root: &Path, opened_ms: u64, written_ms: u64) -> Vec<CodexSession> {
    let first_day = day_number(opened_ms.saturating_sub(DAY_MS));
    let since = std::time::UNIX_EPOCH + std::time::Duration::from_millis(written_ms);
    let numbered = |dir: &Path| -> Vec<(u32, std::path::PathBuf)> {
        std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let number = entry.file_name().to_str()?.parse::<u32>().ok()?;
                Some((number, entry.path()))
            })
            .collect()
    };
    let mut out = Vec::new();
    for (year, year_dir) in numbered(root) {
        for (month, month_dir) in numbered(&year_dir) {
            for (day, day_dir) in numbered(&month_dir) {
                if year * 10_000 + month * 100 + day < first_day {
                    continue;
                }
                for entry in std::fs::read_dir(&day_dir).into_iter().flatten().flatten() {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    if !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
                        continue;
                    }
                    let fresh = entry
                        .metadata()
                        .and_then(|meta| meta.modified())
                        .is_ok_and(|modified| modified >= since);
                    if let Some(session) = fresh.then(|| codex_meta(&entry.path())).flatten() {
                        if session.started_ms >= opened_ms && session.written_ms >= written_ms {
                            out.push(session);
                        }
                    }
                }
            }
        }
    }
    out
}

/// `YYYYMMDD` of a moment, in UTC.
fn day_number(ms: u64) -> u32 {
    let Ok(at) = time::OffsetDateTime::from_unix_timestamp((ms / 1_000) as i64) else {
        return 0;
    };
    (at.year().max(0) as u32) * 10_000 + u32::from(at.month() as u8) * 100 + u32::from(at.day())
}

/// The session a rollout's first line describes, if it is one a person
/// started at a terminal: not a subagent's, not `codex exec`'s.
fn codex_meta(path: &Path) -> Option<CodexSession> {
    use std::io::{BufRead, Read};
    let file = std::fs::File::open(path).ok()?;
    let mut line = Vec::new();
    std::io::BufReader::new(file)
        .take(META_BYTES)
        .read_until(b'\n', &mut line)
        .ok()?;
    let record: serde_json::Value = serde_json::from_slice(&line).ok()?;
    if record.get("type").and_then(|v| v.as_str()) != Some("session_meta") {
        return None;
    }
    let payload = record.get("payload")?;
    let text = |key: &str| payload.get(key).and_then(|v| v.as_str());
    if !matches!(payload.get("source"), None | Some(serde_json::Value::Null))
        && text("source") != Some("cli")
    {
        return None;
    }
    if !matches!(text("thread_source"), None | Some("user")) {
        return None;
    }
    let id = text("id").or_else(|| text("session_id"))?;
    let ms = |text: &str| {
        let at = time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)
            .ok()?;
        u64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok()
    };
    let started_ms = ms(text("timestamp")?)?;
    // The line's own stamp is when it was written. Without one, the opening
    // time stands in: it can only be earlier, so it never lets an older
    // conversation pass for one begun after an Enter.
    let written_ms = record
        .get("timestamp")
        .and_then(|v| v.as_str())
        .and_then(ms)
        .map_or(started_ms, |written| written.max(started_ms));
    Some(CodexSession {
        id: is_session_id(id).then(|| id.to_string())?,
        cwd: text("cwd")?.to_string(),
        started_ms,
        written_ms,
    })
}

fn grok_home(app: &AppHandle, account: Option<&str>) -> Option<std::path::PathBuf> {
    if let Some(account) = account {
        if account.is_empty()
            || !account
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return None;
        }
        return app
            .path()
            .app_config_dir()
            .ok()
            .map(|p| p.join("accounts").join(account));
    }
    std::env::var_os("GROK_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| crate::pty::home_dir().map(|p| p.join(".grok")))
}

pub(crate) fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub(crate) fn is_session_id(id: &str) -> bool {
    let n = id.len();
    (1..=128).contains(&n)
        && id
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'.' | b'_' | b'-'))
}

fn cwd_is_listable(cwd: &str) -> bool {
    if cwd.is_empty() || cwd.contains('\0') {
        return false;
    }
    let path = Path::new(cwd);
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return false;
    }
    if path.is_dir() {
        crate::roots::is_under_registered(path)
    } else {
        true
    }
}

fn is_encoded_segment(encoded: &str) -> bool {
    if encoded.is_empty() || encoded.contains('\0') {
        return false;
    }
    let mut parts = Path::new(encoded).components();
    matches!(parts.next(), Some(Component::Normal(_))) && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    #[test]
    fn repairs_imported_grok_identity_only_with_exact_session_evidence() {
        use serde_json::json;
        let bad = json!({
            "agentId": "claude", "accountId": null, "sessionId": "new-grok-chat",
            "sessionReady": true, "resumeAgent": true, "title": "Claude Code", "cwd": "/code",
            "agentHome": {"agentId": "grok", "accountId": "work", "sessionId": "older-chat", "title": "Grok Build"}
        });
        let mut genuine = bad.clone();
        genuine["sessionId"] = json!("real-claude-chat");
        let mut named = bad.clone();
        named["title"] = json!("fix auth");
        named["titleLocked"] = json!(true);
        let mut document = json!({"projects": [{"path": "/fallback", "decks": [{"panes": {
            "bad": bad, "genuine": genuine.clone(), "named": named
        }}]}]});
        let confirm = |id: &str, cwd: &str, account: Option<&str>| {
            assert_eq!(cwd, "/code");
            assert_eq!(account, Some("work"));
            id == "new-grok-chat"
        };
        super::repair_imported_grok_panes(&mut document, confirm);
        let panes = &document["projects"][0]["decks"][0]["panes"];
        assert_eq!(panes["bad"]["agentId"], "grok");
        assert_eq!(panes["bad"]["accountId"], "work");
        assert_eq!(panes["bad"]["sessionId"], "new-grok-chat");
        assert_eq!(panes["bad"]["title"], "Grok Build");
        assert!(panes["bad"].get("agentHome").is_none());
        assert_eq!(panes["named"]["title"], "fix auth");
        assert_eq!(panes["genuine"], genuine);
        let repaired = document.clone();
        super::repair_imported_grok_panes(&mut document, confirm);
        assert_eq!(document, repaired);
    }

    #[test]
    fn grok_session_comes_from_this_panes_own_process() {
        use crate::procs::ProcessRow;
        let row = |pid, parent, image: &str| ProcessRow {
            pid,
            parent,
            image: image.into(),
        };
        // Shell 10 runs grok 11; shell 20 (another pane) runs grok 21.
        let rows = [
            row(10, 1, "pwsh.exe"),
            row(11, 10, "grok.exe"),
            row(12, 11, "node.exe"),
            row(20, 1, "pwsh.exe"),
            row(21, 20, "grok.exe"),
        ];
        let entry = |id: &str, pid, opened: &str| super::ActiveSession {
            session_id: id.into(),
            pid,
            opened_at: Some(opened.into()),
        };
        let started = |_| Some(1_760_000_000_000);
        let entries = [
            entry("other-pane", 21, "2025-10-09T08:53:30Z"),
            entry("first-chat", 11, "2025-10-09T08:53:21Z"),
            entry("after-new", 11, "2025-10-09T08:54:00.5Z"),
            entry("child-process", 12, "2025-10-09T08:55:00Z"),
        ];
        assert_eq!(
            super::pane_session(&entries, &rows, 10, started).as_deref(),
            Some("after-new")
        );
        assert_eq!(
            super::pane_session(&entries, &rows, 20, started).as_deref(),
            Some("other-pane")
        );
        // Left behind by an earlier process that had the same PID.
        let stale = [entry("stale", 11, "2025-10-09T08:00:00Z")];
        assert_eq!(super::pane_session(&stale, &rows, 10, started), None);
        assert_eq!(super::pane_session(&entries, &rows, 30, started), None);
    }

    const MINE: u64 = 1_760_000_000_000;
    const APP: &str = r"C:\code\app";

    fn session(id: &str, cwd: &str, started_ms: u64, written_ms: u64) -> super::CodexSession {
        super::CodexSession {
            id: id.into(),
            cwd: cwd.into(),
            started_ms,
            written_ms,
        }
    }

    fn rival(started_ms: u64, submits: &[u64]) -> super::Rival {
        super::Rival {
            started_ms,
            submits: submits.to_vec(),
        }
    }

    /// A pick for a pane whose Codex started at `MINE`, in `APP`, asked by
    /// an Enter at `entered`; `live` lists the conversations written to since.
    fn pick(
        sessions: &[super::CodexSession],
        entered: u64,
        rivals: &[super::Rival],
        taken: &[&str],
        linked: Option<&str>,
        live: &[&str],
    ) -> Option<super::CodexCapture> {
        let taken: Vec<String> = taken.iter().map(|id| id.to_string()).collect();
        let at = super::PickContext {
            cwd: APP,
            mine: MINE,
            entered,
            rivals,
            taken: &taken,
            linked,
        };
        super::pick_codex_session(sessions, &at, |id, _| live.contains(&id))
    }

    fn bind(id: &str) -> Option<super::CodexCapture> {
        Some(super::CodexCapture::Bind(id.into()))
    }

    #[test]
    fn codex_session_is_the_one_whose_first_line_follows_this_enter() {
        let enter = MINE + 90_000;
        let sessions = [
            // Left by a Codex that ran here before this one.
            session("before", APP, MINE - 60_000, MINE - 50_000),
            // Opened at start, first message long ago.
            session("first", APP, MINE + 1_000, MINE + 3_000),
            // `/new`, opened a while before its first message; recorded with
            // a trailing separator.
            session("after-new", r"C:\code\app\", MINE + 40_000, enter + 400),
            session("elsewhere", r"C:\code\other", MINE + 40_000, enter + 500),
        ];
        assert_eq!(
            pick(&sessions, enter, &[], &[], None, &[]),
            bind("after-new")
        );
        assert_eq!(
            pick(&sessions, enter, &[], &["after-new"], None, &[]),
            None,
            "a conversation another pane holds, open or closed, is not this one"
        );
        // An Enter later on: nothing begins after it, nothing changes.
        assert_eq!(pick(&sessions, enter + 60_000, &[], &[], None, &[]), None);
        // An Enter before the first line, by more than Codex takes to write it.
        assert_eq!(pick(&sessions, enter - 30_000, &[], &[], None, &[]), None);
        // Its own conversation, once linked, is not news.
        assert_eq!(
            pick(
                &sessions,
                enter,
                &[],
                &[],
                Some("after-new"),
                &["after-new"]
            ),
            None
        );
        if cfg!(windows) {
            assert!(super::same_folder(r"c:\CODE\App", r"C:\code\app"));
            assert!(super::same_folder(r"\\?\C:\code\app", r"C:\code\app"));
        }
        assert!(!super::same_folder("", ""));
    }

    #[test]
    fn a_pane_never_takes_a_conversation_another_codex_began_before_its_enter() {
        // P1 and P2 resumed S1 and S2 here. P2 ran `/new` and sent S3's
        // first message at `t3`; P1, started first, was a rival then.
        let t3 = MINE + 300_000;
        let sessions = [session("S3", APP, t3 - 20_000, t3 + 300)];
        let p1 = rival(MINE - 10_000, &[MINE + 120_000]);
        // P2 asks: P1 had no Enter near then, so S3 is P2's.
        assert_eq!(
            pick(
                &sessions,
                t3,
                std::slice::from_ref(&p1),
                &[],
                Some("S2"),
                &[]
            ),
            bind("S3")
        );
        // P2 is then closed without S3 bound. P1's next Enter, minutes later,
        // must not take S3 — nor must a lone pane's, after a Codex started
        // outside Keel began it.
        assert_eq!(
            pick(&sessions, t3 + 120_000, &[], &[], Some("S1"), &[]),
            None
        );
        assert_eq!(pick(&sessions, t3 + 120_000, &[], &[], None, &[]), None);
    }

    #[test]
    fn when_it_cannot_be_told_whose_new_conversation_it_is_a_linked_pane_lets_go() {
        let enter = MINE + 300_000;
        let sessions = [session("S3", APP, enter - 20_000, enter + 300)];
        // Another pane here had Enter pressed at the same moment.
        let busy = rival(MINE - 10_000, &[enter - 200]);
        // This pane went on in its own conversation: the new one is not its.
        assert_eq!(
            pick(
                &sessions,
                enter,
                std::slice::from_ref(&busy),
                &[],
                Some("S1"),
                &["S1"]
            ),
            None
        );
        // Its own conversation was not written to: it left it, for S3 or
        // another, and resuming S1 next time would be wrong.
        assert_eq!(
            pick(
                &sessions,
                enter,
                std::slice::from_ref(&busy),
                &[],
                Some("S1"),
                &[]
            ),
            Some(super::CodexCapture::Unlink)
        );
        // Unlinked, it stays unlinked.
        assert_eq!(pick(&sessions, enter, &[busy], &[], None, &[]), None);
        // A rival that started after the line was written could not have.
        let late = rival(enter + 5_000, &[enter + 6_000]);
        assert_eq!(
            pick(&sessions, enter, &[late], &[], Some("S1"), &[]),
            bind("S3")
        );
        // Two begun at once, with no pane to blame: the same doubt.
        let two = [
            sessions[0].clone(),
            session("S4", APP, enter - 5_000, enter + 900),
        ];
        assert_eq!(pick(&two, enter, &[], &[], None, &[]), None);
        assert_eq!(
            pick(&two, enter, &[], &[], Some("S1"), &[]),
            Some(super::CodexCapture::Unlink)
        );
        // A Codex outside Keel began one while this pane went on in its own.
        assert_eq!(pick(&sessions, enter, &[], &[], Some("S1"), &["S1"]), None);
    }

    #[test]
    fn codex_rollouts_are_read_by_their_first_line() {
        use time::format_description::well_known::Rfc3339;
        let root = std::env::temp_dir().join(format!("keel-codex-sessions-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let now = time::OffsetDateTime::now_utc();
        let since_ms = u64::try_from(now.unix_timestamp() - 3_600).unwrap() * 1_000;
        let stamp = |ms: u64| {
            time::OffsetDateTime::from_unix_timestamp((ms / 1_000) as i64)
                .unwrap()
                .format(&Rfc3339)
                .unwrap()
        };
        let today = root
            .join(format!("{:04}", now.year()))
            .join(format!("{:02}", now.month() as u8))
            .join(format!("{:02}", now.day()));
        std::fs::create_dir_all(&today).unwrap();
        // Opened at `started`, its first line written at `written`.
        let meta = |id: &str, started: u64, thread: &str| {
            let written = started + 30_000;
            serde_json::json!({
                "timestamp": stamp(written),
                "type": "session_meta",
                "payload": {
                    "id": id, "timestamp": stamp(started), "cwd": r"C:\code\app",
                    "source": "cli", "thread_source": thread,
                    "base_instructions": {"text": "x".repeat(50_000)},
                },
            })
            .to_string()
                + "\n{\"type\":\"response_item\",\"payload\":{}}\n"
        };
        let write = |dir: &std::path::Path, name: &str, text: &str| {
            std::fs::write(dir.join(name), text).unwrap()
        };
        write(
            &today,
            "rollout-2026-11-14T10-00-00-a1.jsonl",
            &meta("a1", since_ms + 60_000, "user"),
        );
        write(
            &today,
            "rollout-2026-11-14T10-01-00-sub.jsonl",
            &meta("sub", since_ms + 70_000, "subagent"),
        );
        write(
            &today,
            "rollout-2026-11-14T08-00-00-old.jsonl",
            &meta("old", since_ms - 60_000, "user"),
        );
        write(&today, "notes.txt", "not a rollout");
        let long_ago = root.join("2020").join("01").join("01");
        std::fs::create_dir_all(&long_ago).unwrap();
        write(
            &long_ago,
            "rollout-2020-01-01T00-00-00-z.jsonl",
            &meta("z", since_ms + 80_000, "user"),
        );

        let a1 = super::CodexSession {
            id: "a1".into(),
            cwd: r"C:\code\app".into(),
            started_ms: since_ms + 60_000,
            written_ms: since_ms + 90_000,
        };
        assert_eq!(super::codex_sessions(&root, since_ms, since_ms), vec![a1]);
        // Written before the Enter that asks: not a candidate.
        assert_eq!(
            super::codex_sessions(&root, since_ms, since_ms + 95_000),
            vec![]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn identity_and_path_validation() {
        assert!(super::is_session_id("chat-1_abc"));
        assert!(!super::is_session_id("bad;command"));
        assert!(!super::is_session_id(""));
        assert!(!super::is_encoded_segment(".."));
        assert!(!super::is_encoded_segment("../chat"));
        assert!(!super::cwd_is_listable(""));
        assert_eq!(super::percent_encode("C:\\code"), "C%3A%5Ccode");
    }
}
