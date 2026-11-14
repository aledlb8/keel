//! Rolling copies of `keel.json`.
//!
//! Everything the owner has arranged lives in that one file, so a bad write, a
//! bad session or a file that will not parse must never be the end of it.
//! `backups/` beside it holds:
//!
//! - `keel-launch-1.json` … `-3`: the file each of the last three launches
//!   opened, newest first. Taken once per process at the first good load, and
//!   skipped when it is byte-for-byte the newest one already, so restarts that
//!   change nothing do not push older copies out.
//! - `keel-day-YYYY-MM-DD.json`: the file as it stood just before the first
//!   save of each (UTC) day. Never overwritten. The last seven days are kept,
//!   and pruning always leaves the newest day an earlier launch wrote, so one
//!   long bad session cannot roll every day forward.
//! - `keel-replaced-<ms>.json`: the layout on disk when a restore or "Start
//!   empty" replaced it, unless a backup already holds it byte for byte. The
//!   last three are kept, and so is the one holding the layout a launch
//!   replaced first — what the owner had before trying backups.
//!
//! A `keel.json` that will not load is moved aside, next to it, as
//! `keel.json.broken-<secs>`. The newest three stay, for up to thirty days.
//!
//! Each copy keeps the modified time of the file it came from, so its date is
//! when that layout was last saved rather than when it was copied. Nothing
//! here runs on the normal save path except a date comparison; the one copy a
//! day costs a read and a write.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

const FOLDER: &str = "backups";
const LAUNCH_PREFIX: &str = "keel-launch-";
const DAY_PREFIX: &str = "keel-day-";
const REPLACED_PREFIX: &str = "keel-replaced-";
const BROKEN_PREFIX: &str = "keel.json.broken-";
const KEEP_LAUNCHES: usize = 3;
const KEEP_DAYS: usize = 7;
const KEEP_REPLACED: usize = 3;
const KEEP_BROKEN: usize = 3;
const BROKEN_MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Launch,
    Day,
    Replaced,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub name: String,
    pub kind: Kind,
    /// When the layout in it was last saved, in ms since the epoch.
    pub saved_at: u64,
    pub projects: usize,
}

/// What [`copy_day`] did.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DayCopy {
    /// Today already has its copy.
    Exists,
    Written,
    /// There is no readable file to copy yet.
    NoSource,
}

pub(crate) fn folder(config: &Path) -> PathBuf {
    config.join(FOLDER)
}

fn launch_name(n: usize) -> String {
    format!("{LAUNCH_PREFIX}{n}.json")
}

pub(crate) fn day_name(day: &str) -> String {
    format!("{DAY_PREFIX}{day}.json")
}

fn is_day(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes.iter().enumerate().all(|(i, byte)| {
            if i == 4 || i == 7 {
                *byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        })
}

fn all_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// Which kind of backup a file name is, if it is one. Anything else — a
/// temporary file, a path with separators — is not ours to list or restore.
pub(crate) fn kind_of(name: &str) -> Option<Kind> {
    let stem = name.strip_suffix(".json")?;
    if let Some(rest) = stem.strip_prefix(LAUNCH_PREFIX) {
        let n: usize = rest.parse().ok().filter(|_| all_digits(rest))?;
        return (1..=KEEP_LAUNCHES).contains(&n).then_some(Kind::Launch);
    }
    if let Some(rest) = stem.strip_prefix(DAY_PREFIX) {
        return is_day(rest).then_some(Kind::Day);
    }
    if let Some(rest) = stem.strip_prefix(REPLACED_PREFIX) {
        return all_digits(rest).then_some(Kind::Replaced);
    }
    None
}

fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The UTC calendar day of a moment, as `YYYY-MM-DD`.
pub(crate) fn day_of(time: SystemTime) -> String {
    let secs = time
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    match time::OffsetDateTime::from_unix_timestamp(secs) {
        Ok(stamp) => {
            let date = stamp.date();
            format!(
                "{:04}-{:02}-{:02}",
                date.year(),
                u8::from(date.month()),
                date.day()
            )
        }
        Err(_) => "1970-01-01".into(),
    }
}

fn readable(bytes: &[u8]) -> bool {
    serde_json::from_slice::<serde::de::IgnoredAny>(bytes).is_ok()
}

/// Write a copy beside its final name, then rename it into place, so a copy is
/// either whole or absent. `saved` becomes its modified time.
fn write_copy(path: &Path, bytes: &[u8], saved: Option<SystemTime>) -> io::Result<()> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temp = path.with_file_name(format!(".{name}.{}.{stamp}.tmp", std::process::id()));
    let result = (|| {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut out = opts.open(&temp)?;
        out.write_all(bytes)?;
        out.sync_all()?;
        if let Some(saved) = saved {
            out.set_modified(saved)?;
        }
        drop(out);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn names_in(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn remove_all(dir: &Path, names: &[String]) {
    for name in names {
        let _ = fs::remove_file(dir.join(name));
    }
}

/// Keep the file this launch opened as `keel-launch-1.json`, moving the older
/// ones down a place. Returns false when it was already the newest copy.
pub(crate) fn rotate_launches(dir: &Path, bytes: &[u8], saved: SystemTime) -> io::Result<bool> {
    fs::create_dir_all(dir)?;
    let newest = dir.join(launch_name(1));
    if fs::read(&newest).is_ok_and(|old| old == bytes) {
        return Ok(false);
    }
    for n in (1..KEEP_LAUNCHES).rev() {
        let from = dir.join(launch_name(n));
        if from.is_file() {
            fs::rename(&from, dir.join(launch_name(n + 1)))?;
        }
    }
    write_copy(&newest, bytes, Some(saved))?;
    Ok(true)
}

/// Copy `source` into `day`'s backup, unless that day already has one or the
/// source is missing or unreadable.
pub(crate) fn copy_day(dir: &Path, day: &str, source: &Path) -> io::Result<DayCopy> {
    let target = dir.join(day_name(day));
    if target.is_file() {
        return Ok(DayCopy::Exists);
    }
    let Ok(bytes) = fs::read(source) else {
        return Ok(DayCopy::NoSource);
    };
    if !readable(&bytes) {
        return Ok(DayCopy::NoSource);
    }
    let saved = fs::metadata(source).and_then(|meta| meta.modified()).ok();
    fs::create_dir_all(dir)?;
    write_copy(&target, &bytes, saved)?;
    Ok(DayCopy::Written)
}

/// Day backups to delete: all but the newest `keep`, except that the newest
/// one written before this launch (`ours` are the ones it wrote) always stays,
/// and so does `today`'s, the one just written.
///
/// A day after `today` was written while the clock ran ahead. Taken as the
/// newest, a few of those would get each real day's copy pruned the moment it
/// was written; so they rank below every real day, and go first.
pub(crate) fn days_to_prune(
    names: &[String],
    ours: &[String],
    keep: usize,
    today: &str,
) -> Vec<String> {
    let today_name = day_name(today);
    let mut days: Vec<&String> = names
        .iter()
        .filter(|name| kind_of(name) == Some(Kind::Day))
        .collect();
    // ISO dates sort as text; real days first, newest first, then the future.
    days.sort_by(|a, b| {
        let ahead = |name: &String| name.as_str() > today_name.as_str();
        ahead(a).cmp(&ahead(b)).then_with(|| b.cmp(a))
    });
    let mut kept: HashSet<&String> = days.iter().take(keep).copied().collect();
    if let Some(name) = days.iter().find(|name| name.as_str() == today_name) {
        kept.insert(name);
    }
    let earlier = |name: &String| !ours.contains(name);
    if !kept.iter().any(|name| earlier(name)) {
        if let Some(name) = days.iter().find(|name| earlier(name)) {
            kept.insert(name);
        }
    }
    days.into_iter()
        .filter(|name| !kept.contains(name))
        .cloned()
        .collect()
}

pub(crate) fn prune_days(dir: &Path, ours: &[String], today: &str) {
    remove_all(dir, &days_to_prune(&names_in(dir), ours, KEEP_DAYS, today));
}

fn replaced_stamp(name: &str) -> Option<u64> {
    if kind_of(name) != Some(Kind::Replaced) {
        return None;
    }
    name.strip_prefix(REPLACED_PREFIX)?
        .strip_suffix(".json")?
        .parse()
        .ok()
}

/// Replaced-layout backups to delete: all but the newest `keep`, and never
/// one named in `spare`.
pub(crate) fn replaced_to_prune(names: &[String], keep: usize, spare: &[&str]) -> Vec<String> {
    let mut found: Vec<(u64, &String)> = names
        .iter()
        .filter_map(|name| Some((replaced_stamp(name)?, name)))
        .collect();
    found.sort_by_key(|(stamp, _)| std::cmp::Reverse(*stamp));
    found
        .into_iter()
        .skip(keep)
        .filter(|(_, name)| !spare.contains(&name.as_str()))
        .map(|(_, name)| name.clone())
        .collect()
}

/// A backup in `dir` holding exactly `bytes`, if there is one of a kind
/// `wanted` accepts.
fn holding(dir: &Path, bytes: &[u8], wanted: impl Fn(Kind) -> bool) -> Option<String> {
    let mut names: Vec<String> = names_in(dir)
        .into_iter()
        .filter(|name| kind_of(name).is_some_and(&wanted))
        .collect();
    names.sort();
    names.into_iter().find(|name| {
        let path = dir.join(name);
        fs::metadata(&path).is_ok_and(|meta| meta.len() == bytes.len() as u64)
            && fs::read(&path).is_ok_and(|held| held == bytes)
    })
}

/// Where a layout that was about to be replaced is kept.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Kept {
    pub name: String,
    /// A new copy was written; false when a backup already held it.
    pub written: bool,
}

/// Keep a layout that is about to be replaced.
///
/// Trying several backups in a row, each restore replaces a layout that is
/// usually a backup already, and copying it again would push the copy of the
/// layout the owner actually had out of the last three. So a layout some
/// backup already holds byte for byte is not copied again. `first` is the
/// backup holding the layout this process replaced first, if it has replaced
/// one: that one is never pruned. Until then only replaced copies count as
/// holding it — launch copies move along at every launch, and the layout from
/// before the first restore must outlast a few restarts.
pub(crate) fn keep_replaced(
    dir: &Path,
    bytes: &[u8],
    saved: SystemTime,
    first: Option<&str>,
) -> io::Result<Kept> {
    fs::create_dir_all(dir)?;
    let held = holding(dir, bytes, |kind| first.is_some() || kind == Kind::Replaced);
    if let Some(name) = held {
        return Ok(Kept {
            name,
            written: false,
        });
    }
    // Its stamp orders the copies for pruning, so it is always the newest:
    // after the clock was set back, copies stamped in the future would
    // otherwise outrank it and push it out next time.
    let newest = names_in(dir)
        .iter()
        .filter_map(|name| replaced_stamp(name))
        .max();
    let mut stamp = millis(SystemTime::now()).max(newest.map_or(0, |at| at.saturating_add(1)));
    let mut name = format!("{REPLACED_PREFIX}{stamp}.json");
    while dir.join(&name).exists() {
        stamp += 1;
        name = format!("{REPLACED_PREFIX}{stamp}.json");
    }
    write_copy(&dir.join(&name), bytes, Some(saved))?;
    let spare: Vec<&str> = [Some(name.as_str()), first].into_iter().flatten().collect();
    remove_all(
        dir,
        &replaced_to_prune(&names_in(dir), KEEP_REPLACED, &spare),
    );
    Ok(Kept {
        name,
        written: true,
    })
}

fn project_count(value: &Value) -> usize {
    value
        .get("projects")
        .and_then(Value::as_array)
        .map_or(0, Vec::len)
}

fn digest(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn kind_rank(kind: Kind) -> u8 {
    match kind {
        Kind::Launch => 0,
        Kind::Day => 1,
        Kind::Replaced => 2,
    }
}

/// Every readable backup, newest first. Copies with the same contents (the
/// day's copy is often the launch's) are listed once.
pub(crate) fn list(dir: &Path) -> Vec<BackupInfo> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(kind) = kind_of(&name) else {
            continue;
        };
        let Ok(bytes) = fs::read(entry.path()) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let saved_at = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .map(millis)
            .unwrap_or(0);
        let info = BackupInfo {
            name,
            kind,
            saved_at,
            projects: project_count(&value),
        };
        found.push((info, digest(&bytes)));
    }
    found.sort_by(|a, b| {
        b.0.saved_at
            .cmp(&a.0.saved_at)
            .then_with(|| kind_rank(a.0.kind).cmp(&kind_rank(b.0.kind)))
            .then_with(|| a.0.name.cmp(&b.0.name))
    });
    let mut seen = HashSet::new();
    found
        .into_iter()
        .filter(|(_, digest)| seen.insert(*digest))
        .map(|(info, _)| info)
        .collect()
}

fn broken_stamp(name: &str) -> Option<u64> {
    let rest = name.strip_prefix(BROKEN_PREFIX)?;
    if !all_digits(rest) {
        return None;
    }
    rest.parse().ok()
}

/// The newest `keel.json.broken-*` in the config folder.
pub(crate) fn newest_broken(config: &Path) -> Option<String> {
    names_in(config)
        .into_iter()
        .filter_map(|name| Some((broken_stamp(&name)?, name)))
        .max_by_key(|(stamp, _)| *stamp)
        .map(|(_, name)| name)
}

/// Broken files to delete: those beyond the newest `keep`, and those moved
/// aside more than `max_age_secs` ago — never `spare`, the one just moved.
/// Keel cannot read them; they stay a while for anyone who wants to look
/// inside, and nothing else ever removes them.
pub(crate) fn broken_to_prune(
    names: &[String],
    keep: usize,
    max_age_secs: u64,
    now_secs: u64,
    spare: Option<&str>,
) -> Vec<String> {
    let mut found: Vec<(u64, &String)> = names
        .iter()
        .filter_map(|name| Some((broken_stamp(name)?, name)))
        .collect();
    found.sort_by_key(|(stamp, _)| std::cmp::Reverse(*stamp));
    found
        .into_iter()
        .enumerate()
        .filter(|(index, (stamp, name))| {
            (*index >= keep || now_secs.saturating_sub(*stamp) > max_age_secs)
                && Some(name.as_str()) != spare
        })
        .map(|(_, (_, name))| name.clone())
        .collect()
}

pub(crate) fn prune_broken(config: &Path, spare: Option<&str>) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let names = names_in(config);
    remove_all(
        config,
        &broken_to_prune(&names, KEEP_BROKEN, BROKEN_MAX_AGE_SECS, now, spare),
    );
}

/// There was a layout here before: a backup, or a file that was moved aside.
/// A missing `keel.json` then means something went wrong, not a first launch.
pub(crate) fn has_history(config: &Path) -> bool {
    newest_broken(config).is_some()
        || names_in(&folder(config))
            .iter()
            .any(|name| kind_of(name).is_some())
}

/// The name a file that would not load is moved aside to.
pub(crate) fn broken_name(stamp: u64) -> String {
    format!("{BROKEN_PREFIX}{stamp}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::time::Duration;

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "keel-backups-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn strings(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs)
    }

    #[test]
    fn only_our_names_are_backups() {
        assert_eq!(kind_of("keel-launch-1.json"), Some(Kind::Launch));
        assert_eq!(kind_of("keel-launch-3.json"), Some(Kind::Launch));
        assert_eq!(kind_of("keel-day-2026-11-14.json"), Some(Kind::Day));
        assert_eq!(
            kind_of("keel-replaced-1731590000000.json"),
            Some(Kind::Replaced)
        );
        for name in [
            "keel-launch-0.json",
            "keel-launch-9.json",
            "keel-launch-+1.json",
            "keel-day-2026-1-14.json",
            "keel-day-2026/11/14.json",
            "keel-replaced-.json",
            "keel-replaced-12.json.tmp",
            "../keel.json",
            "keel-day-..\\..\\x.json",
            "keel.json",
        ] {
            assert_eq!(kind_of(name), None, "{name}");
        }
    }

    #[test]
    fn days_are_utc_calendar_dates() {
        assert_eq!(day_of(at(0)), "1970-01-01");
        // 2026-11-14T23:59:59Z, then a second later.
        assert_eq!(day_of(at(1_794_700_799)), "2026-11-14");
        assert_eq!(day_of(at(1_794_700_800)), "2026-11-15");
    }

    #[test]
    fn launches_rotate_and_skip_an_unchanged_file() {
        let dir = scratch("launch");
        assert!(rotate_launches(&dir, b"{\"n\":1}", at(1_000)).unwrap());
        // Reopening the same file does not push anything out.
        assert!(!rotate_launches(&dir, b"{\"n\":1}", at(1_000)).unwrap());
        assert!(rotate_launches(&dir, b"{\"n\":2}", at(2_000)).unwrap());
        assert!(rotate_launches(&dir, b"{\"n\":3}", at(3_000)).unwrap());
        assert!(rotate_launches(&dir, b"{\"n\":4}", at(4_000)).unwrap());
        assert_eq!(
            fs::read(dir.join("keel-launch-1.json")).unwrap(),
            b"{\"n\":4}"
        );
        assert_eq!(
            fs::read(dir.join("keel-launch-2.json")).unwrap(),
            b"{\"n\":3}"
        );
        assert_eq!(
            fs::read(dir.join("keel-launch-3.json")).unwrap(),
            b"{\"n\":2}"
        );
        assert!(!dir.join("keel-launch-4.json").exists());
        // Each copy is dated by when its layout was saved, not when it was copied.
        let saved = fs::metadata(dir.join("keel-launch-2.json"))
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(millis(saved) / 1000, 3_000);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_day_is_copied_once_and_never_overwritten() {
        let config = scratch("day");
        let dir = folder(&config);
        let file = config.join("keel.json");
        assert_eq!(
            copy_day(&dir, "2026-11-14", &file).unwrap(),
            DayCopy::NoSource
        );
        fs::write(&file, "not json").unwrap();
        assert_eq!(
            copy_day(&dir, "2026-11-14", &file).unwrap(),
            DayCopy::NoSource
        );
        fs::write(&file, "{\"projects\":[1,2]}").unwrap();
        assert_eq!(
            copy_day(&dir, "2026-11-14", &file).unwrap(),
            DayCopy::Written
        );
        fs::write(&file, "{\"projects\":[]}").unwrap();
        assert_eq!(
            copy_day(&dir, "2026-11-14", &file).unwrap(),
            DayCopy::Exists
        );
        assert_eq!(
            fs::read_to_string(dir.join("keel-day-2026-11-14.json")).unwrap(),
            "{\"projects\":[1,2]}"
        );
        assert!(names_in(&dir).iter().all(|name| !name.ends_with(".tmp")));
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn pruning_days_keeps_a_week() {
        let names = strings(&[
            "keel-day-2026-11-01.json",
            "keel-day-2026-11-02.json",
            "keel-day-2026-11-03.json",
            "keel-day-2026-11-04.json",
            "keel-day-2026-11-05.json",
            "keel-day-2026-11-06.json",
            "keel-day-2026-11-07.json",
            "keel-day-2026-11-08.json",
            "keel-launch-1.json",
            "notes.txt",
        ]);
        assert_eq!(
            days_to_prune(&names, &[], 7, "2026-11-08"),
            strings(&["keel-day-2026-11-01.json"])
        );
    }

    #[test]
    fn days_written_while_the_clock_ran_ahead_never_push_today_out() {
        // A week of copies dated in December, then the clock was put right.
        let mut names: Vec<String> = (1..=7)
            .map(|day| format!("keel-day-2026-12-{day:02}.json"))
            .collect();
        names.push("keel-day-2026-11-13.json".into());
        names.push("keel-day-2026-11-14.json".into());
        let ours = strings(&["keel-day-2026-11-14.json"]);
        let pruned = days_to_prune(&names, &ours, 7, "2026-11-14");
        assert!(!pruned.contains(&"keel-day-2026-11-14.json".to_string()));
        assert!(!pruned.contains(&"keel-day-2026-11-13.json".to_string()));
        // The suspect future copies go first, newest of them kept longest.
        assert_eq!(
            pruned,
            strings(&["keel-day-2026-12-02.json", "keel-day-2026-12-01.json"])
        );
    }

    #[test]
    fn a_new_day_copy_survives_pruning_on_disk() {
        let config = scratch("future-days");
        let dir = folder(&config);
        fs::create_dir_all(&dir).unwrap();
        for day in 1..=7 {
            fs::write(dir.join(format!("keel-day-2027-01-{day:02}.json")), "{}").unwrap();
        }
        let file = config.join("keel.json");
        fs::write(&file, "{\"projects\":[]}").unwrap();
        assert_eq!(
            copy_day(&dir, "2026-11-14", &file).unwrap(),
            DayCopy::Written
        );
        prune_days(&dir, &strings(&["keel-day-2026-11-14.json"]), "2026-11-14");
        assert!(dir.join("keel-day-2026-11-14.json").is_file());
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn one_long_session_cannot_roll_every_day_forward() {
        // Days 01–02 came from earlier launches; this launch has been open
        // (and perhaps wrong) since day 03 and wrote every day after it.
        let names: Vec<String> = (1..=12)
            .map(|day| format!("keel-day-2026-11-{day:02}.json"))
            .collect();
        let ours: Vec<String> = names[2..].to_vec();
        let pruned = days_to_prune(&names, &ours, 7, "2026-11-12");
        assert!(!pruned.contains(&"keel-day-2026-11-02.json".to_string()));
        assert!(pruned.contains(&"keel-day-2026-11-01.json".to_string()));
        assert!(pruned.contains(&"keel-day-2026-11-05.json".to_string()));
        assert_eq!(pruned.len(), 12 - 8);
    }

    #[test]
    fn replaced_keeps_the_newest_three_and_the_first() {
        let config = scratch("replaced");
        let dir = folder(&config);
        let mut names: Vec<String> = Vec::new();
        for n in 0..5 {
            let first = names.first().map(String::as_str);
            let kept = keep_replaced(
                &dir,
                format!("{{\"n\":{n}}}").as_bytes(),
                at(1_000 + n),
                first,
            )
            .unwrap();
            assert!(kept.written);
            names.push(kept.name);
        }
        let left: HashSet<String> = names_in(&dir).into_iter().collect();
        assert_eq!(left.len(), 4);
        assert!(left.contains(&names[0]));
        for name in &names[2..] {
            assert!(left.contains(name), "{name}");
        }
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn trying_backups_in_a_row_keeps_the_layout_from_before_the_first() {
        // Three launch copies to try, and the layout the owner actually had.
        let config = scratch("try-several");
        let dir = folder(&config);
        let file = config.join("keel.json");
        for n in 1..=3 {
            rotate_launches(&dir, format!("{{\"launch\":{n}}}").as_bytes(), at(n)).unwrap();
        }
        fs::write(&file, "{\"mine\":true}").unwrap();
        let mut first: Option<String> = None;
        let mut restore = |name: &str| {
            let bytes = fs::read(&file).unwrap();
            let kept = keep_replaced(&dir, &bytes, at(9), first.as_deref()).unwrap();
            first.get_or_insert(kept.name);
            fs::copy(dir.join(name), &file).unwrap();
        };
        // Each restore after the first replaces a layout a backup holds.
        for name in [
            "keel-launch-1.json",
            "keel-launch-2.json",
            "keel-launch-3.json",
            "keel-launch-1.json",
            "keel-launch-2.json",
        ] {
            restore(name);
        }
        let mine = first.expect("the first restore kept something");
        assert_eq!(
            fs::read_to_string(dir.join(&mine)).unwrap(),
            "{\"mine\":true}"
        );
        let replaced = names_in(&dir)
            .into_iter()
            .filter(|name| kind_of(name) == Some(Kind::Replaced))
            .count();
        assert_eq!(replaced, 1, "copies of backups that were already there");
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn a_replaced_copy_outranks_copies_stamped_in_the_future() {
        // Three copies stamped a day ahead, before the clock was put right.
        let config = scratch("future-replaced");
        let dir = folder(&config);
        fs::create_dir_all(&dir).unwrap();
        let ahead = millis(SystemTime::now()) + 86_400_000;
        for n in 0..3 {
            fs::write(
                dir.join(format!("{REPLACED_PREFIX}{}.json", ahead + n)),
                format!("{{\"ahead\":{n}}}"),
            )
            .unwrap();
        }
        let first = keep_replaced(&dir, b"{\"now\":1}", at(1), None).unwrap();
        assert!(dir.join(&first.name).is_file(), "kept, as the toast says");
        assert!(replaced_stamp(&first.name).unwrap() > ahead + 2);
        // The next one does not push it out either: it is among the newest.
        let next = keep_replaced(&dir, b"{\"now\":2}", at(2), Some(&first.name)).unwrap();
        assert!(dir.join(&next.name).is_file());
        assert!(dir.join(&first.name).is_file());
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn the_first_replaced_layout_is_never_pruned() {
        let config = scratch("first-kept");
        let dir = folder(&config);
        let first = keep_replaced(&dir, b"{\"mine\":true}", at(1), None)
            .unwrap()
            .name;
        // "Start empty", edits, restores: plenty of new layouts replaced since.
        for n in 0..6 {
            keep_replaced(
                &dir,
                format!("{{\"edit\":{n}}}").as_bytes(),
                at(2),
                Some(&first),
            )
            .unwrap();
        }
        assert!(dir.join(&first).is_file());
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn the_first_replaced_layout_is_copied_even_when_a_launch_copy_holds_it() {
        // Launch copies move along at every launch; the replaced copy stays.
        let config = scratch("first-launch");
        let dir = folder(&config);
        rotate_launches(&dir, b"{\"mine\":true}", at(1)).unwrap();
        let kept = keep_replaced(&dir, b"{\"mine\":true}", at(1), None).unwrap();
        assert!(kept.written);
        assert_eq!(kind_of(&kept.name), Some(Kind::Replaced));
        // Later, a layout a launch copy holds is not copied again.
        let again = keep_replaced(&dir, b"{\"mine\":true}", at(1), Some(&kept.name)).unwrap();
        assert!(!again.written);
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn list_counts_projects_newest_first_without_duplicates() {
        let config = scratch("list");
        let dir = folder(&config);
        let older = "{\"projects\":[{},{}]}";
        let newer = "{\"projects\":[{},{},{}]}";
        rotate_launches(&dir, older.as_bytes(), at(1_000)).unwrap();
        rotate_launches(&dir, newer.as_bytes(), at(2_000)).unwrap();
        let file = config.join("keel.json");
        fs::write(&file, newer).unwrap();
        File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(at(2_000))
            .unwrap();
        copy_day(&dir, "2026-11-14", &file).unwrap();
        fs::write(dir.join("keel-day-2026-11-13.json"), "broken").unwrap();
        fs::write(dir.join("keel.123.tmp"), newer).unwrap();
        let listed = list(&dir);
        let summary: Vec<(String, usize)> = listed
            .iter()
            .map(|info| (info.name.clone(), info.projects))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("keel-launch-1.json".to_string(), 3),
                ("keel-launch-2.json".to_string(), 2),
            ]
        );
        assert_eq!(listed[0].saved_at, 2_000_000);
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn broken_files_are_kept_a_while_then_pruned() {
        const DAY: u64 = 24 * 60 * 60;
        let now = 1_794_700_800;
        let names: Vec<String> = [now, now - DAY, now - 2 * DAY, now - 3 * DAY, now - 40 * DAY]
            .iter()
            .map(|stamp| broken_name(*stamp))
            .chain(["keel.json".to_string(), "keel-launch-1.json".to_string()])
            .collect();
        assert_eq!(
            broken_to_prune(&names, 3, 30 * DAY, now, None),
            vec![broken_name(now - 3 * DAY), broken_name(now - 40 * DAY)]
        );
        // Old, but the only one and just moved aside: it stays.
        let one = vec![broken_name(now - 40 * DAY)];
        assert!(broken_to_prune(&one, 3, 30 * DAY, now, Some(&one[0])).is_empty());
        assert_eq!(broken_to_prune(&one, 3, 30 * DAY, now, None), one);
    }

    #[test]
    fn pruning_broken_files_leaves_everything_else() {
        let config = scratch("prune-broken");
        for stamp in [1, 2, 3, 4] {
            fs::write(config.join(broken_name(stamp)), "x").unwrap();
        }
        fs::write(config.join("keel.json"), "{}").unwrap();
        prune_broken(&config, Some(&broken_name(1)));
        let mut left = names_in(&config);
        left.sort();
        assert_eq!(left, vec!["keel.json".to_string(), broken_name(1)]);
        fs::remove_dir_all(&config).ok();
    }

    #[test]
    fn history_is_a_backup_or_a_file_moved_aside() {
        let config = scratch("history");
        assert!(!has_history(&config));
        fs::write(config.join("keel.json.broken-17"), "x").unwrap();
        fs::write(config.join("keel.json.broken-9"), "x").unwrap();
        assert!(has_history(&config));
        assert_eq!(
            newest_broken(&config).as_deref(),
            Some("keel.json.broken-17")
        );
        fs::write(config.join("keel.json.broken-99.tmp"), "x").unwrap();
        assert_eq!(
            newest_broken(&config).as_deref(),
            Some("keel.json.broken-17")
        );
        let other = scratch("history-backup");
        rotate_launches(&folder(&other), b"{}", at(1)).unwrap();
        assert!(has_history(&other));
        fs::remove_dir_all(&config).ok();
        fs::remove_dir_all(&other).ok();
    }
}
