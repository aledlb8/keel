//! Persistence.
//!
//! Projects, workspaces, layouts and saved setups live in one JSON file under the
//! app config directory. The *shape* of that document is owned by the frontend —
//! Rust deliberately treats it as an opaque blob so the schema can move without a
//! matching Rust change. Rolling copies of it live beside it (see `backups`).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::backups;

const MAX_STATE_BYTES: u64 = 8 * 1024 * 1024;
const STATE_FILE: &str = "keel.json";

/// Loads, saves, restores and resets all touch keel.json; one at a time.
static FILE_LOCK: Mutex<()> = Mutex::new(());
/// The file this process moved aside because it would not load.
static BROKEN: Mutex<Option<String>> = Mutex::new(None);
/// Why the last load failed, for the recovery panel.
static LOAD_ERROR: Mutex<Option<String>> = Mutex::new(None);
/// The launch copy is taken once per process, at its first good load.
static LAUNCH_COPIED: AtomicBool = AtomicBool::new(false);
/// The day this process has already made sure has a backup.
static DAY_CHECKED: Mutex<Option<String>> = Mutex::new(None);
/// Day backups this process wrote. Pruning never lets them push out every
/// day an earlier launch wrote.
static DAYS_WRITTEN: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// The backup holding the first layout this process replaced — what the owner
/// had before trying backups. It is never pruned.
static FIRST_REPLACED: Mutex<Option<String>> = Mutex::new(None);

fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|err| format!("no config directory: {err}"))?;
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir)
}

fn state_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join(STATE_FILE))
}

/// Move a file that will not load out of the way, so nothing saves over it.
/// Returns the name it now has.
fn quarantine_corrupt(file: &Path) -> Option<String> {
    let mut stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Never rename over an earlier broken file.
    while file.with_file_name(backups::broken_name(stamp)).exists() {
        stamp += 1;
    }
    let name = backups::broken_name(stamp);
    fs::rename(file, file.with_file_name(&name)).ok()?;
    *guard(&BROKEN) = Some(name.clone());
    if let Some(config) = file.parent() {
        backups::prune_broken(config, Some(&name));
    }
    Some(name)
}

/// What a load says when the file was there but could not be used; it has
/// been moved aside.
const UNREADABLE: &str = "Saved layout could not be read.";
const TOO_LARGE: &str = "Saved layout is too large.";

/// The moved-aside file the recovery panel and a restore may name: the one
/// this process moved, or — when this load found the file unreadable and it
/// is gone — the newest. Never an old broken file left from some other day
/// just because keel.json is missing now.
fn broken_to_name(
    moved: Option<String>,
    present: bool,
    error: Option<&str>,
    newest: impl FnOnce() -> Option<String>,
) -> Option<String> {
    if moved.is_some() {
        return moved;
    }
    let unreadable = matches!(error, Some(UNREADABLE | TOO_LARGE));
    if !present && unreadable {
        newest()
    } else {
        None
    }
}

fn unique_temp(file: &Path) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    file.with_file_name(format!("keel.{}.{stamp}.json.tmp", std::process::id()))
}

/// Whether `name` is one of `write_atomic`'s temporary files,
/// `keel.<pid>.<nanos>.json.tmp`. A crash between writing one and renaming it
/// leaves it behind, holding whatever was being written.
pub(crate) fn is_temp_name(name: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let Some(middle) = name
        .strip_prefix("keel.")
        .and_then(|rest| rest.strip_suffix(".json.tmp"))
    else {
        return false;
    };
    matches!(middle.split_once('.'), Some((pid, stamp)) if digits(pid) && digits(stamp))
}

pub(crate) fn write_atomic(file: &Path, text: &str) -> Result<(), String> {
    let temp = unique_temp(file);
    {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut out = opts.open(&temp).map_err(|err| err.to_string())?;
        out.write_all(text.as_bytes()).map_err(|err| {
            let _ = fs::remove_file(&temp);
            err.to_string()
        })?;
        out.sync_all().map_err(|err| {
            let _ = fs::remove_file(&temp);
            err.to_string()
        })?;
    }
    fs::rename(&temp, file).map_err(|err| {
        let _ = fs::remove_file(&temp);
        err.to_string()
    })
}

#[derive(Debug)]
struct Loaded {
    value: Value,
    bytes: Vec<u8>,
    saved: Option<SystemTime>,
}

/// `Ok(None)` only for a first launch. A missing file where there has been a
/// layout before is an error, so a retry can never quietly come back empty
/// and save an empty workspace over the backups' last word.
fn load_from_disk(file: &Path) -> Result<Option<Loaded>, String> {
    if !file.is_file() {
        if file.parent().is_some_and(backups::has_history) {
            return Err("keel.json is missing.".into());
        }
        return Ok(None);
    }
    let meta = fs::metadata(file).map_err(|err| err.to_string())?;
    if meta.len() > MAX_STATE_BYTES {
        quarantine_corrupt(file);
        return Err(TOO_LARGE.into());
    }
    let bytes = fs::read(file).map_err(|err| err.to_string())?;
    match serde_json::from_slice(&bytes) {
        Ok(value) => Ok(Some(Loaded {
            value,
            bytes,
            saved: meta.modified().ok(),
        })),
        Err(_) => {
            quarantine_corrupt(file);
            Err(UNREADABLE.into())
        }
    }
}

#[tauri::command]
pub async fn state_load(app: AppHandle) -> Result<Option<Value>, String> {
    crate::blocking::run(move || {
        let file = state_file(&app)?;
        let loaded = {
            let _lock = guard(&FILE_LOCK);
            load_from_disk(&file)
        };
        *guard(&LOAD_ERROR) = loaded.as_ref().err().cloned();
        let Some(Loaded {
            mut value,
            bytes,
            saved,
        }) = loaded?
        else {
            return Ok(None);
        };
        if !LAUNCH_COPIED.swap(true, Ordering::SeqCst) {
            if let Some(config) = file.parent() {
                let saved = saved.unwrap_or_else(SystemTime::now);
                let _ = backups::rotate_launches(&backups::folder(config), &bytes, saved);
                backups::prune_broken(config, guard(&BROKEN).clone().as_deref());
            }
        }
        crate::sessions::repair_imported_grok_panes(&mut value, |id, cwd, account| {
            crate::sessions::grok_session_exists(&app, id, cwd, account)
        });
        crate::roots::ingest_loaded_document(&value);
        Ok(Some(value))
    })
    .await
}

/// The first save of each day copies the file it is about to replace into
/// that day's backup. Every other save only compares a date.
fn back_up_day(file: &Path) {
    let day = backups::day_of(SystemTime::now());
    if guard(&DAY_CHECKED).as_deref() == Some(day.as_str()) {
        return;
    }
    let Some(config) = file.parent() else {
        return;
    };
    let dir = backups::folder(config);
    match backups::copy_day(&dir, &day, file) {
        Ok(backups::DayCopy::Written) => {
            let mut ours = guard(&DAYS_WRITTEN);
            ours.push(backups::day_name(&day));
            backups::prune_days(&dir, &ours, &day);
        }
        Ok(backups::DayCopy::Exists) => {}
        // Nothing readable to copy yet: the next save tries again.
        Ok(backups::DayCopy::NoSource) => return,
        // A backup must never hold up a save; try again tomorrow.
        Err(_) => {}
    }
    *guard(&DAY_CHECKED) = Some(day);
}

#[tauri::command]
pub async fn state_save(app: AppHandle, state: Value) -> Result<(), String> {
    crate::blocking::run(move || {
        let file = state_file(&app)?;
        let state = crate::roots::filter_persisted_state(state);
        let text = serde_json::to_string_pretty(&state).map_err(|err| err.to_string())?;
        if text.len() as u64 > MAX_STATE_BYTES {
            return Err("Layout is too large to save.".into());
        }
        let _lock = guard(&FILE_LOCK);
        back_up_day(&file);
        write_atomic(&file, &text)
    })
    .await
}

/// What happened to the layout a restore or "Start empty" replaced.
#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Replaced {
    /// The backup it was copied to.
    backup: Option<String>,
    /// Where a file that would not load was moved instead, or had been moved
    /// by this launch.
    broken: Option<String>,
}

/// Keep whatever is at `file` before it is replaced: a readable layout is
/// copied into the backups (or found there already), an unreadable one is
/// moved aside. Fails rather than let something be overwritten that could not
/// be kept. `moved` is the file this process already moved aside, if any;
/// `first` the backup holding the first layout it replaced, set by the first.
fn set_aside(
    file: &Path,
    moved: Option<String>,
    first: &mut Option<String>,
) -> Result<Replaced, String> {
    let config = file
        .parent()
        .ok_or_else(|| "no config directory".to_string())?;
    if !file.is_file() {
        // Only what this process moved aside: an old broken file in the
        // folder is not what this restore replaced.
        return Ok(Replaced {
            backup: None,
            broken: moved,
        });
    }
    let bytes = fs::read(file)
        .ok()
        .filter(|bytes| serde_json::from_slice::<serde::de::IgnoredAny>(bytes).is_ok());
    match bytes {
        Some(bytes) => {
            let saved = fs::metadata(file)
                .and_then(|meta| meta.modified())
                .unwrap_or_else(|_| SystemTime::now());
            let kept =
                backups::keep_replaced(&backups::folder(config), &bytes, saved, first.as_deref())
                    .map_err(|err| format!("Couldn't back up the current layout: {err}"))?;
            first.get_or_insert_with(|| kept.name.clone());
            Ok(Replaced {
                backup: Some(kept.name),
                broken: None,
            })
        }
        None => {
            let name = quarantine_corrupt(file)
                .ok_or_else(|| "Couldn't move the current keel.json aside.".to_string())?;
            Ok(Replaced {
                backup: None,
                broken: Some(name),
            })
        }
    }
}

/// Put a backup in place of keel.json, keeping the current file first.
fn restore_from(
    config: &Path,
    name: &str,
    moved: Option<String>,
    first: &mut Option<String>,
) -> Result<Replaced, String> {
    if backups::kind_of(name).is_none() {
        return Err("That isn't one of Keel's backups.".into());
    }
    let bytes = fs::read(backups::folder(config).join(name))
        .map_err(|_| "That backup is no longer there.".to_string())?;
    let text = String::from_utf8(bytes)
        .ok()
        .filter(|text| serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok())
        .ok_or_else(|| "That backup can't be read.".to_string())?;
    let file = config.join(STATE_FILE);
    let replaced = set_aside(&file, moved, first)?;
    write_atomic(&file, &text)?;
    Ok(replaced)
}

/// What the recovery panel and the backups dialog show.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateRecovery {
    /// The backups folder, to reveal.
    folder: String,
    /// keel.json is on disk now.
    present: bool,
    /// The file that was moved aside because it would not load.
    broken: Option<String>,
    /// Why the last load failed.
    error: Option<String>,
    backups: Vec<backups::BackupInfo>,
}

#[tauri::command]
pub async fn state_backups(app: AppHandle) -> Result<StateRecovery, String> {
    crate::blocking::run(move || {
        let config = config_dir(&app)?;
        let present = config.join(STATE_FILE).is_file();
        let error = guard(&LOAD_ERROR).clone();
        let broken = broken_to_name(guard(&BROKEN).clone(), present, error.as_deref(), || {
            backups::newest_broken(&config)
        });
        let folder = backups::folder(&config);
        Ok(StateRecovery {
            folder: folder.to_string_lossy().into_owned(),
            present,
            broken,
            error,
            backups: backups::list(&folder),
        })
    })
    .await
}

/// Replace keel.json with a backup. The frontend reloads afterwards.
#[tauri::command]
pub async fn state_restore(app: AppHandle, name: String) -> Result<Replaced, String> {
    crate::blocking::run(move || {
        let config = config_dir(&app)?;
        let _lock = guard(&FILE_LOCK);
        let moved = guard(&BROKEN).clone();
        let replaced = restore_from(&config, &name, moved, &mut guard(&FIRST_REPLACED))?;
        // The restored layout is a backup already; the reload that follows
        // must not rotate it into the launch copies and push one out.
        LAUNCH_COPIED.store(true, Ordering::SeqCst);
        Ok(replaced)
    })
    .await
}

/// Before "Start empty" saves an empty layout: keep what is there.
#[tauri::command]
pub async fn state_set_aside(app: AppHandle) -> Result<Replaced, String> {
    crate::blocking::run(move || {
        let file = state_file(&app)?;
        let _lock = guard(&FILE_LOCK);
        let moved = guard(&BROKEN).clone();
        set_aside(&file, moved, &mut guard(&FIRST_REPLACED))
    })
    .await
}

#[tauri::command]
pub async fn state_path(app: AppHandle) -> Result<String, String> {
    crate::blocking::run(move || Ok(state_file(&app)?.to_string_lossy().into_owned())).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
}

/// Immediate subdirectories of an open project, for picking a pane's working folder.
#[tauri::command]
pub async fn list_subdirectories(path: String) -> Result<Vec<DirEntry>, String> {
    crate::blocking::run(move || {
        let root = crate::roots::require_inside(&path)?;
        let mut entries: Vec<DirEntry> = fs::read_dir(&root)
            .map_err(|err| err.to_string())?
            .filter_map(Result::ok)
            .filter(|entry| entry.path().is_dir())
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || name == "node_modules" || name == "target" {
                    return None;
                }
                Some(DirEntry {
                    name,
                    path: entry.path().to_string_lossy().into_owned(),
                })
            })
            .collect();
        entries.sort_by_key(|entry| entry.name.to_lowercase());
        Ok(entries)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "keel-state-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_missing_file_is_a_first_launch_only_without_history() {
        let dir = scratch("missing");
        let file = dir.join("keel.json");
        assert!(load_from_disk(&file).unwrap().is_none());
        // Once there has been a layout, a missing file must not load as empty.
        backups::rotate_launches(
            &backups::folder(&dir),
            b"{\"projects\":[{}]}",
            SystemTime::now(),
        )
        .unwrap();
        let err = load_from_disk(&file).expect_err("missing with backups");
        assert!(err.contains("missing"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn retrying_after_a_corrupt_file_never_loads_empty() {
        let dir = scratch("retry");
        let file = dir.join("keel.json");
        fs::write(&file, "{\"projects\":[").unwrap();
        assert!(load_from_disk(&file).is_err());
        // The broken file was moved aside; the retry sees that, not a fresh start.
        assert!(load_from_disk(&file).is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn restore_keeps_the_current_layout_first() {
        let dir = scratch("restore");
        let file = dir.join("keel.json");
        let backups_dir = backups::folder(&dir);
        backups::rotate_launches(&backups_dir, b"{\"projects\":[1,2,3]}", SystemTime::now())
            .unwrap();
        fs::write(&file, "{\"projects\":[]}").unwrap();
        let mut first = None;
        let replaced = restore_from(&dir, "keel-launch-1.json", None, &mut first).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"projects\":[1,2,3]}");
        let kept = replaced.backup.expect("current layout kept");
        assert_eq!(
            fs::read_to_string(backups_dir.join(&kept)).unwrap(),
            "{\"projects\":[]}"
        );
        assert!(replaced.broken.is_none());
        assert_eq!(first.as_deref(), Some(kept.as_str()));
        // Restoring another: the layout replaced is a backup already, and
        // says so rather than taking another copy.
        let again = restore_from(&dir, "keel-launch-1.json", None, &mut first).unwrap();
        assert_eq!(again.backup.as_deref(), Some("keel-launch-1.json"));
        assert_eq!(first.as_deref(), Some(kept.as_str()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn restore_moves_an_unreadable_file_aside_and_refuses_strangers() {
        let dir = scratch("restore-broken");
        let file = dir.join("keel.json");
        backups::rotate_launches(
            &backups::folder(&dir),
            b"{\"projects\":[1]}",
            SystemTime::now(),
        )
        .unwrap();
        fs::write(&file, "garbage").unwrap();
        let replaced = restore_from(&dir, "keel-launch-1.json", None, &mut None).unwrap();
        let broken = replaced.broken.expect("moved aside");
        assert_eq!(fs::read_to_string(dir.join(&broken)).unwrap(), "garbage");
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"projects\":[1]}");
        for name in [
            "../keel.json",
            "keel.json",
            "keel-launch-1.json/../../x",
            "keel-launch-2.json",
        ] {
            assert!(restore_from(&dir, name, None, &mut None).is_err(), "{name}");
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"projects\":[1]}");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn set_aside_names_only_what_this_launch_moved() {
        let dir = scratch("aside");
        let file = dir.join("keel.json");
        // Left from weeks ago; keel.json is simply missing now.
        fs::write(dir.join("keel.json.broken-42"), "x").unwrap();
        assert_eq!(
            set_aside(&file, None, &mut None).unwrap(),
            Replaced {
                backup: None,
                broken: None,
            }
        );
        assert_eq!(
            set_aside(&file, Some("keel.json.broken-50".into()), &mut None)
                .unwrap()
                .broken
                .as_deref(),
            Some("keel.json.broken-50")
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_recovery_panel_blames_no_old_broken_file() {
        let old = || Some("keel.json.broken-1700000000".to_string());
        // keel.json is simply missing: the weeks-old file has nothing to do with it.
        assert_eq!(
            broken_to_name(None, false, Some("keel.json is missing."), old),
            None
        );
        // This launch moved it aside.
        assert_eq!(
            broken_to_name(
                Some("keel.json.broken-9".into()),
                false,
                Some(UNREADABLE),
                old
            )
            .as_deref(),
            Some("keel.json.broken-9")
        );
        // The load found it unreadable and it is gone.
        assert_eq!(broken_to_name(None, false, Some(UNREADABLE), old), old());
        assert_eq!(broken_to_name(None, false, Some(TOO_LARGE), old), old());
        // Still there: nothing was moved.
        assert_eq!(broken_to_name(None, true, Some(UNREADABLE), old), None);
    }

    #[test]
    fn moving_a_file_aside_prunes_old_broken_files() {
        let dir = scratch("quarantine-prune");
        let file = dir.join("keel.json");
        for stamp in [10, 11, 12, 13] {
            fs::write(dir.join(backups::broken_name(stamp)), "x").unwrap();
        }
        fs::write(&file, "not json").unwrap();
        let moved = quarantine_corrupt(&file).expect("moved aside");
        let left: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(left, vec![moved]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn oversized_and_corrupt_files_are_quarantined() {
        let dir = scratch("corrupt");
        let file = dir.join("keel.json");
        fs::write(&file, "not-json").unwrap();
        let err = load_from_disk(&file).expect_err("corrupt");
        assert!(err.to_lowercase().contains("could not be read"));
        assert!(!file.exists());
        let broken: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(broken
            .iter()
            .any(|name| name.starts_with("keel.json.broken-")));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn knows_its_own_temporary_files() {
        let temp = unique_temp(&PathBuf::from("auth.json"));
        assert!(is_temp_name(&temp.file_name().unwrap().to_string_lossy()));
        assert!(is_temp_name("keel.123.456.json.tmp"));
        for name in [
            "keel.json",
            "keel.json.tmp",
            "keel.123.json.tmp",
            "keel.1.2.3.json.tmp",
            "keel.a.2.json.tmp",
            "auth.json.tmp",
            ".keel-day-2026-11-14.json.1.2.tmp",
        ] {
            assert!(!is_temp_name(name), "{name}");
        }
    }

    #[test]
    fn atomic_write_round_trips() {
        let dir = scratch("write");
        let file = dir.join("keel.json");
        write_atomic(&file, "{\"ok\":true}").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"ok\":true}");
        fs::remove_dir_all(&dir).ok();
    }
}
