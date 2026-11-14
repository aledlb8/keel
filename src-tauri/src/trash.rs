//! Deleting by way of the Recycle Bin, so a delete made in Keel can be taken
//! back.
//!
//! Used for untracked files discarded from the git panel and for anything
//! deleted from the file tree. A link is removed as itself and never followed,
//! so a delete can't reach out of the project through one. Elsewhere than
//! Windows there is no bin to reach without another dependency, and the entry
//! is removed outright, as before.

use std::path::Path;

use crate::paths::{canonicalize_dir, normalize_rel, resolve_existing, to_posix};

/// A link or junction: something to remove, not to follow.
pub(crate) fn is_link(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Move `rel`, a file or folder inside the project at `root`, to the Recycle
/// Bin. The project folder itself is refused.
pub(crate) fn remove_rel(root: &Path, rel: &str) -> Result<(), String> {
    let normalized = normalize_rel(rel)?;
    if normalized.as_os_str().is_empty() {
        return Err("The project folder cannot be deleted from here.".into());
    }
    let joined = root.join(&normalized);
    let meta = std::fs::symlink_metadata(&joined).map_err(|err| err.to_string())?;
    if is_link(&meta) {
        // The link goes, never what it points at — and only a link that
        // really sits in the project, not one reached through another link.
        let parent = normalized.parent().map(to_posix).unwrap_or_default();
        resolve_existing(root, &parent)?;
        return remove_path(&joined, true);
    }
    let path = resolve_existing(root, rel)?;
    if path == canonicalize_dir(root)? {
        return Err("The project folder cannot be deleted from here.".into());
    }
    remove_path(&path, false)
}

/// Tests remove for real, so they never fill the Recycle Bin of whoever runs them.
#[cfg(all(windows, not(test)))]
fn remove_path(path: &Path, _link: bool) -> Result<(), String> {
    recycle(path)
}

#[cfg(any(not(windows), test))]
fn remove_path(path: &Path, link: bool) -> Result<(), String> {
    let result = if link {
        // A link to a folder is a folder entry on Windows.
        std::fs::remove_file(path).or_else(|_| std::fs::remove_dir(path))
    } else if path.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    };
    result.map_err(|err| err.to_string())
}

#[cfg(all(windows, not(test)))]
fn recycle(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use winapi::um::shellapi::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_SILENT, FO_DELETE, SHFILEOPSTRUCTW,
    };

    let mut from: Vec<u16> = path.as_os_str().encode_wide().collect();
    if from.contains(&0) {
        return Err("That path is not valid.".into());
    }
    from.push(0);
    from.push(0);

    let mut op = SHFILEOPSTRUCTW {
        hwnd: ptr::null_mut(),
        wFunc: FO_DELETE as u32,
        pFrom: from.as_ptr(),
        pTo: ptr::null(),
        fFlags: FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT,
        fAnyOperationsAborted: 0,
        hNameMappings: ptr::null_mut(),
        lpszProgressTitle: ptr::null(),
    };
    let rc = unsafe { SHFileOperationW(&mut op) };
    if rc != 0 || op.fAnyOperationsAborted != 0 {
        Err(format!(
            "Could not move {} to the Recycle Bin.",
            path.display()
        ))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(std::path::PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir()
                .join(format!("keel-trash-{label}-{}-{nanos}", std::process::id()));
            std::fs::create_dir_all(&dir).expect("temp project");
            Self(crate::paths::canonicalize_dir(&dir).expect("canonical"))
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn removes_files_and_folders_but_never_the_project() {
        let scratch = Scratch::new("basic");
        std::fs::create_dir_all(scratch.0.join("dir/inner")).unwrap();
        std::fs::write(scratch.0.join("dir/inner/a.txt"), "a").unwrap();
        std::fs::write(scratch.0.join("b.txt"), "b").unwrap();
        remove_rel(&scratch.0, "b.txt").expect("file");
        remove_rel(&scratch.0, "dir").expect("folder");
        assert!(!scratch.0.join("b.txt").exists());
        assert!(!scratch.0.join("dir").exists());
        assert!(remove_rel(&scratch.0, "").is_err());
        assert!(remove_rel(&scratch.0, ".").is_err());
        assert!(scratch.0.exists());
    }

    #[test]
    fn a_link_goes_and_what_it_points_at_stays() {
        let scratch = Scratch::new("link");
        std::fs::create_dir_all(scratch.0.join("real")).unwrap();
        std::fs::write(scratch.0.join("real/keep.txt"), "keep").unwrap();
        let link = scratch.0.join("alias");
        let made = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_dir(scratch.0.join("real"), &link)
            }
            #[cfg(not(windows))]
            {
                std::os::unix::fs::symlink(scratch.0.join("real"), &link)
            }
        };
        if let Err(err) = made {
            eprintln!("skipping link test: {err}");
            return;
        }
        remove_rel(&scratch.0, "alias").expect("remove link");
        assert!(std::fs::symlink_metadata(&link).is_err());
        assert_eq!(
            std::fs::read_to_string(scratch.0.join("real/keep.txt")).unwrap(),
            "keep"
        );
    }
}
