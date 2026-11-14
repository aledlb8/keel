//! Which usage warnings a paired phone has already been sent.
//!
//! The desktop raises each usage warning once per launch, and a toast that
//! comes back after a restart is cheap. Carried to a phone as a Telegram
//! notice, the same repeat is spam — and a dev build running beside the
//! installed one would send everything twice. So the notices sent are kept in
//! `assistant-usage-notices.json`, beside the assistant's other state, by login
//! and window with the window's reset time, and each window's notice goes once.
//! Both Keels use the same config folder, so a lock file keeps the check and
//! the record together. Windows that are over are dropped as it goes.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub const FILE: &str = "assistant-usage-notices.json";
const LOCK: &str = "assistant-usage-notices.lock";
/// A lock left by a crash stops counting after this long.
const LOCK_STALE: Duration = Duration::from_secs(10);

/// Which window of which login a notice is about (`NoticeWindow` in
/// src/lib/usageAlerts.ts).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeWindow {
    /// The login's `usageKey`: agent id and account id.
    pub login: String,
    /// The window's label: "5h", "wk", a model's name.
    pub window: String,
    #[serde(default)]
    pub resets_at: Option<u64>,
    #[serde(default)]
    pub window_minutes: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sent {
    #[serde(default)]
    resets_at: Option<u64>,
    #[serde(default)]
    window_minutes: u32,
    sent_at: u64,
}

type Ledger = HashMap<String, Sent>;

fn window_ms(minutes: u32) -> u64 {
    u64::from(minutes.max(1)) * 60_000
}

/// The window a notice was sent for has ended. Without a reset time, a
/// window's length after sending is as long as it can have lasted.
fn over(sent: &Sent, now: u64) -> bool {
    match sent.resets_at {
        Some(at) => at <= now,
        None => sent.sent_at.saturating_add(window_ms(sent.window_minutes)) <= now,
    }
}

/// Whether `notice` is about the window `sent` was. Reset times wobble a
/// little between polls; the next window's is a whole window away (as
/// `sameWindow` in src/lib/usageAlerts.ts).
fn same_window(sent: &Sent, notice: &NoticeWindow, now: u64) -> bool {
    if over(sent, now) {
        return false;
    }
    match (sent.resets_at, notice.resets_at) {
        (Some(was), Some(is)) => {
            let slack = (window_ms(notice.window_minutes) / 2).min(3_600_000);
            was.abs_diff(is) <= slack
        }
        _ => true,
    }
}

/// True, and recorded, when the phone has not had this window's notice yet.
fn first_for_window(ledger: &mut Ledger, notice: &NoticeWindow, now: u64) -> bool {
    ledger.retain(|_, sent| !over(sent, now));
    let id = format!("{}|{}", notice.login, notice.window);
    if ledger
        .get(&id)
        .is_some_and(|sent| same_window(sent, notice, now))
    {
        return false;
    }
    ledger.insert(
        id,
        Sent {
            resets_at: notice.resets_at,
            window_minutes: notice.window_minutes,
            sent_at: now,
        },
    );
    true
}

/// Whether to send `notice`, recording it in `dir` if so — once per window of
/// each login, whichever launch or Keel raised it.
pub fn claim(dir: &Path, notice: &NoticeWindow, now: u64) -> bool {
    let _ = fs::create_dir_all(dir);
    let _lock = Lock::take(&dir.join(LOCK));
    let mut ledger: Ledger = crate::assistant_persist::load(dir, FILE);
    let first = first_for_window(&mut ledger, notice, now);
    if first {
        // Unrecorded, it may go again next launch; that beats not sending it.
        let _ = crate::assistant_persist::save(dir, FILE, &ledger);
    }
    first
}

/// Held while the ledger is read and written. Released when dropped.
struct Lock(Option<PathBuf>);

impl Lock {
    fn take(path: &Path) -> Self {
        for _ in 0..40 {
            if OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .is_ok()
            {
                return Self(Some(path.to_path_buf()));
            }
            let stale = fs::metadata(path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|at| at.elapsed().ok())
                .is_some_and(|age| age > LOCK_STALE);
            if stale {
                let _ = fs::remove_file(path);
                continue;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        // Held for a second by a Keel that is still going: carry on without
        // it rather than lose the warning.
        Self(None)
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    const HOUR: u64 = 3_600_000;
    const NOW: u64 = 1_794_700_800_000;

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "keel-notices-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn notice(login: &str, window: &str, resets_at: Option<u64>) -> NoticeWindow {
        NoticeWindow {
            login: login.into(),
            window: window.into(),
            resets_at,
            window_minutes: 300,
        }
    }

    #[test]
    fn each_window_of_each_login_is_sent_once_across_launches() {
        let dir = scratch("once");
        let five = notice("claude:work", "5h", Some(NOW + 2 * HOUR));
        assert!(claim(&dir, &five, NOW));
        // The next launch (or the other Keel) reads the same file.
        assert!(!claim(&dir, &five, NOW + 60_000));
        // Reset times wobble between polls; it is still that window.
        let wobbled = notice("claude:work", "5h", Some(NOW + 2 * HOUR + 40_000));
        assert!(!claim(&dir, &wobbled, NOW + 120_000));
        // Another window, another login: their own notices.
        assert!(claim(
            &dir,
            &notice("claude:work", "wk", Some(NOW + 50 * HOUR)),
            NOW
        ));
        assert!(claim(
            &dir,
            &notice("claude:", "5h", Some(NOW + 2 * HOUR)),
            NOW
        ));
        assert!(!dir.join(LOCK).exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_next_window_is_sent_again_and_old_ones_are_dropped() {
        let dir = scratch("next");
        let first = notice("codex:", "5h", Some(NOW + HOUR));
        assert!(claim(&dir, &first, NOW));
        let next = notice("codex:", "5h", Some(NOW + 6 * HOUR));
        assert!(claim(&dir, &next, NOW + 2 * HOUR));
        assert!(!claim(&dir, &next, NOW + 3 * HOUR));
        let ledger: Ledger = crate::assistant_persist::load(&dir, FILE);
        assert_eq!(ledger.len(), 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_window_without_a_reset_time_lasts_at_most_its_length() {
        let mut ledger = Ledger::new();
        let open = notice("grok:", "mo", None);
        assert!(first_for_window(&mut ledger, &open, NOW));
        assert!(!first_for_window(&mut ledger, &open, NOW + 4 * HOUR));
        assert!(first_for_window(&mut ledger, &open, NOW + 5 * HOUR));
    }

    #[test]
    fn a_lock_left_by_a_crash_does_not_hold_it_up() {
        let dir = scratch("stale");
        let lock = dir.join(LOCK);
        fs::write(&lock, "").unwrap();
        fs::File::options()
            .write(true)
            .open(&lock)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
        assert!(claim(&dir, &notice("claude:", "5h", Some(NOW + HOUR)), NOW));
        assert!(!lock.exists());
        fs::remove_dir_all(&dir).ok();
    }
}
