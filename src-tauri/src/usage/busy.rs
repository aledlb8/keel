//! Which logins have a CLI running in some Keel.
//!
//! The renewal rules (see `renew`) hinge on knowing that a login's CLI is
//! running. This Keel knows its own panes, and its main window tells Rust
//! whenever that set changes (`publish`). A second Keel using the same config
//! folder — the owner runs a dev build beside the installed one — has panes of
//! its own, and without this one could renew a login the other is running.
//!
//! So each Keel keeps a heartbeat in the config folder, `usage-busy-<pid>.json`:
//! its process id and start time, when it was written, and the logins it is
//! running as `agent:account` keys (the agent id and Keel's own account id,
//! nothing secret). It is rewritten whenever the set changes and every minute,
//! and removed on exit. Another Keel's login counts as running here while that
//! Keel is alive: the same process id with the same start time — however long
//! ago it wrote, since a machine waking from sleep finds every heartbeat old
//! and must not renew before the other Keel has had a chance to write again.
//! Where the start time cannot be checked, only a heartbeat written in the
//! last few minutes by a process id that still exists counts. Anything else is
//! stale: ignored, and removed.
//!
//! A CLI running outside any Keel — another terminal, an editor — stays
//! invisible. Renewing its login can still sign it out at its next refresh;
//! re-reading the file before spending and before writing (see `renew`) only
//! narrows that window, it does not close it.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const PREFIX: &str = "usage-busy-";
/// Two usage polls and some slack: how long a heartbeat whose writer cannot
/// be identified for sure still counts.
const FRESH_MS: u64 = 5 * 60_000;
/// More than any real set of logins; a longer list is not ours.
const MOST_LOGINS: usize = 256;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Beat {
    pid: u32,
    /// When the process started, in ms, where the OS says.
    #[serde(default)]
    started: Option<u64>,
    at: u64,
    logins: Vec<String>,
}

/// This Keel's running logins, as its main window last said.
static OWN: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn own() -> std::sync::MutexGuard<'static, Vec<String>> {
    OWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The key a login goes by, as `usageKey` writes it in src/lib/usage.ts.
pub(super) fn key(agent_id: &str, account_id: Option<&str>) -> String {
    format!("{agent_id}:{}", account_id.unwrap_or(""))
}

/// Only what `key` makes: an agent id and an account id, short and plain.
fn plausible(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key.contains(':')
        && key.chars().all(|ch| {
            ch == ':' || ch == '_' || ch == '-' || ch == '.' || ch.is_ascii_alphanumeric()
        })
}

fn file_for(config: &Path, pid: u32) -> PathBuf {
    config.join(format!("{PREFIX}{pid}.json"))
}

/// Remember this Keel's running logins and write its heartbeat.
pub(super) fn publish(config: &Path, logins: Vec<String>, now: u64) -> Result<(), String> {
    let mut logins: Vec<String> = logins.into_iter().filter(|key| plausible(key)).collect();
    logins.sort();
    logins.dedup();
    logins.truncate(MOST_LOGINS);
    *own() = logins.clone();
    let pid = std::process::id();
    let beat = Beat {
        pid,
        started: crate::procs::process_started_ms(pid),
        at: now,
        logins,
    };
    fs::create_dir_all(config).map_err(|err| err.to_string())?;
    let text = serde_json::to_string(&beat).map_err(|err| err.to_string())?;
    crate::store::write_atomic(&file_for(config, pid), &text)
}

/// Remove this Keel's heartbeat, on exit.
pub(crate) fn forget(config: &Path) {
    let _ = fs::remove_file(file_for(config, std::process::id()));
}

/// Logins whose CLI runs in this Keel or in another one that is alive.
pub(super) fn running(config: Option<&Path>, now: u64) -> HashSet<String> {
    let mut set: HashSet<String> = own().iter().cloned().collect();
    if let Some(config) = config {
        set.extend(elsewhere(
            config,
            std::process::id(),
            now,
            &crate::procs::process_started_ms,
            &pid_exists,
        ));
    }
    set
}

/// Whether the Keel that wrote `beat` is still running.
fn alive(
    beat: &Beat,
    now: u64,
    started: &dyn Fn(u32) -> Option<u64>,
    exists: &dyn Fn(u32) -> bool,
) -> bool {
    match (beat.started, started(beat.pid)) {
        // That very process: what it last said it runs, it runs.
        (Some(was), Some(is)) => was == is,
        // Which process holds the id now cannot be told: only a recent word
        // from an id that still exists counts.
        _ => now.saturating_sub(beat.at) <= FRESH_MS && exists(beat.pid),
    }
}

/// The logins in other Keels' live heartbeats. Stale ones are removed.
fn elsewhere(
    config: &Path,
    own_pid: u32,
    now: u64,
    started: &dyn Fn(u32) -> Option<u64>,
    exists: &dyn Fn(u32) -> bool,
) -> Vec<String> {
    let Ok(entries) = fs::read_dir(config) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(pid) = name
            .strip_prefix(PREFIX)
            .and_then(|rest| rest.strip_suffix(".json"))
            .and_then(|pid| pid.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == own_pid {
            continue;
        }
        let beat = fs::read(entry.path())
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Beat>(&bytes).ok())
            .filter(|beat| beat.pid == pid);
        match beat {
            Some(beat) if alive(&beat, now, started, exists) => {
                found.extend(beat.logins.into_iter().filter(|key| plausible(key)));
            }
            _ => {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    found
}

fn pid_exists(pid: u32) -> bool {
    #[cfg(windows)]
    {
        crate::vpn_service::pid_running(pid)
    }
    #[cfg(target_os = "linux")]
    {
        Path::new("/proc").join(pid.to_string()).exists()
    }
    // No cheap way to ask: lean towards "running", which only ever means Keel
    // waits instead of renewing.
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = pid;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    const NOW: u64 = 1_794_700_800_000;
    const OWN_PID: u32 = 1;

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "keel-busy-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn beat(dir: &Path, pid: u32, started: Option<u64>, at: u64, logins: &[&str]) -> PathBuf {
        let path = file_for(dir, pid);
        let beat = Beat {
            pid,
            started,
            at,
            logins: logins.iter().map(|key| key.to_string()).collect(),
        };
        fs::write(&path, serde_json::to_string(&beat).unwrap()).unwrap();
        path
    }

    /// Processes 10 (started at 500) and 20 (no start time known) are running.
    fn started(pid: u32) -> Option<u64> {
        (pid == 10).then_some(500)
    }

    fn exists(pid: u32) -> bool {
        pid == 10 || pid == 20
    }

    fn sorted(mut keys: Vec<String>) -> Vec<String> {
        keys.sort();
        keys
    }

    #[test]
    fn another_keel_that_is_running_keeps_its_logins_busy() {
        let dir = scratch("alive");
        // Written hours ago — the machine slept — by the same process: it counts.
        beat(
            &dir,
            10,
            Some(500),
            NOW - 8 * 3_600_000,
            &["claude:", "codex:work"],
        );
        // No start time to go by, but recent and from an id that exists.
        beat(&dir, 20, None, NOW - 60_000, &["grok:"]);
        assert_eq!(
            sorted(elsewhere(&dir, OWN_PID, NOW, &started, &exists)),
            vec!["claude:", "codex:work", "grok:"]
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stale_heartbeats_are_ignored_and_removed() {
        let dir = scratch("stale");
        // Its id now belongs to another process that started later.
        let reused = beat(&dir, 10, Some(400), NOW, &["claude:"]);
        // The process is gone.
        let gone = beat(&dir, 30, Some(700), NOW, &["codex:"]);
        // Unverifiable and old.
        let old = beat(&dir, 20, None, NOW - FRESH_MS - 1, &["grok:"]);
        let junk = file_for(&dir, 40);
        fs::write(&junk, "not json").unwrap();
        let other = dir.join("usage-busy-notes.json");
        fs::write(&other, "{}").unwrap();
        assert!(elsewhere(&dir, OWN_PID, NOW, &started, &exists).is_empty());
        for path in [reused, gone, old, junk] {
            assert!(!path.exists(), "{}", path.display());
        }
        // Not a heartbeat name: not ours to remove.
        assert!(other.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn this_keels_own_heartbeat_is_not_read_back() {
        let dir = scratch("own");
        let mine = beat(&dir, OWN_PID, None, 0, &["claude:"]);
        assert!(elsewhere(&dir, OWN_PID, NOW, &started, &exists).is_empty());
        assert!(mine.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn publishing_writes_only_plain_login_keys_and_forget_removes_the_file() {
        let dir = scratch("publish");
        publish(
            &dir,
            vec![
                "codex:work".into(),
                "claude:".into(),
                "claude:".into(),
                "../../x".into(),
                "token with spaces:y".into(),
            ],
            NOW,
        )
        .unwrap();
        let path = file_for(&dir, std::process::id());
        let written: Beat = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(written.logins, vec!["claude:", "codex:work"]);
        assert_eq!(written.at, NOW);
        assert!(running(Some(&dir), NOW).contains("codex:work"));
        forget(&dir);
        assert!(!path.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn keys_match_the_frontend() {
        assert_eq!(key("claude", None), "claude:");
        assert_eq!(key("claude", Some("work")), "claude:work");
    }
}
