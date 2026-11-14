//! Files a terminal pane points at, and files it is handed.
//!
//! Agents print paths all day, and a pane turns the ones that exist into links.
//! `terminal_path_probe` is how the webview finds out which do. It answers
//! "is there a file here, what is it really called, and may the system opener
//! touch it" and nothing more — no contents — and it refuses to look anywhere
//! that looking would leak something: a network share (asking Windows about
//! `\\host\share` sends your credentials to `host`), a device name, a stream.
//!
//! People hand agents screenshots, and every agent CLI can read an image from a
//! path. The webview can give Rust a pasted or dropped image's bytes but never a
//! path, so `terminal_image_save` writes them to a folder Keel owns and returns
//! where. The folder is in the cache directory, not the roaming config one: the
//! files are throwaway, and old ones are cleared out at startup.

use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::paths::strip_verbatim;

/// Where the folders the system opener may touch are written down.
const CAPABILITY: &str = include_str!("../capabilities/default.json");
/// Paths per question. A row of output never needs more.
const MAX_PROBE: usize = 64;
const MAX_PATH_CHARS: usize = 1024;
/// A screenshot of a large monitor is a few megabytes; this is plenty.
const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const IMAGE_DIR: &str = "pasted-images";
const IMAGE_PREFIX: &str = "image-";
const IMAGE_EXTENSIONS: [&str; 4] = ["png", "jpg", "webp", "gif"];
/// Saved images are kept this long; an agent has read them by then.
const KEEP: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProbedPath {
    /// Absolute and canonical: the name the file really has.
    pub path: String,
    pub dir: bool,
    /// Inside the folders the system opener may open and reveal. Outside them
    /// and outside every project Keel can do nothing with the file, so the
    /// pane does not offer it as a link.
    pub openable: bool,
}

/// Which of `paths` exist. Each is absolute, or starts with `~`.
#[tauri::command]
pub async fn terminal_path_probe(
    app: AppHandle,
    paths: Vec<String>,
) -> Result<Vec<Option<ProbedPath>>, String> {
    check_count(&paths)?;
    let home = crate::pty::home_dir();
    // The folders do not move while Keel runs: built once.
    static SCOPE: OnceLock<Option<tauri::fs::Scope>> = OnceLock::new();
    let scope = SCOPE.get_or_init(|| opener_scope(&app));
    crate::blocking::run(move || {
        let openable = |path: &Path| scope.as_ref().is_some_and(|scope| scope.is_allowed(path));
        Ok(paths
            .iter()
            .map(|raw| probe(raw, home.as_deref(), &openable))
            .collect())
    })
    .await
}

fn check_count(paths: &[String]) -> Result<(), String> {
    if paths.len() > MAX_PROBE {
        return Err("Too many paths at once.".into());
    }
    Ok(())
}

/// `openable` is asked about the canonical name, the one the webview would
/// hand the opener.
fn probe(raw: &str, home: Option<&Path>, openable: &dyn Fn(&Path) -> bool) -> Option<ProbedPath> {
    let path = probe_target(raw, home)?;
    // Before anything that follows links: a local name can still lead to a
    // share, and `metadata` would go there.
    if reaches_network(&path) {
        return None;
    }
    let meta = fs::metadata(&path).ok()?;
    let canon = strip_verbatim(fs::canonicalize(&path).ok()?);
    if names_a_share(&canon.to_string_lossy()) {
        return None;
    }
    Some(ProbedPath {
        openable: openable(&canon),
        path: canon.to_string_lossy().into_owned(),
        dir: meta.is_dir(),
    })
}

/// The scope the opener checks `open_path` against, built the way it builds
/// it: from the same capability entries, by Tauri's own matcher. Reading the
/// capability rather than copying it means the two cannot drift apart.
fn opener_scope(app: &AppHandle) -> Option<tauri::fs::Scope> {
    let allow = opener_paths().iter().map(PathBuf::from).collect();
    tauri::fs::Scope::new(app, &tauri::utils::config::FsScope::AllowedPaths(allow)).ok()
}

/// The folders `opener:allow-open-path` allows, as written ("$HOME/**").
fn opener_paths() -> &'static [String] {
    static PATHS: OnceLock<Vec<String>> = OnceLock::new();
    PATHS.get_or_init(|| scope_paths(CAPABILITY, "opener:allow-open-path"))
}

/// The `allow` paths of one scoped permission in a capability file. Nothing
/// when it cannot be read, so nothing outside the projects is offered.
fn scope_paths(capability: &str, identifier: &str) -> Vec<String> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(capability) else {
        return Vec::new();
    };
    json["permissions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|permission| permission["identifier"] == identifier)
        .filter_map(|permission| permission["allow"].as_array())
        .flatten()
        .filter_map(|entry| entry["path"].as_str().map(str::to_owned))
        .collect()
}

/// `\\host\share`, `//host/share`, and the `\\?\` / `\\.\` device spellings.
fn names_a_share(path: &str) -> bool {
    let mut chars = path.chars();
    matches!(
        (chars.next(), chars.next()),
        (Some('\\' | '/'), Some('\\' | '/'))
    )
}

/// Symbolic links and junctions followed on the way to a path before giving up on it.
#[cfg(windows)]
const MAX_LINKS: u32 = 8;

/// Whether looking at `path` would touch the network, though it is not
/// spelled as a share: a mapped network drive (`Z:\notes.md`), or a symbolic
/// link or junction on the way that leads to one. Found out only with calls
/// that do not follow links — the drive's type, and each component's own
/// entry — so the share itself is never reached. A path that leads somewhere
/// these cannot tell (a volume GUID, too many links) counts as the network.
#[cfg(windows)]
fn reaches_network(path: &Path) -> bool {
    reaches_network_within(path, 0)
}

#[cfg(windows)]
fn reaches_network_within(path: &Path, links: u32) -> bool {
    use std::path::Prefix;

    if links > MAX_LINKS {
        return true;
    }
    let mut components = path.components();
    let root = match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                format!("{}:\\", char::from(letter))
            }
            _ => return true,
        },
        _ => return true,
    };
    if drive_is_remote(&root) {
        return true;
    }
    let rest: Vec<Component> = components.collect();
    let mut at = PathBuf::from(root);
    for (index, component) in rest.iter().enumerate() {
        match component {
            Component::Normal(name) => at.push(name),
            // Windows resolves `..` by the name, before following anything.
            Component::ParentDir => {
                at.pop();
                continue;
            }
            Component::RootDir | Component::CurDir => continue,
            Component::Prefix(_) => return true,
        }
        // Not there: nothing further along to reach, and `metadata` fails here too.
        let Ok(meta) = fs::symlink_metadata(&at) else {
            return false;
        };
        // Symbolic links and junctions alike.
        if meta.file_type().is_symlink() {
            let Ok(target) = fs::read_link(&at) else {
                return true;
            };
            let target = match at.parent() {
                Some(parent) if !target.is_absolute() => parent.join(target),
                _ => target,
            };
            let remaining: PathBuf = rest[index + 1..].iter().collect();
            return reaches_network_within(&target.join(remaining), links + 1);
        }
    }
    false
}

/// A drive letter that is not a local disk: a mapped share, or none at all.
#[cfg(windows)]
fn drive_is_remote(root: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::fileapi::GetDriveTypeW;
    use winapi::um::winbase::{DRIVE_NO_ROOT_DIR, DRIVE_REMOTE, DRIVE_UNKNOWN};

    let wide: Vec<u16> = OsStr::new(root).encode_wide().chain(Some(0)).collect();
    // SAFETY: `wide` is a NUL-terminated UTF-16 string that outlives the call.
    let kind = unsafe { GetDriveTypeW(wide.as_ptr()) };
    matches!(kind, DRIVE_REMOTE | DRIVE_UNKNOWN | DRIVE_NO_ROOT_DIR)
}

/// Elsewhere a share is mounted on purpose, and looking at it leaks nothing.
#[cfg(not(windows))]
fn reaches_network(_path: &Path) -> bool {
    false
}

/// The path to look at, or `None` when it is not one to look at.
fn probe_target(raw: &str, home: Option<&Path>) -> Option<PathBuf> {
    if raw.is_empty() || raw.chars().count() > MAX_PATH_CHARS || raw.chars().any(char::is_control) {
        return None;
    }
    if names_a_share(raw) {
        return None;
    }
    let path = match raw.strip_prefix('~') {
        Some(rest) => home?.join(rest.strip_prefix(['/', '\\'])?),
        None => PathBuf::from(raw),
    };
    if !path.is_absolute() {
        return None;
    }
    let refused = path.components().any(|component| match component {
        Component::Normal(name) => refused_name(name),
        _ => false,
    });
    (!refused).then_some(path)
}

/// Names that are not files: Windows devices (`NUL`, `COM1.txt`) and
/// alternate data streams (`notes.txt:hidden`).
#[cfg(windows)]
fn refused_name(name: &OsStr) -> bool {
    let name = name.to_string_lossy();
    if name.contains(':') {
        return true;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix)
            .is_some_and(|rest| rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit())
    };
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered("COM")
        || numbered("LPT")
}

#[cfg(not(windows))]
fn refused_name(_name: &OsStr) -> bool {
    false
}

/// The extension an image is saved under, from what its bytes say it is.
fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(b"\xFF\xD8\xFF") {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP".as_slice()) {
        Some("webp")
    } else {
        None
    }
}

fn check_image(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("it is larger than 32 MB".into());
    }
    image_extension(bytes).ok_or_else(|| "only PNG, JPEG, WebP and GIF images can be added".into())
}

/// `YYYYMMDD-HHMMSS-mmm` in UTC, so names sort in the order they were made.
fn utc_stamp(time: SystemTime) -> String {
    let millis = time
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let secs = i64::try_from(millis / 1000).unwrap_or(0);
    let ms = millis % 1000;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Days since 1970 to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}{month:02}{day:02}-{:02}{:02}{:02}-{ms:03}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Write an image under a fresh name in `dir`; never over another file.
fn save_image(
    dir: &Path,
    bytes: &[u8],
    extension: &str,
    now: SystemTime,
) -> Result<PathBuf, String> {
    fs::create_dir_all(dir).map_err(|err| format!("couldn't make its folder: {err}"))?;
    let stamp = utc_stamp(now);
    for attempt in 0u32..100 {
        let name = if attempt == 0 {
            format!("{IMAGE_PREFIX}{stamp}.{extension}")
        } else {
            format!("{IMAGE_PREFIX}{stamp}-{attempt}.{extension}")
        };
        let path = dir.join(name);
        let mut file = match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.to_string()),
        };
        if let Err(err) = file.write_all(bytes).and_then(|_| file.flush()) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(err.to_string());
        }
        return Ok(path);
    }
    Err("couldn't find a free name for it".into())
}

fn images_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map(|dir| dir.join(IMAGE_DIR))
        .map_err(|err| format!("no cache folder: {err}"))
}

/// Save a pasted or dropped image, sent as the raw request body; resolves to
/// its path. The name is Keel's choice, never the caller's.
#[tauri::command]
pub async fn terminal_image_save(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("the image did not arrive".into());
    };
    let extension = check_image(bytes)?;
    let dir = images_dir(&app)?;
    let bytes = bytes.clone();
    crate::blocking::run(move || {
        save_image(&dir, &bytes, extension, SystemTime::now())
            .map(|path| strip_verbatim(path).to_string_lossy().into_owned())
    })
    .await
}

/// A name `save_image` gives.
fn is_saved_image(name: &str) -> bool {
    name.strip_prefix(IMAGE_PREFIX)
        .and_then(|rest| rest.rsplit_once('.'))
        .is_some_and(|(_, extension)| IMAGE_EXTENSIONS.contains(&extension))
}

/// Delete saved images older than `KEEP`. Only Keel's own names, only plain
/// files; nothing else in the folder is touched.
fn prune_dir(dir: &Path, now: SystemTime) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        if !is_saved_image(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let old = meta
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > KEEP);
        if meta.is_file() && old && fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// At startup, off the main thread: clear out images nobody needs any more.
pub fn prune_saved_images(app: &AppHandle) {
    let Ok(dir) = images_dir(app) else {
        return;
    };
    std::thread::spawn(move || {
        prune_dir(&dir, SystemTime::now());
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "keel-term-files-{label}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            fs::create_dir_all(&dir).expect("scratch dir");
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn anywhere(_: &Path) -> bool {
        true
    }

    #[test]
    fn probe_finds_files_and_folders_by_their_real_names() {
        let dir = Scratch::new("probe");
        fs::create_dir_all(dir.0.join("src")).unwrap();
        fs::write(dir.0.join("src").join("a.ts"), "x").unwrap();

        let spelled = dir.0.join("src").join(".").join("a.ts");
        let file = probe(&spelled.to_string_lossy(), None, &anywhere).expect("file");
        assert!(!file.dir);
        assert_eq!(
            PathBuf::from(&file.path),
            strip_verbatim(fs::canonicalize(dir.0.join("src").join("a.ts")).unwrap())
        );
        let folder = probe(&dir.0.join("src").to_string_lossy(), None, &anywhere).expect("folder");
        assert!(folder.dir);
        assert_eq!(
            probe(&dir.0.join("missing.ts").to_string_lossy(), None, &anywhere),
            None
        );
    }

    #[test]
    fn probe_says_whether_the_opener_may_touch_the_real_name() {
        let dir = Scratch::new("openable");
        fs::write(dir.0.join("notes.md"), "x").unwrap();
        let real = strip_verbatim(fs::canonicalize(dir.0.join("notes.md")).unwrap());
        let spelled = dir.0.join(".").join("notes.md");
        let only_real = |path: &Path| path == real;
        let file = probe(&spelled.to_string_lossy(), None, &only_real).expect("file");
        assert!(file.openable);
        let nowhere = |_: &Path| false;
        let file = probe(&spelled.to_string_lossy(), None, &nowhere).expect("file");
        assert!(!file.openable);
    }

    #[test]
    fn the_opener_scope_is_read_from_the_capability() {
        let open = scope_paths(CAPABILITY, "opener:allow-open-path");
        assert!(!open.is_empty());
        // Base folders and everything under them, in the form the opener parses.
        for path in &open {
            assert!(path.starts_with('$') && path.ends_with("/**"), "{path}");
        }
        // A link that cannot be opened is revealed instead, so both must
        // allow the same folders for "openable" to hold for either.
        assert_eq!(
            scope_paths(CAPABILITY, "opener:allow-reveal-item-in-dir"),
            open
        );
        assert_eq!(opener_paths(), open.as_slice());
        assert!(scope_paths("not json", "opener:allow-open-path").is_empty());
        assert!(scope_paths(CAPABILITY, "opener:missing").is_empty());
    }

    #[test]
    fn probe_expands_home() {
        let dir = Scratch::new("home");
        fs::write(dir.0.join("notes.md"), "x").unwrap();
        assert!(probe("~/notes.md", Some(&dir.0), &anywhere).is_some());
        assert!(probe("~\\notes.md", Some(&dir.0), &anywhere).is_some());
        assert_eq!(probe("~/notes.md", None, &anywhere), None);
        assert_eq!(probe("~notes.md", Some(&dir.0), &anywhere), None);
        assert_eq!(probe("~", Some(&dir.0), &anywhere), None);
    }

    #[test]
    fn probe_refuses_relative_paths_shares_and_controls() {
        assert_eq!(probe_target("src/a.ts", None), None);
        assert_eq!(probe_target("", None), None);
        assert_eq!(probe_target(r"\\attacker\share\x.txt", None), None);
        assert_eq!(probe_target("//attacker/share/x.txt", None), None);
        assert_eq!(probe_target(r"\\?\C:\Windows\win.ini", None), None);
        assert_eq!(probe_target(r"\\.\PhysicalDrive0", None), None);
        assert_eq!(probe_target("/tmp/a\u{1b}]0;x", None), None);
        assert_eq!(probe_target(&"a".repeat(MAX_PATH_CHARS + 1), None), None);
        if cfg!(windows) {
            assert_eq!(probe_target(r"C:relative\a.ts", None), None);
            assert_eq!(probe_target(r"\rooted\a.ts", None), None);
            assert!(probe_target(r"C:\code\a.ts", None).is_some());
            assert!(probe_target("C:/code/a.ts", None).is_some());
        } else {
            assert!(probe_target("/code/a.ts", None).is_some());
        }
    }

    #[cfg(windows)]
    #[test]
    fn probe_refuses_devices_and_streams() {
        assert_eq!(probe_target(r"C:\x\NUL", None), None);
        assert_eq!(probe_target(r"C:\x\con.txt", None), None);
        assert_eq!(probe_target(r"C:\x\COM1", None), None);
        assert_eq!(probe_target(r"C:\x\lpt9.log", None), None);
        assert_eq!(probe_target(r"C:\x\notes.txt:secret", None), None);
        assert!(probe_target(r"C:\x\console.txt", None).is_some());
        assert!(probe_target(r"C:\x\COM10", None).is_some());
    }

    #[cfg(windows)]
    #[test]
    fn local_paths_do_not_reach_the_network() {
        let dir = Scratch::new("local");
        fs::write(dir.0.join("a.ts"), "x").unwrap();
        assert!(!reaches_network(&dir.0.join("a.ts")));
        assert!(!reaches_network(&dir.0.join("missing").join("a.ts")));
        assert!(!reaches_network(&dir.0.join("..").join("a.ts")));
        assert!(!reaches_network(Path::new(r"C:\")));
        // Spellings these checks cannot see through count as the network.
        assert!(reaches_network(Path::new(r"\\host\share\a.ts")));
        assert!(reaches_network(Path::new(
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\a.ts"
        )));
    }

    #[cfg(windows)]
    #[test]
    fn a_link_to_a_share_is_never_followed() {
        let dir = Scratch::new("links");
        let share = r"\\keel-test.invalid\share";
        // Making a symbolic link needs Developer Mode or elevation; without
        // either there is nothing to test here.
        if std::os::windows::fs::symlink_dir(share, dir.0.join("away")).is_err() {
            return;
        }
        let through = dir.0.join("away").join("notes.md");
        assert!(reaches_network(&through));
        assert_eq!(probe(&through.to_string_lossy(), None, &anywhere), None);

        // A link to a link to the share, relative this time.
        std::os::windows::fs::symlink_dir("away", dir.0.join("again")).unwrap();
        assert!(reaches_network(&dir.0.join("again").join("notes.md")));

        // A link that stays on the disk is followed as before.
        fs::create_dir_all(dir.0.join("real")).unwrap();
        fs::write(dir.0.join("real").join("a.ts"), "x").unwrap();
        std::os::windows::fs::symlink_dir(dir.0.join("real"), dir.0.join("near")).unwrap();
        let near = dir.0.join("near").join("a.ts");
        assert!(!reaches_network(&near));
        assert!(probe(&near.to_string_lossy(), None, &anywhere).is_some());
    }

    #[test]
    fn too_many_paths_is_an_error() {
        assert!(check_count(&vec!["/a".to_string(); MAX_PROBE + 1]).is_err());
        assert!(check_count(&vec!["/a".to_string(); MAX_PROBE]).is_ok());
    }

    #[test]
    fn images_are_known_by_their_bytes() {
        assert_eq!(image_extension(b"\x89PNG\r\n\x1a\n\0\0"), Some("png"));
        assert_eq!(image_extension(b"\xFF\xD8\xFF\xE0"), Some("jpg"));
        assert_eq!(image_extension(b"GIF89a.."), Some("gif"));
        assert_eq!(image_extension(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(image_extension(b"RIFF\0\0\0\0WAVEfmt "), None);
        assert_eq!(image_extension(b"BM\0\0"), None);
        assert_eq!(image_extension(b"MZ\x90\0"), None);
        assert_eq!(image_extension(b""), None);
        assert!(check_image(b"%PDF-1.7").is_err());
        let mut huge = b"\x89PNG\r\n\x1a\n".to_vec();
        huge.resize(MAX_IMAGE_BYTES + 1, 0);
        assert!(check_image(&huge).unwrap_err().contains("32 MB"));
    }

    #[test]
    fn stamps_are_civil_utc_dates() {
        assert_eq!(utc_stamp(UNIX_EPOCH), "19700101-000000-000");
        let later = UNIX_EPOCH + Duration::from_millis(1_000_000_000_123);
        assert_eq!(utc_stamp(later), "20010909-014640-123");
        // A leap day.
        let leap = UNIX_EPOCH + Duration::from_secs(1_709_164_800);
        assert_eq!(utc_stamp(leap), "20240229-000000-000");
    }

    #[test]
    fn saving_never_overwrites() {
        let dir = Scratch::new("save");
        let now = UNIX_EPOCH + Duration::from_secs(1_709_164_800);
        let png = b"\x89PNG\r\n\x1a\nrest";
        let first = save_image(&dir.0.join("images"), png, "png", now).expect("first");
        let second = save_image(&dir.0.join("images"), png, "png", now).expect("second");
        assert_ne!(first, second);
        assert_eq!(
            first.file_name().unwrap().to_string_lossy(),
            "image-20240229-000000-000.png"
        );
        assert_eq!(
            second.file_name().unwrap().to_string_lossy(),
            "image-20240229-000000-000-1.png"
        );
        assert_eq!(fs::read(&first).unwrap(), png);
    }

    #[test]
    fn pruning_takes_only_old_images_of_ours() {
        let dir = Scratch::new("prune");
        let now = SystemTime::now();
        let age = |name: &str, days: u64| {
            let path = dir.0.join(name);
            fs::write(&path, "x").unwrap();
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(now - Duration::from_secs(days * 24 * 60 * 60))
                .unwrap();
            path
        };
        let old = age("image-20240101-000000-000.png", 9);
        let fresh = age("image-20240301-000000-000.jpg", 1);
        let theirs = age("notes.png", 30);
        let odd = age("image-old.txt", 30);
        assert_eq!(prune_dir(&dir.0, now), 1);
        assert!(!old.exists());
        assert!(fresh.exists());
        assert!(theirs.exists());
        assert!(odd.exists());
        assert_eq!(prune_dir(&dir.0.join("missing"), now), 0);
    }
}
