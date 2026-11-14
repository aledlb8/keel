//! Files a terminal pane points at.
//!
//! Agents print paths all day, and a pane turns the ones that exist into links.
//! `terminal_path_probe` is how the webview finds out which do. It answers
//! "is there a file here, and what is it really called" and nothing more — no
//! contents — and it refuses to look anywhere that looking would leak
//! something: a network share (asking Windows about `\\host\share` sends your
//! credentials to `host`), a device name, a stream.

use std::ffi::OsStr;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::paths::strip_verbatim;

/// Paths per question. A row of output never needs more.
const MAX_PROBE: usize = 64;
const MAX_PATH_CHARS: usize = 1024;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProbedPath {
    /// Absolute and canonical: the name the file really has.
    pub path: String,
    pub dir: bool,
}

/// Which of `paths` exist. Each is absolute, or starts with `~`.
#[tauri::command]
pub async fn terminal_path_probe(paths: Vec<String>) -> Result<Vec<Option<ProbedPath>>, String> {
    if paths.len() > MAX_PROBE {
        return Err("Too many paths at once.".into());
    }
    let home = crate::pty::home_dir();
    crate::blocking::run(move || {
        Ok(paths
            .iter()
            .map(|raw| probe(raw, home.as_deref()))
            .collect())
    })
    .await
}

fn probe(raw: &str, home: Option<&Path>) -> Option<ProbedPath> {
    let path = probe_target(raw, home)?;
    let meta = fs::metadata(&path).ok()?;
    let canon = strip_verbatim(fs::canonicalize(&path).ok()?);
    if names_a_share(&canon.to_string_lossy()) {
        return None;
    }
    Some(ProbedPath {
        path: canon.to_string_lossy().into_owned(),
        dir: meta.is_dir(),
    })
}

/// `\\host\share`, `//host/share`, and the `\\?\` / `\\.\` device spellings.
fn names_a_share(path: &str) -> bool {
    let mut chars = path.chars();
    matches!(
        (chars.next(), chars.next()),
        (Some('\\' | '/'), Some('\\' | '/'))
    )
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

    #[test]
    fn probe_finds_files_and_folders_by_their_real_names() {
        let dir = Scratch::new("probe");
        fs::create_dir_all(dir.0.join("src")).unwrap();
        fs::write(dir.0.join("src").join("a.ts"), "x").unwrap();

        let spelled = dir.0.join("src").join(".").join("a.ts");
        let file = probe(&spelled.to_string_lossy(), None).expect("file");
        assert!(!file.dir);
        assert_eq!(
            PathBuf::from(&file.path),
            strip_verbatim(fs::canonicalize(dir.0.join("src").join("a.ts")).unwrap())
        );
        let folder = probe(&dir.0.join("src").to_string_lossy(), None).expect("folder");
        assert!(folder.dir);
        assert_eq!(
            probe(&dir.0.join("missing.ts").to_string_lossy(), None),
            None
        );
    }

    #[test]
    fn probe_expands_home() {
        let dir = Scratch::new("home");
        fs::write(dir.0.join("notes.md"), "x").unwrap();
        assert!(probe("~/notes.md", Some(&dir.0)).is_some());
        assert!(probe("~\\notes.md", Some(&dir.0)).is_some());
        assert_eq!(probe("~/notes.md", None), None);
        assert_eq!(probe("~notes.md", Some(&dir.0)), None);
        assert_eq!(probe("~", Some(&dir.0)), None);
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

    #[test]
    fn too_many_paths_is_an_error() {
        let paths = vec!["/a".to_string(); MAX_PROBE + 1];
        assert!(tauri::async_runtime::block_on(terminal_path_probe(paths)).is_err());
    }
}
