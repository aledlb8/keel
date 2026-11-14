//! Which processes belong to a pane: its shell and everything descended from it.
//!
//! Built once per process snapshot and asked once per pane. A parent id alone
//! is not proof of parentage: Windows reuses pids, and a process whose parent
//! exited goes on naming that pid. A child never starts before its parent, so a
//! "child" that is older than the process now holding its parent's pid is not
//! one. That check is what keeps a priority change or a footprint from reaching
//! a program that merely inherited a dead shell's number.

use std::collections::{HashMap, HashSet};

use crate::procs::ProcessDetail;

pub struct PaneTree<'a> {
    rows: &'a [ProcessDetail],
    by_pid: HashMap<u32, usize>,
    children: HashMap<u32, Vec<usize>>,
}

impl<'a> PaneTree<'a> {
    pub fn new(rows: &'a [ProcessDetail]) -> Self {
        let mut by_pid = HashMap::with_capacity(rows.len());
        let mut children: HashMap<u32, Vec<usize>> = HashMap::new();
        for (index, row) in rows.iter().enumerate() {
            if row.pid == 0 {
                continue;
            }
            by_pid.insert(row.pid, index);
            if row.pid != row.parent {
                children.entry(row.parent).or_default().push(index);
            }
        }
        Self {
            rows,
            by_pid,
            children,
        }
    }

    /// `root` and every process descended from it, parents before children.
    /// Empty when `root` is not running.
    pub fn members(&self, root: u32) -> Vec<&'a ProcessDetail> {
        let Some(&start) = self.by_pid.get(&root) else {
            return Vec::new();
        };
        let mut members = vec![&self.rows[start]];
        let mut seen = HashSet::from([root]);
        let mut next = 0;
        while next < members.len() {
            let parent = members[next];
            next += 1;
            let Some(kids) = self.children.get(&parent.pid) else {
                continue;
            };
            for &index in kids {
                let child = &self.rows[index];
                if !started_after(child, parent) || !seen.insert(child.pid) {
                    continue;
                }
                members.push(child);
            }
        }
        members
    }
}

/// A child cannot start before its parent. Unknown times (zero) are believed.
fn started_after(child: &ProcessDetail, parent: &ProcessDetail) -> bool {
    child.created == 0 || parent.created == 0 || child.created >= parent.created
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn detail(pid: u32, parent: u32, image: &str, created: u64) -> ProcessDetail {
        ProcessDetail {
            pid,
            parent,
            image: image.into(),
            created,
            base_priority: 8,
            measured: true,
            ..ProcessDetail::default()
        }
    }

    fn pids(members: &[&ProcessDetail]) -> Vec<u32> {
        members.iter().map(|row| row.pid).collect()
    }

    #[test]
    fn a_pane_is_its_shell_and_everything_under_it() {
        let rows = vec![
            detail(1, 0, "keel.exe", 10),
            detail(10, 1, "pwsh.exe", 20),
            detail(11, 1, "pwsh.exe", 21),
            detail(20, 10, "claude.exe", 30),
            detail(30, 20, "node.exe", 40),
            detail(31, 20, "python.exe", 41),
            detail(40, 11, "codex.exe", 50),
        ];
        let tree = PaneTree::new(&rows);
        assert_eq!(pids(&tree.members(10)), [10, 20, 30, 31]);
        assert_eq!(pids(&tree.members(11)), [11, 40]);
        assert!(tree.members(99).is_empty());
    }

    #[test]
    fn a_process_older_than_its_named_parent_is_someone_elses() {
        // 500 took the pid of a long-dead process that started 7; 7 is not its child.
        let rows = vec![
            detail(500, 1, "pwsh.exe", 1_000),
            detail(7, 500, "unrelated.exe", 900),
            detail(8, 500, "node.exe", 1_100),
            detail(9, 7, "child-of-unrelated.exe", 1_200),
        ];
        let tree = PaneTree::new(&rows);
        assert_eq!(pids(&tree.members(500)), [500, 8]);
    }

    #[test]
    fn a_loop_in_the_parent_ids_ends() {
        let rows = vec![
            detail(2, 3, "a.exe", 0),
            detail(3, 2, "b.exe", 0),
            detail(4, 4, "self.exe", 0),
        ];
        let tree = PaneTree::new(&rows);
        assert_eq!(pids(&tree.members(2)), [2, 3]);
        assert_eq!(pids(&tree.members(4)), [4]);
    }
}
