//! Deleting by way of the Recycle Bin, so a delete made in Keel can be taken
//! back.
//!
//! Used for untracked files discarded from the git panel, for anything
//! deleted from the file tree, and for files a rewind takes away. A link is
//! removed as itself and never followed, so a delete can't reach out of the
//! project through one. Elsewhere than Windows there is no bin to reach
//! without another dependency, and the entry is removed outright, as before.
//!
//! Windows can't recycle everything: an item on a network drive, one too big
//! for the bin, any item on a drive whose bin is turned off. Asked to recycle
//! one of those, it destroys it instead, without a word. So the shell is
//! asked item by item whether it is about to recycle, and an item it would
//! destroy is left where it is and reported as `Kept::NoBin`: deleting it for
//! good is the caller's to ask about, and to request with `permanent`.

use std::path::Path;

use crate::paths::{canonicalize_dir, normalize_rel, resolve_existing, to_posix};

/// Why an entry is still there.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Kept {
    /// It can't go to the Recycle Bin, and removing it would destroy it.
    NoBin,
    Failed(String),
}

impl From<String> for Kept {
    fn from(err: String) -> Self {
        Self::Failed(err)
    }
}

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

/// What to say of an entry left where it was, as `Kept::NoBin`.
pub(crate) fn no_bin(rel: &str) -> String {
    format!("{rel} can't go to the Recycle Bin, so it was left where it is.")
}

/// Move `rel`, a file or folder inside the project at `root`, to the Recycle
/// Bin. The project folder itself is refused. An entry the bin can't take is
/// left where it is, as `Kept::NoBin` — or, with `permanent`, deleted for
/// good instead, once that has been asked for.
pub(crate) fn recycle_rel(root: &Path, rel: &str, permanent: bool) -> Result<(), Kept> {
    let normalized = normalize_rel(rel)?;
    if normalized.as_os_str().is_empty() {
        return Err(Kept::Failed(
            "The project folder cannot be deleted from here.".into(),
        ));
    }
    let joined = root.join(&normalized);
    let meta = std::fs::symlink_metadata(&joined).map_err(|err| err.to_string())?;
    if is_link(&meta) {
        // The link goes, never what it points at — and only a link that
        // really sits in the project, not one reached through another link.
        let parent = normalized.parent().map(to_posix).unwrap_or_default();
        resolve_existing(root, &parent)?;
        return remove_path(&joined, true, permanent);
    }
    let path = resolve_existing(root, rel)?;
    if path == canonicalize_dir(root)? {
        return Err(Kept::Failed(
            "The project folder cannot be deleted from here.".into(),
        ));
    }
    remove_path(&path, false, permanent)
}

/// Gone for good: for an entry there is no bin for, once that is chosen.
fn destroy(path: &Path, link: bool) -> Result<(), String> {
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
fn remove_path(path: &Path, link: bool, permanent: bool) -> Result<(), Kept> {
    match shell::recycle(path, false)? {
        shell::Verdict::Recycled if std::fs::symlink_metadata(path).is_ok() => Err(Kept::Failed(
            format!("Could not move {} to the Recycle Bin.", path.display()),
        )),
        shell::Verdict::Recycled | shell::Verdict::Probed => Ok(()),
        shell::Verdict::NoBin if permanent => destroy(path, link).map_err(Kept::Failed),
        shell::Verdict::NoBin => Err(Kept::NoBin),
    }
}

#[cfg(all(not(windows), not(test)))]
fn remove_path(path: &Path, link: bool, _permanent: bool) -> Result<(), Kept> {
    destroy(path, link).map_err(Kept::Failed)
}

/// Tests remove for real, so they never fill the Recycle Bin of whoever runs
/// them; one can say a name is to be treated as one the bin can't take.
#[cfg(test)]
fn remove_path(path: &Path, link: bool, permanent: bool) -> Result<(), Kept> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if !permanent && NO_BIN.with(|names| names.borrow().iter().any(|item| item == name)) {
        return Err(Kept::NoBin);
    }
    destroy(path, link).map_err(Kept::Failed)
}

#[cfg(test)]
thread_local! {
    static NO_BIN: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// In tests on this thread, entries named `name` can't go to the bin.
#[cfg(test)]
pub(crate) fn pretend_no_bin(name: &str) {
    NO_BIN.with(|names| names.borrow_mut().push(name.to_string()));
}

/// The shell's own file operation, the one Explorer uses, which says item by
/// item whether it is about to recycle or destroy — and lets Keel stop it.
#[cfg(windows)]
mod shell {
    #![allow(non_snake_case, dead_code, clippy::too_many_arguments)]

    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::Arc;

    use windows_core::{implement, interface, IUnknown, IUnknown_Vtbl, Interface, GUID, HRESULT};

    /// What the shell did, or would do, with an item.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) enum Verdict {
        /// It went to the Recycle Bin.
        Recycled,
        /// It can't go there; nothing was deleted.
        NoBin,
        /// Only asked: it would go there, and it is still where it was.
        Probed,
    }

    const CLSID_FILE_OPERATION: GUID = GUID::from_u128(0x3ad05575_8857_4850_9277_11b85bdb8e09);
    const IID_SHELL_ITEM: GUID = GUID::from_u128(0x43826d1e_e718_42ee_bc55_a1e261c37bfe);
    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
    const CLSCTX_ALL: u32 = 0x17;
    /// FOF_SILENT | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR.
    const FOF_NO_UI: u32 = 0x0614;
    const FOFX_RECYCLEONDELETE: u32 = 0x0008_0000;
    const FOFX_EARLYFAILURE: u32 = 0x0010_0000;
    const FOFX_ADDUNDORECORD: u32 = 0x2000_0000;
    /// Set on an item about to be deleted only when it will be recycled.
    const TSF_DELETE_RECYCLE_IF_POSSIBLE: u32 = 0x80;
    const S_OK: HRESULT = HRESULT(0);
    const E_ABORT: HRESULT = HRESULT(0x8000_4004_u32 as i32);

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> HRESULT;
        fn CoUninitialize();
        fn CoCreateInstance(
            clsid: *const GUID,
            outer: *mut c_void,
            context: u32,
            iid: *const GUID,
            object: *mut *mut c_void,
        ) -> HRESULT;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHCreateItemFromParsingName(
            path: *const u16,
            bind: *mut c_void,
            iid: *const GUID,
            item: *mut *mut c_void,
        ) -> HRESULT;
    }

    // Every method in the order Windows lays them out, used or not: a COM
    // interface is its table of functions.
    #[interface("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8")]
    unsafe trait IFileOperation: IUnknown {
        fn Advise(&self, sink: *mut c_void, cookie: *mut u32) -> HRESULT;
        fn Unadvise(&self, cookie: u32) -> HRESULT;
        fn SetOperationFlags(&self, flags: u32) -> HRESULT;
        fn SetProgressMessage(&self, message: *const u16) -> HRESULT;
        fn SetProgressDialog(&self, dialog: *mut c_void) -> HRESULT;
        fn SetProperties(&self, properties: *mut c_void) -> HRESULT;
        fn SetOwnerWindow(&self, owner: *mut c_void) -> HRESULT;
        fn ApplyPropertiesToItem(&self, item: *mut c_void) -> HRESULT;
        fn ApplyPropertiesToItems(&self, items: *mut c_void) -> HRESULT;
        fn RenameItem(&self, item: *mut c_void, name: *const u16, sink: *mut c_void) -> HRESULT;
        fn RenameItems(&self, items: *mut c_void, name: *const u16) -> HRESULT;
        fn MoveItem(
            &self,
            item: *mut c_void,
            folder: *mut c_void,
            name: *const u16,
            sink: *mut c_void,
        ) -> HRESULT;
        fn MoveItems(&self, items: *mut c_void, folder: *mut c_void) -> HRESULT;
        fn CopyItem(
            &self,
            item: *mut c_void,
            folder: *mut c_void,
            name: *const u16,
            sink: *mut c_void,
        ) -> HRESULT;
        fn CopyItems(&self, items: *mut c_void, folder: *mut c_void) -> HRESULT;
        fn DeleteItem(&self, item: *mut c_void, sink: *mut c_void) -> HRESULT;
        fn DeleteItems(&self, items: *mut c_void) -> HRESULT;
        fn NewItem(
            &self,
            folder: *mut c_void,
            attributes: u32,
            name: *const u16,
            template: *const u16,
            sink: *mut c_void,
        ) -> HRESULT;
        fn PerformOperations(&self) -> HRESULT;
        fn GetAnyOperationsAborted(&self, aborted: *mut i32) -> HRESULT;
    }

    #[interface("04b0f1a7-9490-44bc-96e1-4296a31252e2")]
    unsafe trait IFileOperationProgressSink: IUnknown {
        fn StartOperations(&self) -> HRESULT;
        fn FinishOperations(&self, result: HRESULT) -> HRESULT;
        fn PreRenameItem(&self, flags: u32, item: *mut c_void, name: *const u16) -> HRESULT;
        fn PostRenameItem(
            &self,
            flags: u32,
            item: *mut c_void,
            name: *const u16,
            result: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreMoveItem(
            &self,
            flags: u32,
            item: *mut c_void,
            folder: *mut c_void,
            name: *const u16,
        ) -> HRESULT;
        fn PostMoveItem(
            &self,
            flags: u32,
            item: *mut c_void,
            folder: *mut c_void,
            name: *const u16,
            result: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreCopyItem(
            &self,
            flags: u32,
            item: *mut c_void,
            folder: *mut c_void,
            name: *const u16,
        ) -> HRESULT;
        fn PostCopyItem(
            &self,
            flags: u32,
            item: *mut c_void,
            folder: *mut c_void,
            name: *const u16,
            result: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreDeleteItem(&self, flags: u32, item: *mut c_void) -> HRESULT;
        fn PostDeleteItem(
            &self,
            flags: u32,
            item: *mut c_void,
            result: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreNewItem(&self, flags: u32, folder: *mut c_void, name: *const u16) -> HRESULT;
        fn PostNewItem(
            &self,
            flags: u32,
            folder: *mut c_void,
            name: *const u16,
            template: *const u16,
            attributes: u32,
            result: HRESULT,
            item: *mut c_void,
        ) -> HRESULT;
        fn UpdateProgress(&self, total: u32, done: u32) -> HRESULT;
        fn ResetTimer(&self) -> HRESULT;
        fn PauseTimer(&self) -> HRESULT;
        fn ResumeTimer(&self) -> HRESULT;
    }

    const UNSEEN: u8 = 0;
    const WILL_RECYCLE: u8 = 1;
    const WONT_RECYCLE: u8 = 2;

    /// Hears what the shell is about to do with each item, and stops it
    /// before it destroys one — or, for `probe`, before it does anything.
    #[implement(IFileOperationProgressSink)]
    struct Sink {
        probe: bool,
        seen: Arc<AtomicU8>,
    }

    impl IFileOperationProgressSink_Impl for Sink_Impl {
        unsafe fn StartOperations(&self) -> HRESULT {
            S_OK
        }
        unsafe fn FinishOperations(&self, _result: HRESULT) -> HRESULT {
            S_OK
        }
        unsafe fn PreRenameItem(&self, _: u32, _: *mut c_void, _: *const u16) -> HRESULT {
            S_OK
        }
        unsafe fn PostRenameItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *const u16,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PreMoveItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PostMoveItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PreCopyItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PostCopyItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PreDeleteItem(&self, flags: u32, _item: *mut c_void) -> HRESULT {
            if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE == 0 {
                // Not to the bin means destroyed: stop before it happens.
                self.seen.store(WONT_RECYCLE, Ordering::SeqCst);
                return E_ABORT;
            }
            let _ = self.seen.compare_exchange(
                UNSEEN,
                WILL_RECYCLE,
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
            if self.probe {
                E_ABORT
            } else {
                S_OK
            }
        }
        unsafe fn PostDeleteItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PreNewItem(&self, _: u32, _: *mut c_void, _: *const u16) -> HRESULT {
            S_OK
        }
        unsafe fn PostNewItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *const u16,
            _: *const u16,
            _: u32,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn UpdateProgress(&self, _: u32, _: u32) -> HRESULT {
            S_OK
        }
        unsafe fn ResetTimer(&self) -> HRESULT {
            S_OK
        }
        unsafe fn PauseTimer(&self) -> HRESULT {
            S_OK
        }
        unsafe fn ResumeTimer(&self) -> HRESULT {
            S_OK
        }
    }

    /// Send `path` to the Recycle Bin — or, with `probe`, only ask whether
    /// it would go there. On a thread of its own: the shell wants a
    /// single-threaded apartment, and the caller's thread may be in another.
    pub(super) fn recycle(path: &Path, probe: bool) -> Result<Verdict, String> {
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        if wide.contains(&0) {
            return Err("That path is not valid.".into());
        }
        wide.push(0);
        std::thread::spawn(move || unsafe { in_apartment(&wide, probe) })
            .join()
            .map_err(|_| "Couldn't reach the Recycle Bin.".to_string())?
    }

    unsafe fn in_apartment(path: &[u16], probe: bool) -> Result<Verdict, String> {
        let init = CoInitializeEx(
            null_mut(),
            COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
        );
        if init.is_err() {
            return Err(format!(
                "Couldn't reach the Recycle Bin ({:#010x}).",
                init.0 as u32
            ));
        }
        // Every COM object is let go inside, before the apartment closes.
        let result = operate(path, probe);
        CoUninitialize();
        result
    }

    unsafe fn operate(path: &[u16], probe: bool) -> Result<Verdict, String> {
        let failed = |hr: HRESULT| {
            format!(
                "Could not move it to the Recycle Bin ({:#010x}).",
                hr.0 as u32
            )
        };
        let mut raw = null_mut();
        let hr = CoCreateInstance(
            &CLSID_FILE_OPERATION,
            null_mut(),
            CLSCTX_ALL,
            &IFileOperation::IID,
            &mut raw,
        );
        if hr.is_err() || raw.is_null() {
            return Err(failed(hr));
        }
        let operation = IFileOperation::from_raw(raw);
        let hr = operation.SetOperationFlags(
            FOF_NO_UI | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE | FOFX_ADDUNDORECORD,
        );
        if hr.is_err() {
            return Err(failed(hr));
        }
        let mut raw = null_mut();
        let hr = SHCreateItemFromParsingName(path.as_ptr(), null_mut(), &IID_SHELL_ITEM, &mut raw);
        if hr.is_err() || raw.is_null() {
            return Err(failed(hr));
        }
        let item = IUnknown::from_raw(raw);
        let seen = Arc::new(AtomicU8::new(UNSEEN));
        let sink: IFileOperationProgressSink = Sink {
            probe,
            seen: seen.clone(),
        }
        .into();
        let hr = operation.DeleteItem(item.as_raw(), sink.as_raw());
        if hr.is_err() {
            return Err(failed(hr));
        }
        let performed = operation.PerformOperations();
        let mut aborted = 0;
        let _ = operation.GetAnyOperationsAborted(&mut aborted);
        match seen.load(Ordering::SeqCst) {
            WONT_RECYCLE => Ok(Verdict::NoBin),
            WILL_RECYCLE if probe => Ok(Verdict::Probed),
            _ if performed.is_ok() && aborted == 0 => Ok(Verdict::Recycled),
            _ => Err(failed(performed)),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Asks the real shell, and stops before anything moves: nothing of
        /// the test lands in the Recycle Bin of whoever runs it.
        #[test]
        fn the_shell_says_a_local_file_would_go_to_the_bin_and_nothing_moves() {
            let dir = std::env::temp_dir().join(format!(
                "keel-trash-probe-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(dir.join("folder")).unwrap();
            let file = dir.join("file.txt");
            std::fs::write(&file, "keep me").unwrap();
            std::fs::write(dir.join("folder/inner.txt"), "and me").unwrap();
            let file = crate::paths::strip_verbatim(file.canonicalize().unwrap());
            let folder = crate::paths::strip_verbatim(dir.join("folder").canonicalize().unwrap());
            assert_eq!(recycle(&file, true), Ok(Verdict::Probed));
            assert_eq!(recycle(&folder, true), Ok(Verdict::Probed));
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "keep me");
            assert!(folder.join("inner.txt").exists());
            let _ = std::fs::remove_dir_all(&dir);
        }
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
        recycle_rel(&scratch.0, "b.txt", false).expect("file");
        recycle_rel(&scratch.0, "dir", false).expect("folder");
        assert!(!scratch.0.join("b.txt").exists());
        assert!(!scratch.0.join("dir").exists());
        assert!(recycle_rel(&scratch.0, "", true).is_err());
        assert!(recycle_rel(&scratch.0, ".", true).is_err());
        assert!(scratch.0.exists());
    }

    #[test]
    fn what_the_bin_cant_take_stays_until_a_permanent_delete_is_asked_for() {
        let scratch = Scratch::new("no-bin");
        std::fs::write(scratch.0.join("big.iso"), "too big for the bin").unwrap();
        pretend_no_bin("big.iso");
        assert_eq!(recycle_rel(&scratch.0, "big.iso", false), Err(Kept::NoBin));
        assert!(scratch.0.join("big.iso").exists());
        recycle_rel(&scratch.0, "big.iso", true).expect("permanent");
        assert!(!scratch.0.join("big.iso").exists());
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
        recycle_rel(&scratch.0, "alias", false).expect("remove link");
        assert!(std::fs::symlink_metadata(&link).is_err());
        assert_eq!(
            std::fs::read_to_string(scratch.0.join("real/keep.txt")).unwrap(),
            "keep"
        );
    }
}
