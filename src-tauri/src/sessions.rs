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
const DAY_MS: u64 = 24 * 60 * 60 * 1_000;
/// A rollout's first line carries Codex's whole system prompt.
const META_BYTES: u64 = 1024 * 1024;

/// What the first line of a Codex rollout (`session_meta`) says.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CodexSession {
    id: String,
    cwd: String,
    started_ms: u64,
}

/// The conversation this pane's Codex has open. On Windows no Codex hook can
/// report it without a console window per event, so after Enter the window
/// asks here: the newest rollout recorded in this pane's folder since this
/// pane's Codex started, that no other pane holds (`taken`). If another
/// pane's Codex in the same folder (`rivals`) was already running when that
/// session began, either could have begun it, and nothing is bound. Codex
/// started outside Keel in the same folder is not seen.
#[tauri::command]
pub async fn codex_pane_session(
    app: AppHandle,
    pane_id: String,
    account_id: Option<String>,
    cwd: String,
    rivals: Vec<String>,
    taken: Vec<String>,
) -> Result<Option<String>, String> {
    // Elsewhere Codex's hooks report it.
    if !cfg!(windows) {
        return Ok(None);
    }
    let manager = app.state::<crate::pty::PtyManager>();
    let Some(shell) = manager.shell_pid(&pane_id) else {
        return Ok(None);
    };
    let rival_shells: Vec<u32> = rivals
        .iter()
        .filter(|id| **id != pane_id)
        .filter_map(|id| manager.shell_pid(id))
        .collect();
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
        let rivals: Vec<u64> = rival_shells.into_iter().filter_map(started).collect();
        let sessions = codex_sessions(&home.join("sessions"), mine.saturating_sub(SLACK_MS));
        Ok(pick_codex_session(&sessions, &cwd, mine, &rivals, &taken))
    })
    .await
}

/// The newest session begun in `cwd` since `mine` started, unless a rival
/// Codex in that folder was already running then.
fn pick_codex_session(
    sessions: &[CodexSession],
    cwd: &str,
    mine: u64,
    rivals: &[u64],
    taken: &[String],
) -> Option<String> {
    let newest = sessions
        .iter()
        .filter(|session| same_folder(&session.cwd, cwd))
        .filter(|session| session.started_ms + SLACK_MS >= mine)
        .filter(|session| !taken.contains(&session.id))
        .max_by_key(|session| session.started_ms)?;
    if rivals
        .iter()
        .any(|rival| *rival <= newest.started_ms + SLACK_MS)
    {
        return None;
    }
    Some(newest.id.clone())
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

/// Rollouts begun since `since_ms`, from Codex's `sessions/YYYY/MM/DD`. Day
/// folders are named for the local date, so a day before the UTC date covers
/// every time zone; within them only files written to since then are opened,
/// and only their first line is read.
fn codex_sessions(root: &Path, since_ms: u64) -> Vec<CodexSession> {
    let first_day = day_number(since_ms.saturating_sub(DAY_MS));
    let since = std::time::UNIX_EPOCH + std::time::Duration::from_millis(since_ms);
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
                        if session.started_ms >= since_ms {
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
    let at = time::OffsetDateTime::parse(
        text("timestamp")?,
        &time::format_description::well_known::Rfc3339,
    )
    .ok()?;
    Some(CodexSession {
        id: is_session_id(id).then(|| id.to_string())?,
        cwd: text("cwd")?.to_string(),
        started_ms: u64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok()?,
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

    #[test]
    fn codex_session_is_the_one_begun_in_this_folder_since_this_codex_started() {
        let session = |id: &str, cwd: &str, started_ms: u64| super::CodexSession {
            id: id.into(),
            cwd: cwd.into(),
            started_ms,
        };
        let mine = 1_760_000_000_000;
        let sessions = [
            // Left by a Codex that ran here before this one.
            session("before", r"C:\code\app", mine - 60_000),
            session("first", r"C:\code\app", mine + 3_000),
            // `/new`, recorded with a trailing separator.
            session("after-new", r"C:\code\app\", mine + 90_000),
            session("elsewhere", r"C:\code\other", mine + 120_000),
        ];
        let pick = |sessions: &[super::CodexSession], rivals: &[u64], taken: &[&str]| {
            let taken: Vec<String> = taken.iter().map(|id| id.to_string()).collect();
            super::pick_codex_session(sessions, r"C:\code\app", mine, rivals, &taken)
        };
        assert_eq!(pick(&sessions, &[], &[]).as_deref(), Some("after-new"));
        assert_eq!(
            pick(&sessions, &[], &["after-new"]).as_deref(),
            Some("first"),
            "a session another pane holds is not this one"
        );
        // Another pane's Codex in this folder was running when it began.
        assert_eq!(pick(&sessions, &[mine + 10_000], &[]), None);
        // One that started after it began cannot have begun it.
        assert_eq!(
            pick(&sessions, &[mine + 100_000], &[]).as_deref(),
            Some("after-new")
        );
        // Nothing begun since this Codex started: a resumed pane keeps its id.
        assert_eq!(pick(&sessions[..1], &[], &[]), None);
        if cfg!(windows) {
            assert!(super::same_folder(r"c:\CODE\App", r"C:\code\app"));
            assert!(super::same_folder(r"\\?\C:\code\app", r"C:\code\app"));
        }
        assert!(!super::same_folder("", ""));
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
        let meta = |id: &str, started: u64, thread: &str| {
            serde_json::json!({
                "timestamp": stamp(started),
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

        let sessions = super::codex_sessions(&root, since_ms);
        assert_eq!(
            sessions,
            vec![super::CodexSession {
                id: "a1".into(),
                cwd: r"C:\code\app".into(),
                started_ms: since_ms + 60_000,
            }]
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
