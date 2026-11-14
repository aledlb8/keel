//! Agents run at a lower priority than the owner's own work.
//!
//! **What this does.** Windows shares out processor time by priority class.
//! Every pane's shell, and everything an agent starts inside it — the CLI, its
//! MCP servers, the builds and tests it runs — runs at Below normal, except
//! the pane you are typing into in the Keel window you are using, which stays
//! at Normal so its CLI answers at once. When the processor is contended the
//! scheduler serves your browser, your editor and Keel's own window first;
//! when it is free, agents lose nothing.
//!
//! A new process takes a Below normal class from the process that starts it,
//! so a pane lowered at its shell lowers everything started in it later at no
//! cost. Processes already running do not follow on their own: when the rule
//! changes for a pane (focus moved, a window gained or lost focus, the setting
//! changed) its current tree is walked from a process snapshot and each process
//! is re-classed by hand. Changes settle for [`SETTLE`] first, so an Alt+Tab or
//! a sweep of Ctrl+Tab re-classes once, not at every stop.
//!
//! **What it does not do.** It does not reduce memory, the number of
//! processes, disk or network use, and it stops nothing. It only decides who
//! waits when there is not enough processor time to go round.
//!
//! Only Normal and Below normal are exchanged. Nothing is ever raised above
//! Normal, and a process that chose Idle, Above normal or High for itself is
//! left as it is. One that lowered itself to Below normal is raised to Normal
//! while its pane is in front: the class cannot say who lowered it. Nothing
//! outside a pane's own tree is touched (see `pane_tree.rs` for how a stale
//! parent id is told apart), and a process that is gone or refuses — an
//! elevated one, say — is skipped.
//!
//! Elsewhere than Windows this does nothing: lowering a process is easy, but an
//! unprivileged one cannot be raised again, so "the pane in front" could not
//! work.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager, State};

use crate::pane_tree::PaneTree;
use crate::procs::ProcessDetail;
use crate::pty::PtyManager;

/// How long the panes in front must hold still before anything is re-classed.
const SETTLE: Duration = Duration::from_millis(300);
/// A second pass after each change, for a process started mid-walk by a
/// parent the walk had not reached yet.
const RECHECK: Duration = Duration::from_secs(1);

/// The preference: when agents run at Below normal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Every pane but the one you are typing into.
    Background,
    Always,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Normal,
    BelowNormal,
}

impl Class {
    /// The base priority a process of this class reports in a snapshot.
    fn base(self) -> i32 {
        match self {
            Class::Normal => 8,
            Class::BelowNormal => 6,
        }
    }

    fn other(self) -> Class {
        match self {
            Class::Normal => Class::BelowNormal,
            Class::BelowNormal => Class::Normal,
        }
    }

    #[cfg(windows)]
    fn flag(self) -> u32 {
        match self {
            Class::Normal => winapi::um::winbase::NORMAL_PRIORITY_CLASS,
            Class::BelowNormal => winapi::um::winbase::BELOW_NORMAL_PRIORITY_CLASS,
        }
    }
}

/// The class a pane's processes should have.
pub fn class_for(mode: Mode, front: Option<&str>, pane: &str) -> Class {
    match mode {
        Mode::Never => Class::Normal,
        Mode::Always => Class::BelowNormal,
        Mode::Background if front == Some(pane) => Class::Normal,
        Mode::Background => Class::BelowNormal,
    }
}

/// The processes in the tree under `shell` that must change to have `class`:
/// those at the other of the two classes. Anything else is left alone.
pub fn changes<'a>(tree: &PaneTree<'a>, shell: u32, class: Class) -> Vec<&'a ProcessDetail> {
    let from = class.other().base();
    tree.members(shell)
        .into_iter()
        .filter(|row| row.base_priority == from)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Plan {
    mode: Mode,
    /// The pane you are typing into, if any.
    front: Option<String>,
    revision: u64,
}

/// What the window last said: the preference and the pane in front.
pub struct PriorityManager {
    plan: Mutex<Plan>,
    changed: Condvar,
}

impl Default for PriorityManager {
    /// Until the window says otherwise every pane is in the background, so a
    /// launch that restores many agents at once does not crowd the desktop.
    fn default() -> Self {
        Self {
            plan: Mutex::new(Plan {
                mode: Mode::Background,
                front: None,
                revision: 0,
            }),
            changed: Condvar::new(),
        }
    }
}

impl PriorityManager {
    fn lock(&self) -> MutexGuard<'_, Plan> {
        self.plan
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn class_for(&self, pane: &str) -> Class {
        let plan = self.lock();
        class_for(plan.mode, plan.front.as_deref(), pane)
    }

    /// Whether this changed anything.
    fn set(&self, mode: Mode, front: Option<String>) -> bool {
        let mut plan = self.lock();
        if plan.mode == mode && plan.front == front {
            return false;
        }
        plan.mode = mode;
        plan.front = front;
        plan.revision += 1;
        self.changed.notify_all();
        true
    }

    /// The plan to apply next: a new one once it has held still for
    /// `SETTLE`, or the one applied last when its recheck comes due.
    fn next(&self, applied: u64, recheck: Option<Instant>) -> Plan {
        let mut plan = self.lock();
        loop {
            if plan.revision != applied {
                break;
            }
            match recheck {
                Some(at) => {
                    let now = Instant::now();
                    if now >= at {
                        return plan.clone();
                    }
                    plan = self
                        .changed
                        .wait_timeout(plan, at - now)
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .0;
                }
                None => {
                    plan = self
                        .changed
                        .wait(plan)
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                }
            }
        }
        let mut seen = plan.revision;
        let mut until = Instant::now() + SETTLE;
        loop {
            let now = Instant::now();
            if now >= until {
                return plan.clone();
            }
            plan = self
                .changed
                .wait_timeout(plan, until - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
            if plan.revision != seen {
                seen = plan.revision;
                until = Instant::now() + SETTLE;
            }
        }
    }
}

/// From the main window: the preference, and the pane you are typing into —
/// the focused pane of the focused Keel window, or none.
#[tauri::command]
pub fn priority_set(
    app: AppHandle,
    manager: State<'_, PriorityManager>,
    mode: Mode,
    front: Option<String>,
) {
    if manager.set(mode, front) {
        start_worker(app);
    }
}

/// Give a pane's new shell its class straight away, through the handle it
/// was started with: nothing has had time to reuse its pid.
pub fn class_new_shell(app: &AppHandle, pane: &str, child: &dyn portable_pty::Child) {
    #[cfg(windows)]
    {
        let Some(manager) = app.try_state::<PriorityManager>() else {
            return;
        };
        if let Some(handle) = child.as_raw_handle() {
            set_handle_class(handle, manager.class_for(pane));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, pane, child);
    }
}

fn start_worker(app: AppHandle) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("keel-priority".into())
        .spawn(move || {
            let manager = app.state::<PriorityManager>();
            let mut applied = 0;
            let mut recheck = None;
            loop {
                let plan = manager.next(applied, recheck);
                apply(&app, plan.mode, plan.front.as_deref());
                recheck = (plan.revision != applied).then(|| Instant::now() + RECHECK);
                applied = plan.revision;
            }
        });
}

/// Re-class every running pane's tree for this plan.
fn apply(app: &AppHandle, mode: Mode, front: Option<&str>) {
    if !cfg!(windows) {
        return;
    }
    let panes = app.state::<PtyManager>().pane_pids();
    if panes.is_empty() {
        return;
    }
    let rows = crate::procs::process_details();
    let tree = PaneTree::new(&rows);
    for pane in panes {
        let class = class_for(mode, front, &pane.id);
        for row in changes(&tree, pane.shell, class) {
            set_class(row.pid, row.created, class);
        }
    }
}

/// Re-class one process, if it is still the one the snapshot saw: same pid
/// and same start time. Returns whether it changed.
#[cfg(windows)]
fn set_class(pid: u32, created: u64, class: Class) -> bool {
    use winapi::um::handleapi::CloseHandle;
    use winapi::um::processthreadsapi::{GetProcessTimes, OpenProcess, SetPriorityClass};
    use winapi::um::winnt::{PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION};

    unsafe {
        let handle = OpenProcess(
            PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        );
        // Gone already, or not ours to change.
        if handle.is_null() {
            return false;
        }
        let mut started = std::mem::zeroed();
        let mut exited = std::mem::zeroed();
        let mut kernel = std::mem::zeroed();
        let mut user = std::mem::zeroed();
        let timed = GetProcessTimes(handle, &mut started, &mut exited, &mut kernel, &mut user) != 0;
        let same = timed && filetime(&started) == created;
        let changed = same && SetPriorityClass(handle, class.flag()) != 0;
        CloseHandle(handle);
        changed
    }
}

#[cfg(not(windows))]
fn set_class(_pid: u32, _created: u64, _class: Class) -> bool {
    false
}

#[cfg(windows)]
fn filetime(time: &winapi::shared::minwindef::FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

#[cfg(windows)]
fn set_handle_class(handle: std::os::windows::io::RawHandle, class: Class) -> bool {
    unsafe { winapi::um::processthreadsapi::SetPriorityClass(handle.cast(), class.flag()) != 0 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pane_tree::tests::detail;

    #[test]
    fn only_the_pane_in_front_keeps_normal_in_the_background_mode() {
        let front = Some("a");
        assert_eq!(class_for(Mode::Background, front, "a"), Class::Normal);
        assert_eq!(class_for(Mode::Background, front, "b"), Class::BelowNormal);
        // No Keel window has focus: you are working in something else.
        assert_eq!(class_for(Mode::Background, None, "a"), Class::BelowNormal);
        assert_eq!(class_for(Mode::Always, front, "a"), Class::BelowNormal);
        assert_eq!(class_for(Mode::Never, None, "b"), Class::Normal);
    }

    #[test]
    fn the_mode_reads_as_the_settings_spell_it() {
        let modes: Vec<Mode> =
            serde_json::from_str(r#"["background", "always", "never"]"#).unwrap();
        assert_eq!(modes, [Mode::Background, Mode::Always, Mode::Never]);
    }

    fn at(base: i32, row: ProcessDetail) -> ProcessDetail {
        ProcessDetail {
            base_priority: base,
            ..row
        }
    }

    #[test]
    fn a_walk_changes_only_the_other_class_and_only_inside_the_pane() {
        let rows = vec![
            at(8, detail(1, 0, "keel.exe", 1)),
            at(8, detail(10, 1, "pwsh.exe", 2)),
            at(8, detail(20, 10, "claude.exe", 3)),
            // It chose Idle for itself; it stays Idle.
            at(4, detail(30, 20, "indexer.exe", 4)),
            // Already lowered.
            at(6, detail(31, 20, "node.exe", 5)),
            // Above normal: never touched, never lowered.
            at(10, detail(32, 20, "audio.exe", 6)),
            // Another pane, and Keel itself.
            at(8, detail(40, 1, "pwsh.exe", 7)),
        ];
        let tree = PaneTree::new(&rows);
        let pids = |class| -> Vec<u32> {
            changes(&tree, 10, class)
                .iter()
                .map(|row| row.pid)
                .collect()
        };
        assert_eq!(pids(Class::BelowNormal), [10, 20]);
        assert_eq!(pids(Class::Normal), [31]);
        assert!(changes(&tree, 99, Class::BelowNormal).is_empty());
    }

    #[test]
    fn a_plan_settles_before_it_is_applied() {
        let manager = PriorityManager::default();
        assert!(manager.set(Mode::Background, Some("a".into())));
        assert!(!manager.set(Mode::Background, Some("a".into())));
        assert_eq!(manager.class_for("a"), Class::Normal);
        // A sweep: a few quick changes, and only the last is applied.
        for front in ["b", "c", "d"] {
            manager.set(Mode::Background, Some(front.into()));
        }
        let started = Instant::now();
        let plan = manager.next(0, None);
        assert!(started.elapsed() >= SETTLE);
        assert_eq!(plan.front.as_deref(), Some("d"));
        assert_eq!(plan.revision, 4);
        // Nothing new: only a due recheck returns, with the same plan.
        let due = Instant::now() + Duration::from_millis(20);
        assert_eq!(manager.next(4, Some(due)).revision, 4);
        assert!(Instant::now() >= due);
    }

    /// A process that waits on its input and ends when it closes, so the test
    /// never has to kill anything.
    #[cfg(windows)]
    fn waiting_child() -> std::process::Child {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        std::process::Command::new(format!(r"{root}\System32\sort.exe"))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("sort.exe starts")
    }

    #[cfg(windows)]
    fn class_of(pid: u32) -> u32 {
        use winapi::um::handleapi::CloseHandle;
        use winapi::um::processthreadsapi::{GetPriorityClass, OpenProcess};
        use winapi::um::winnt::PROCESS_QUERY_LIMITED_INFORMATION;
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            assert!(!handle.is_null());
            let class = GetPriorityClass(handle);
            CloseHandle(handle);
            class
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_real_process_changes_class_and_a_reused_pid_is_refused() {
        use std::os::windows::io::AsRawHandle;
        use winapi::um::winbase::{BELOW_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS};

        let mut child = waiting_child();
        let pid = child.id();
        // Through the handle it was started with, as a new shell is.
        assert!(set_handle_class(child.as_raw_handle(), Class::Normal));
        assert_eq!(class_of(pid), NORMAL_PRIORITY_CLASS);

        let rows = crate::procs::process_details();
        let me = rows.iter().find(|row| row.pid == pid).expect("listed");
        assert_eq!(me.base_priority, Class::Normal.base());
        let tree = PaneTree::new(&rows);
        let lowered = changes(&tree, std::process::id(), Class::BelowNormal);
        assert!(lowered.iter().any(|row| row.pid == pid));

        // Not the process the snapshot saw: left alone.
        assert!(!set_class(pid, me.created + 1, Class::BelowNormal));
        assert_eq!(class_of(pid), NORMAL_PRIORITY_CLASS);
        assert!(set_class(pid, me.created, Class::BelowNormal));
        assert_eq!(class_of(pid), BELOW_NORMAL_PRIORITY_CLASS);
        assert!(set_class(pid, me.created, Class::Normal));
        assert_eq!(class_of(pid), NORMAL_PRIORITY_CLASS);

        drop(child.stdin.take());
        let _ = child.wait();
    }
}
