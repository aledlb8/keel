//! What the processes Keel started are costing: the Load view's numbers, and
//! the machine's own two for the status bar's pressure chip.
//!
//! Nothing here runs by itself. The Load view asks for a sample every couple
//! of seconds while it is open and stops asking when it closes; the main
//! window asks for the machine's numbers every few seconds while Keel is in
//! front. The 400 ms agent watcher computes none of it.
//!
//! Every per-process figure comes from one read of the kernel's process list
//! (`procs::process_details`): memory is private bytes, the memory Windows has
//! committed to a process alone — what fills the commit limit — rather than
//! its working set; CPU is user plus kernel time between two reads. The
//! machine's figures are two calls, `GetSystemTimes` and
//! `GlobalMemoryStatusEx`: no WMI, no process started.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::pane_tree::PaneTree;
use crate::procs::ProcessDetail;
use crate::pty::{PanePids, PtyManager};

/// A sample older than this is not measured against: CPU averaged over
/// minutes is not what is happening now.
const STALE: Duration = Duration::from_secs(10);
/// With nothing fresh to measure against, the first sample takes this long.
const FIRST_WINDOW: Duration = Duration::from_millis(500);
/// Process names listed per pane, most numerous first.
const NAMES_KEPT: usize = 6;
/// Console hosts sit beside every console program; nobody chose to run one.
const CONSOLE_HOSTS: &[&str] = &["conhost", "openconsole"];

/// `C:\x\conhost.exe` and `OpenConsole.exe` are console hosts.
fn is_console_host(image: &str) -> bool {
    CONSOLE_HOSTS.contains(&crate::procs::executable_stem(image).as_str())
}

#[derive(Default)]
pub struct LoadManager {
    /// The last Load sample, for the next one's CPU.
    last: Mutex<Option<Baseline>>,
    /// The processor's times at the last pressure reading.
    pressure: Mutex<Option<(Instant, SystemTimes)>>,
}

struct Baseline {
    at: Instant,
    /// Each process's CPU time, by pid and start time.
    cpu: HashMap<(u32, u64), u64>,
    system: Option<SystemTimes>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub processes: u32,
    /// Private bytes, summed.
    pub memory: u64,
    /// Logical processors' worth of time over the interval: 1.5 is one and a
    /// half of them, flat out.
    pub cpu: f64,
}

impl Usage {
    fn add(&mut self, row: &ProcessDetail, cpu: f64) {
        self.processes += 1;
        self.memory += row.private_bytes;
        self.cpu += cpu;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NameCount {
    pub name: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneLoad {
    pub id: String,
    #[serde(flatten)]
    pub usage: Usage,
    /// The most numerous process names in the pane, without `.exe`.
    pub names: Vec<NameCount>,
    /// Processes the agent CLI runs under it, console hosts aside — its MCP
    /// servers and whatever it is running right now. `None` with no agent.
    pub agent_processes: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    /// How busy the whole processor was over the interval, 0 to 1.
    pub cpu: Option<f64>,
    pub logical_processors: u32,
    /// Committed memory and the limit it can grow to (RAM plus page file).
    pub commit_used: u64,
    pub commit_limit: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadSample {
    pub panes: Vec<PaneLoad>,
    /// Keel's own processes: its window and the consoles behind its terminals.
    pub keel: Usage,
    /// Everything Keel started, itself included.
    pub total: Usage,
    pub machine: Machine,
    pub interval_ms: u64,
    /// False where this platform does not report memory and CPU per process.
    pub measured: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pressure {
    /// How busy the processor was since the last reading, 0 to 1; `None` for
    /// the first.
    pub cpu: Option<f64>,
    pub interval_ms: u64,
    pub commit_used: u64,
    pub commit_limit: u64,
}

/// `node.exe` reads as `node`; other names stay as they are.
fn display_name(image: &str) -> &str {
    let len = image.len();
    if len > 4 && image.is_char_boundary(len - 4) && image[len - 4..].eq_ignore_ascii_case(".exe") {
        &image[..len - 4]
    } else {
        image
    }
}

fn top_names(rows: &[&ProcessDetail]) -> Vec<NameCount> {
    let mut counts: HashMap<&str, u32> = HashMap::new();
    for row in rows {
        *counts.entry(display_name(&row.image)).or_default() += 1;
    }
    let mut names: Vec<NameCount> = counts
        .into_iter()
        .map(|(name, count)| NameCount {
            name: name.to_string(),
            count,
        })
        .collect();
    names.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    names.truncate(NAMES_KEPT);
    names
}

/// Each pane's footprint, Keel's own, and the sum of everything under `root`
/// (Keel's process). `before` is each process's CPU time `elapsed` ticks ago;
/// one missing from it started since, so all of its time is new.
fn summarize(
    rows: &[ProcessDetail],
    panes: &[PanePids],
    root: u32,
    before: &HashMap<(u32, u64), u64>,
    elapsed: u64,
) -> (Vec<PaneLoad>, Usage, Usage) {
    let tree = PaneTree::new(rows);
    let cores = |row: &ProcessDetail| {
        let was = before.get(&(row.pid, row.created)).copied().unwrap_or(0);
        row.cpu.saturating_sub(was) as f64 / elapsed.max(1) as f64
    };

    let mut total = Usage::default();
    for row in tree.members(root) {
        total.add(row, cores(row));
    }

    let mut keel = total.clone();
    let mut loads = Vec::new();
    for pane in panes {
        let members = tree.members(pane.shell);
        if members.is_empty() {
            continue;
        }
        let mut usage = Usage::default();
        for row in &members {
            usage.add(row, cores(row));
        }
        keel.processes = keel.processes.saturating_sub(usage.processes);
        keel.memory = keel.memory.saturating_sub(usage.memory);
        keel.cpu = (keel.cpu - usage.cpu).max(0.0);
        let agent_processes = pane
            .agent
            .filter(|agent| members.iter().any(|row| row.pid == *agent))
            .map(|agent| {
                tree.members(agent)
                    .iter()
                    .skip(1)
                    .filter(|row| !is_console_host(&row.image))
                    .count() as u32
            });
        loads.push(PaneLoad {
            id: pane.id.clone(),
            usage,
            names: top_names(&members),
            agent_processes,
        });
    }
    (loads, keel, total)
}

fn cpu_times(rows: &[ProcessDetail]) -> HashMap<(u32, u64), u64> {
    rows.iter()
        .map(|row| ((row.pid, row.created), row.cpu))
        .collect()
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

fn sample(app: &AppHandle) -> LoadSample {
    let manager = app.state::<LoadManager>();
    let panes = app.state::<PtyManager>().pane_pids();
    let mut last = lock(&manager.last);
    let baseline = match last.take().filter(|kept| kept.at.elapsed() <= STALE) {
        Some(kept) => kept,
        None => {
            let rows = crate::procs::process_details();
            let baseline = Baseline {
                at: Instant::now(),
                cpu: cpu_times(&rows),
                system: system_times(),
            };
            std::thread::sleep(FIRST_WINDOW);
            baseline
        }
    };
    let rows = crate::procs::process_details();
    let system = system_times();
    let at = Instant::now();
    let elapsed = at.duration_since(baseline.at);
    let ticks = u64::try_from(elapsed.as_nanos() / 100).unwrap_or(u64::MAX);
    let (panes, keel, total) = summarize(&rows, &panes, std::process::id(), &baseline.cpu, ticks);
    let (commit_used, commit_limit) = commit();
    let machine = Machine {
        cpu: baseline.system.zip(system).and_then(|(a, b)| busy(a, b)),
        logical_processors: logical_processors(),
        commit_used,
        commit_limit,
    };
    let measured = rows.iter().any(|row| row.measured);
    *last = Some(Baseline {
        at,
        cpu: cpu_times(&rows),
        system,
    });
    LoadSample {
        panes,
        keel,
        total,
        machine,
        interval_ms: millis(elapsed),
        measured,
    }
}

fn pressure(manager: &LoadManager) -> Pressure {
    let now = Instant::now();
    let times = system_times();
    let (commit_used, commit_limit) = commit();
    let mut previous = lock(&manager.pressure);
    let (cpu, interval_ms) = match (*previous, times) {
        (Some((at, before)), Some(after)) => (busy(before, after), millis(now - at)),
        _ => (None, 0),
    };
    if let Some(times) = times {
        *previous = Some((now, times));
    }
    Pressure {
        cpu,
        interval_ms,
        commit_used,
        commit_limit,
    }
}

/// While the Load view is open: every pane's footprint, and the machine's.
#[tauri::command(async)]
pub async fn load_sample(app: AppHandle) -> Result<LoadSample, String> {
    crate::blocking::run(move || Ok(sample(&app))).await
}

/// The machine's processor and committed memory, for the pressure chip.
#[tauri::command(async)]
pub async fn system_pressure(app: AppHandle) -> Result<Pressure, String> {
    crate::blocking::run(move || Ok(pressure(&app.state::<LoadManager>()))).await
}

// ---- The machine -----------------------------------------------------------------

/// The processor's idle and total time so far, summed over every logical
/// processor, in 100 ns ticks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SystemTimes {
    idle: u64,
    total: u64,
}

/// The share of the processor that was busy between two readings.
fn busy(before: SystemTimes, after: SystemTimes) -> Option<f64> {
    let total = after.total.checked_sub(before.total)?;
    let idle = after.idle.checked_sub(before.idle)?;
    if total == 0 {
        return None;
    }
    Some((1.0 - idle as f64 / total as f64).clamp(0.0, 1.0))
}

#[cfg(windows)]
fn system_times() -> Option<SystemTimes> {
    use winapi::shared::minwindef::FILETIME;
    use winapi::um::processthreadsapi::GetSystemTimes;

    let ticks =
        |time: FILETIME| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
    unsafe {
        let mut idle = std::mem::zeroed();
        let mut kernel = std::mem::zeroed();
        let mut user = std::mem::zeroed();
        if GetSystemTimes(&mut idle, &mut kernel, &mut user) == 0 {
            return None;
        }
        // Kernel time includes the idle time.
        Some(SystemTimes {
            idle: ticks(idle),
            total: ticks(kernel).saturating_add(ticks(user)),
        })
    }
}

#[cfg(not(windows))]
fn system_times() -> Option<SystemTimes> {
    None
}

/// Committed memory and the commit limit, in bytes; zeros when unknown.
#[cfg(windows)]
fn commit() -> (u64, u64) {
    use winapi::um::sysinfoapi::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) == 0 {
            return (0, 0);
        }
        // "Page file" here is the commit limit: RAM plus every page file.
        let limit = status.ullTotalPageFile;
        (limit.saturating_sub(status.ullAvailPageFile), limit)
    }
}

#[cfg(not(windows))]
fn commit() -> (u64, u64) {
    (0, 0)
}

fn logical_processors() -> u32 {
    #[cfg(windows)]
    {
        use winapi::um::winbase::GetActiveProcessorCount;
        use winapi::um::winnt::ALL_PROCESSOR_GROUPS;
        let count = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
        if count > 0 {
            return count;
        }
    }
    std::thread::available_parallelism()
        .map(|count| u32::try_from(count.get()).unwrap_or(u32::MAX))
        .unwrap_or(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pane_tree::tests::detail;

    fn costing(row: ProcessDetail, memory: u64, cpu: u64) -> ProcessDetail {
        ProcessDetail {
            private_bytes: memory,
            cpu,
            ..row
        }
    }

    fn pane(id: &str, shell: u32, agent: Option<u32>) -> PanePids {
        PanePids {
            id: id.into(),
            shell,
            agent,
        }
    }

    #[test]
    fn each_pane_carries_its_whole_tree_and_keel_keeps_the_rest() {
        let mb = 1 << 20;
        let rows = vec![
            costing(detail(1, 0, "Keel.exe", 1), 100 * mb, 1_000),
            costing(detail(2, 1, "msedgewebview2.exe", 2), 300 * mb, 2_000),
            costing(detail(3, 1, "OpenConsole.exe", 3), 5 * mb, 0),
            costing(detail(10, 1, "pwsh.exe", 10), 80 * mb, 500),
            costing(detail(11, 10, "claude.exe", 11), 400 * mb, 4_000),
            costing(detail(12, 11, "node.exe", 12), 60 * mb, 0),
            costing(detail(13, 11, "node.exe", 13), 60 * mb, 0),
            costing(detail(14, 11, "StudioMCP.exe", 14), 20 * mb, 0),
            costing(detail(15, 12, "conhost.exe", 15), 5 * mb, 0),
            costing(detail(20, 1, "pwsh.exe", 20), 80 * mb, 100),
            // Not Keel's at all.
            costing(detail(99, 0, "chrome.exe", 5), 900 * mb, 9_000),
        ];
        let before = HashMap::from([
            ((1, 1), 500),
            ((2, 2), 1_000),
            ((10, 10), 500),
            ((11, 11), 2_000),
            ((20, 20), 100),
        ]);
        let panes = [
            pane("a", 10, Some(11)),
            pane("b", 20, None),
            pane("gone", 77, None),
        ];
        let (loads, keel, total) = summarize(&rows, &panes, 1, &before, 1_000);

        assert_eq!(loads.len(), 2, "a pane with no running shell is left out");
        let a = &loads[0];
        assert_eq!(a.id, "a");
        assert_eq!(a.usage.processes, 6);
        assert_eq!(a.usage.memory, 625 * mb);
        // claude used 2,000 ticks of 1,000: two processors' worth.
        assert!((a.usage.cpu - 2.0).abs() < 1e-9);
        let names: Vec<(&str, u32)> = a
            .names
            .iter()
            .map(|name| (name.name.as_str(), name.count))
            .collect();
        assert_eq!(
            names,
            [
                ("node", 2),
                ("claude", 1),
                ("conhost", 1),
                ("pwsh", 1),
                ("StudioMCP", 1)
            ]
        );
        // Two node servers and StudioMCP; the console host does not count.
        assert_eq!(a.agent_processes, Some(3));
        let b = &loads[1];
        assert_eq!((b.usage.processes, b.agent_processes), (1, None));
        assert_eq!(b.usage.cpu, 0.0);

        assert_eq!(total.processes, 10);
        assert_eq!(total.memory, 1_110 * mb);
        assert!((total.cpu - 3.5).abs() < 1e-9);
        assert_eq!(keel.processes, 3);
        assert_eq!(keel.memory, 405 * mb);
        assert!((keel.cpu - 1.5).abs() < 1e-9);
    }

    #[test]
    fn an_agent_from_another_pane_is_not_counted_here() {
        let rows = vec![
            detail(1, 0, "Keel.exe", 1),
            detail(10, 1, "pwsh.exe", 2),
            detail(20, 1, "pwsh.exe", 3),
            detail(21, 20, "claude.exe", 4),
        ];
        let (loads, _, _) = summarize(&rows, &[pane("a", 10, Some(21))], 1, &HashMap::new(), 1);
        assert_eq!(loads[0].agent_processes, None);
    }

    #[test]
    fn console_hosts_are_named_as_such() {
        assert!(is_console_host("conhost.exe"));
        assert!(is_console_host(r"C:\Windows\System32\OpenConsole.exe"));
        assert!(!is_console_host("node.exe"));
    }

    #[test]
    fn names_lose_exe_and_nothing_else() {
        assert_eq!(display_name("node.exe"), "node");
        assert_eq!(display_name("StudioMCP.EXE"), "StudioMCP");
        assert_eq!(display_name("python3.12"), "python3.12");
        assert_eq!(display_name(".exe"), ".exe");
    }

    #[test]
    fn busy_is_the_share_of_time_not_idle() {
        let before = SystemTimes {
            idle: 100,
            total: 1_000,
        };
        let after = SystemTimes {
            idle: 150,
            total: 1_200,
        };
        assert!((busy(before, after).unwrap() - 0.75).abs() < 1e-9);
        assert_eq!(busy(before, before), None);
        assert_eq!(busy(after, before), None);
    }

    #[cfg(windows)]
    #[test]
    fn the_machine_reports_its_processor_and_commit() {
        let first = system_times().expect("system times");
        std::thread::sleep(Duration::from_millis(20));
        let second = system_times().expect("system times");
        assert!(second.total >= first.total && second.idle >= first.idle);
        let (used, limit) = commit();
        assert!(used > 0 && used < limit, "{used} of {limit}");
        assert!(logical_processors() >= 1);
    }

    #[cfg(windows)]
    #[test]
    fn pressure_has_no_cpu_until_there_is_something_to_compare() {
        let manager = LoadManager::default();
        let first = pressure(&manager);
        assert_eq!(first.cpu, None);
        assert!(first.commit_limit > 0);
        std::thread::sleep(Duration::from_millis(50));
        let second = pressure(&manager);
        assert!(second.interval_ms >= 40);
        if let Some(cpu) = second.cpu {
            assert!((0.0..=1.0).contains(&cpu));
        }
    }
}
