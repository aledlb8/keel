//! The activity trail: following each live agent's own record of its
//! conversation, so the board, the switcher and the sidebar can say what it
//! is doing without anyone opening its pane.
//!
//! The window names the panes to follow (`trail_follow`) whenever that set
//! changes: a conversation linked or switched (`/clear`, `/new`, a resume), an
//! agent started or gone. Only panes whose CLI keeps a file Keel can read are
//! followed — Claude Code, Codex and Grok; opencode's conversation comes out
//! only by running it, so its panes have no trail.
//!
//! One thread serves every pane. About once a second it looks at each file's
//! size, which costs a `stat`; only when a file has grown does it read, from
//! where the last read stopped, and only complete lines (a line still being
//! written is read whole next time). A file that shrank, or whose first bytes
//! or creation time changed, was replaced, and is read afresh. The lines go
//! to `trail_read`, and the main window hears `trail:update` when a pane's
//! summary changes, at most about once a second per pane.
//!
//! Nothing here takes a lock the terminals use, starts a process, or writes
//! anything down: the transcript stays where the CLI put it.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::handoff_read::Format;
use crate::trail_read::{Summary, Tracker};

const POLL: Duration = Duration::from_secs(1);
/// The most often one pane's summary is sent.
const EMIT_EVERY: Duration = Duration::from_millis(900);
/// A conversation file that is not there yet (the CLI writes it with the
/// first message) is looked for again after this long.
const LOOK_AGAIN: Duration = Duration::from_secs(5);
/// A conversation already under way is read from this far before its end:
/// the current turn of almost any session, without parsing a long one from
/// its start. A turn longer than this lists only the files in its tail.
const TAIL_START: u64 = 4 * 1024 * 1024;
/// How much of a file's start is compared to tell a replaced file from one
/// that grew.
const HEAD: usize = 256;
const MAX_PANES: usize = 64;
/// Claude Code's model catalogue is a few hundred kilobytes; anything far
/// bigger under that name is not it.
const CATALOGUE_BYTES: u64 = 4 * 1024 * 1024;

/// One pane to follow, as the window describes it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowSpec {
    pub pane_id: String,
    pub agent_id: String,
    #[serde(default)]
    pub account_id: Option<String>,
    pub session_id: String,
    /// Where the agent runs.
    pub cwd: String,
    /// The project folder, which paths are given relative to.
    pub root: String,
}

impl FollowSpec {
    fn valid(&self) -> bool {
        let account_ok = self.account_id.as_deref().is_none_or(|id| {
            !id.is_empty()
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        });
        Format::of(&self.agent_id).is_some()
            && crate::sessions::is_session_id(&self.session_id)
            && account_ok
            && !self.pane_id.is_empty()
            && self.pane_id.len() <= 128
            && crate::roots::is_under_registered(Path::new(&self.cwd))
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrailUpdate<'a> {
    id: &'a str,
    /// Which conversation this is about, so a late update for one the pane
    /// has left is ignored.
    session_id: &'a str,
    trail: &'a Summary,
}

#[derive(Default)]
pub struct TrailManager {
    shared: Arc<Shared>,
}

#[derive(Default)]
struct Shared {
    wanted: Mutex<Wanted>,
    wake: Condvar,
}

#[derive(Default)]
struct Wanted {
    revision: u64,
    panes: Vec<FollowSpec>,
    running: bool,
    /// The window's number for the set in `panes`. Calls are checked against
    /// the registered roots before the lock is taken, so two sent a moment
    /// apart can arrive the other way round; the older must not win.
    call: u64,
}

impl Wanted {
    /// Take `panes` as the set to follow, unless a later call already gave
    /// one. True when what is followed changed.
    fn accept(&mut self, call: u64, panes: Vec<FollowSpec>) -> bool {
        if call <= self.call {
            return false;
        }
        self.call = call;
        if self.panes == panes {
            return false;
        }
        self.panes = panes;
        self.revision += 1;
        true
    }
}

impl TrailManager {
    fn follow(&self, app: &AppHandle, call: u64, panes: Vec<FollowSpec>) {
        let Ok(mut wanted) = self.shared.wanted.lock() else {
            return;
        };
        if !wanted.accept(call, panes) {
            return;
        }
        let start = !wanted.running && !wanted.panes.is_empty();
        wanted.running |= start;
        drop(wanted);
        self.shared.wake.notify_all();
        if start {
            let app = app.clone();
            let shared = Arc::clone(&self.shared);
            let spawned = std::thread::Builder::new()
                .name("keel-trail".into())
                .spawn(move || run(&app, &shared));
            if spawned.is_err() {
                if let Ok(mut wanted) = self.shared.wanted.lock() {
                    wanted.running = false;
                }
            }
        }
    }
}

/// Follow exactly these panes; any others stop being followed. `call` grows
/// with every call the window makes; one older than the last taken is stale.
#[tauri::command]
pub async fn trail_follow(app: AppHandle, call: u64, panes: Vec<FollowSpec>) {
    let panes: Vec<FollowSpec> = panes
        .into_iter()
        .filter(FollowSpec::valid)
        .take(MAX_PANES)
        .collect();
    app.state::<TrailManager>().follow(&app, call, panes);
}

fn run(app: &AppHandle, shared: &Shared) {
    let mut tails: HashMap<String, Tail> = HashMap::new();
    let mut revision = 0;
    loop {
        let changed = {
            let Ok(wanted) = shared.wanted.lock() else {
                return;
            };
            (wanted.revision != revision).then(|| (wanted.revision, wanted.panes.clone()))
        };
        if let Some((now, panes)) = changed {
            revision = now;
            reconcile(&mut tails, &panes);
        }
        for tail in tails.values_mut() {
            tail.poll(app);
            if let Some(summary) = tail.due(Instant::now()) {
                let _ = app.emit_to(
                    crate::pty::MAIN_WINDOW,
                    "trail:update",
                    TrailUpdate {
                        id: &tail.spec.pane_id,
                        session_id: &tail.spec.session_id,
                        trail: &summary,
                    },
                );
            }
        }
        // Wait out the interval, or until the window names other panes.
        let Ok(wanted) = shared.wanted.lock() else {
            return;
        };
        let unchanged = |wanted: &mut Wanted| wanted.revision == revision;
        if tails.is_empty() {
            drop(shared.wake.wait_while(wanted, unchanged));
        } else {
            drop(shared.wake.wait_timeout_while(wanted, POLL, unchanged));
        }
    }
}

/// Keep the panes still wanted as they were, start the new ones, and start
/// over for one whose conversation or folder changed.
fn reconcile(tails: &mut HashMap<String, Tail>, panes: &[FollowSpec]) {
    tails.retain(|id, tail| {
        panes
            .iter()
            .any(|spec| &spec.pane_id == id && *spec == tail.spec)
    });
    for spec in panes {
        if tails.contains_key(&spec.pane_id) {
            continue;
        }
        if let Some(format) = Format::of(&spec.agent_id) {
            tails.insert(spec.pane_id.clone(), Tail::new(spec.clone(), format));
        }
    }
}

/// One pane's conversation file, and how far into it Keel has read.
struct Tail {
    spec: FollowSpec,
    format: Format,
    /// The CLI's config home for this pane's login.
    home: Option<PathBuf>,
    file: Option<PathBuf>,
    looked: Option<Instant>,
    /// Where a file first followed partway through starts being read.
    start_back: u64,
    head: Option<Vec<u8>>,
    created: Option<SystemTime>,
    offset: u64,
    /// Reading began partway through the file, inside a line.
    mid_line: bool,
    read_once: bool,
    tracker: Tracker,
    /// Grok's `signals.json`, as of when it was last read.
    signals: Option<SystemTime>,
    /// Claude: the model whose window was last looked up.
    window_of: Option<String>,
    dirty: bool,
    sent: Option<Summary>,
    sent_at: Option<Instant>,
}

impl Tail {
    fn new(spec: FollowSpec, format: Format) -> Self {
        let tracker = Tracker::new(format, &spec.root, &spec.cwd);
        Self {
            spec,
            format,
            home: None,
            file: None,
            looked: None,
            start_back: TAIL_START,
            head: None,
            created: None,
            offset: 0,
            mid_line: false,
            read_once: false,
            tracker,
            signals: None,
            window_of: None,
            dirty: false,
            sent: None,
            sent_at: None,
        }
    }

    fn poll(&mut self, app: &AppHandle) {
        if self.file.is_none() {
            if self.looked.is_some_and(|at| at.elapsed() < LOOK_AGAIN) {
                return;
            }
            self.looked = Some(Instant::now());
            self.home = crate::usage::config_home(
                app,
                &self.spec.agent_id,
                self.spec.account_id.as_deref(),
            );
            self.file = self
                .home
                .as_deref()
                .and_then(|home| locate(self.format, home, &self.spec));
        }
        if let Some(file) = self.file.clone() {
            self.poll_file(&file);
        }
    }

    fn poll_file(&mut self, file: &Path) {
        if !self.read(file) {
            // Gone: archived, or deleted. Look for it again in a while.
            self.file = None;
            self.looked = Some(Instant::now());
            return;
        }
        match self.format {
            Format::Grok => self.grok_signals(file),
            Format::Claude => self.claude_window(),
            Format::Codex => {}
        }
    }

    /// Read whatever complete lines the file has gained. False when the
    /// file is not there.
    fn read(&mut self, path: &Path) -> bool {
        let Ok(meta) = std::fs::metadata(path) else {
            return false;
        };
        let len = meta.len();
        let created = meta.created().ok();
        let known = self.head.is_some();
        let recreated = known
            && (len < self.offset
                || matches!((created, self.created), (Some(now), Some(before)) if now != before));
        if known && !recreated && len == self.offset {
            return true;
        }
        let Ok(mut file) = File::open(path) else {
            // Held open by the CLI for a moment: next time.
            return true;
        };
        let mut head = Vec::with_capacity(HEAD);
        if (&mut file)
            .take(HEAD as u64)
            .read_to_end(&mut head)
            .is_err()
        {
            return true;
        }
        let rewritten = self.head.as_ref().is_some_and(|before| {
            let same = before.len().min(head.len());
            before[..same] != head[..same]
        });
        if !known || recreated || rewritten {
            self.restart(len);
        }
        self.head = Some(head);
        self.created = created;
        self.read_once = true;
        if len <= self.offset || file.seek(SeekFrom::Start(self.offset)).is_err() {
            return true;
        }
        let mut bytes = Vec::new();
        if file
            .take(len - self.offset)
            .read_to_end(&mut bytes)
            .is_err()
        {
            return true;
        }
        let Some(end) = bytes.iter().rposition(|byte| *byte == b'\n') else {
            return true;
        };
        let complete = &bytes[..=end];
        self.offset += complete.len() as u64;
        let mut lines = complete.split(|byte| *byte == b'\n');
        if std::mem::take(&mut self.mid_line) {
            lines.next();
        }
        for line in lines.filter(|line| !line.is_empty()) {
            self.tracker.line(&String::from_utf8_lossy(line));
        }
        self.dirty = true;
        true
    }

    /// A different file, or the first look at this one.
    fn restart(&mut self, len: u64) {
        self.tracker = Tracker::new(self.format, &self.spec.root, &self.spec.cwd);
        self.offset = len.saturating_sub(self.start_back);
        self.mid_line = self.offset > 0;
        self.signals = None;
        self.window_of = None;
        self.dirty = true;
    }

    /// Grok keeps how full its context is beside the stream, in
    /// `signals.json`, rewritten as the session goes.
    fn grok_signals(&mut self, file: &Path) {
        let path = file.with_file_name("signals.json");
        let Ok(modified) = std::fs::metadata(&path).and_then(|meta| meta.modified()) else {
            return;
        };
        if self.signals == Some(modified) {
            return;
        }
        self.signals = Some(modified);
        let Some(signals) = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        else {
            return;
        };
        if let Some(used) = signals.get("contextTokensUsed").and_then(Value::as_u64) {
            let window = signals.get("contextWindowTokens").and_then(Value::as_u64);
            self.tracker.set_context(used, window);
            self.dirty = true;
        }
    }

    /// Claude's transcript names the model but not its window. Claude Code's
    /// own model catalogue does.
    fn claude_window(&mut self) {
        let Some(model) = self.tracker.model().map(str::to_owned) else {
            return;
        };
        if self.window_of.as_deref() == Some(model.as_str()) {
            return;
        }
        let window = self
            .home
            .as_deref()
            .and_then(|home| catalogue_window(home, &model));
        self.window_of = Some(model);
        self.tracker.set_window(window);
        self.dirty = true;
    }

    /// The summary to send now, if it changed and the pane has not been
    /// heard from in the last `EMIT_EVERY`.
    fn due(&mut self, now: Instant) -> Option<Summary> {
        if !self.read_once || !self.dirty {
            return None;
        }
        if self
            .sent_at
            .is_some_and(|at| now.duration_since(at) < EMIT_EVERY)
        {
            return None;
        }
        self.dirty = false;
        let summary = self.tracker.summary();
        if self.sent.as_ref() == Some(&summary) {
            return None;
        }
        self.sent = Some(summary.clone());
        self.sent_at = Some(now);
        Some(summary)
    }
}

fn locate(format: Format, home: &Path, spec: &FollowSpec) -> Option<PathBuf> {
    match format {
        Format::Claude => {
            crate::handoff::claude_transcript(home, Path::new(&spec.cwd), &spec.session_id)
        }
        Format::Codex => crate::handoff::codex_rollout(home, &spec.session_id),
        Format::Grok => crate::handoff::grok_updates(home, &spec.cwd, &spec.session_id),
    }
}

/// The input limit Claude Code's cached model catalogue
/// (`cache/model-catalog/*.json`) gives this exact model id, newest file
/// first. `None` when no catalogue names it: a guess would be worse.
fn catalogue_window(home: &Path, model: &str) -> Option<u64> {
    let mut files: Vec<(SystemTime, PathBuf)> =
        std::fs::read_dir(home.join("cache").join("model-catalog"))
            .ok()?
            .flatten()
            .filter_map(|entry| {
                let meta = entry.metadata().ok()?;
                let path = entry.path();
                let json = path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
                (meta.is_file() && json && meta.len() <= CATALOGUE_BYTES)
                    .then_some((meta.modified().ok()?, path))
            })
            .collect();
    files.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
    files.iter().find_map(|(_, path)| {
        let catalogue: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        model_window(&catalogue, model)
    })
}

fn model_window(catalogue: &Value, model: &str) -> Option<u64> {
    catalogue
        .pointer("/catalog/config/models")
        .or_else(|| catalogue.get("models"))?
        .as_array()?
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(model))?
        .pointer("/runtime/max_input_tokens")
        .and_then(Value::as_u64)
        .filter(|window| *window > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trail_read::{Act, Context, Now};
    use std::io::Write;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keel-trail-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tail(format: Format, root: &str) -> Tail {
        let agent = match format {
            Format::Claude => "claude",
            Format::Codex => "codex",
            Format::Grok => "grok",
        };
        Tail::new(
            FollowSpec {
                pane_id: "p1".into(),
                agent_id: agent.into(),
                account_id: None,
                session_id: "s1".into(),
                cwd: root.into(),
                root: root.into(),
            },
            format,
        )
    }

    fn append(path: &Path, text: &str) {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    /// Everything a poll would send, ignoring the once-a-second limit.
    fn sent(tail: &mut Tail) -> Option<Summary> {
        tail.sent_at = None;
        tail.due(Instant::now())
    }

    #[test]
    fn claude_is_read_a_complete_line_at_a_time() {
        let dir = scratch("claude");
        let file = dir.join("s1.jsonl");
        let root = dir.to_string_lossy().into_owned();
        let edit = serde_json::json!({
            "type": "assistant", "uuid": "a1",
            "message": {"model": "claude-opus-5-5", "content": [{
                "type": "tool_use", "id": "t1", "name": "Edit",
                "input": {"file_path": dir.join("src").join("app.ts"), "old_string": "a", "new_string": "b"},
            }], "usage": {"input_tokens": 5, "cache_read_input_tokens": 995, "output_tokens": 0}},
        })
        .to_string();
        append(
            &file,
            &format!(
                "{}\n{{\"type\":\"future-thing\"}}\n{edit}\n{{\"type\":\"user\",\"uuid\":\"r1\",\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"tool_res",
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"Fix it"}}"#
            ),
        );
        // Claude Code's catalogue gives the window.
        let home = dir.join("home");
        std::fs::create_dir_all(home.join("cache").join("model-catalog")).unwrap();
        std::fs::write(
            home.join("cache").join("model-catalog").join("c.json"),
            r#"{"catalog":{"config":{"models":[{"id":"claude-opus-5-5","runtime":{"max_input_tokens":1000000}}]}}}"#,
        )
        .unwrap();
        let mut tail = tail(Format::Claude, &root);
        tail.home = Some(home);
        tail.poll_file(&file);
        let summary = sent(&mut tail).expect("the first read is sent");
        assert_eq!(
            summary.now,
            Some(Now {
                act: Act::Edit,
                target: Some("src/app.ts".into()),
                count: 1
            }),
            "the half-written result is not read yet"
        );
        assert_eq!(
            summary.context,
            Some(Context {
                used: 1000,
                window: Some(1_000_000)
            })
        );
        // Nothing new, nothing sent.
        tail.poll_file(&file);
        assert_eq!(sent(&mut tail), None);

        append(
            &file,
            "ult\",\"tool_use_id\":\"t1\",\"content\":\"ok\"}]}}\n",
        );
        tail.poll_file(&file);
        let summary = sent(&mut tail).unwrap();
        assert_eq!(summary.now, None);
        assert_eq!(summary.files, ["src/app.ts"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_replaced_file_is_read_afresh() {
        let dir = scratch("replaced");
        let file = dir.join("rollout.jsonl");
        let root = dir.to_string_lossy().into_owned();
        let long_call = format!(
            r#"{{"type":"response_item","payload":{{"type":"function_call","call_id":"c1","name":"shell","arguments":"{{\"command\":[\"bash\",\"-lc\",\"cargo test {}\"]}}"}}}}"#,
            "x".repeat(200)
        );
        append(&file, &format!("{long_call}\n"));
        let mut tail = tail(Format::Codex, &root);
        tail.poll_file(&file);
        assert_eq!(
            sent(&mut tail)
                .and_then(|summary| summary.now)
                .map(|now| now.act),
            Some(Act::Run)
        );

        // /new wrote a new, shorter file under the same name.
        std::fs::write(
            &file,
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"last_token_usage\":{\"total_tokens\":9},\"model_context_window\":100}}}\n",
        )
        .unwrap();
        tail.poll_file(&file);
        let summary = sent(&mut tail).unwrap();
        assert_eq!(summary.now, None, "the old file's call is forgotten");
        assert_eq!(
            summary.context,
            Some(Context {
                used: 9,
                window: Some(100)
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_long_conversation_is_read_from_near_its_end() {
        let dir = scratch("tail");
        let file = dir.join("updates.jsonl");
        let root = dir.to_string_lossy().into_owned();
        let update =
            |body: &str| format!(r#"{{"method":"session/update","params":{{"update":{body}}}}}"#);
        let old = update(
            r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"old news"}}"#,
        );
        let mut text = String::new();
        for _ in 0..50 {
            text.push_str(&old);
            text.push('\n');
        }
        text.push_str(&update(
            r#"{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"Next"}}"#,
        ));
        text.push('\n');
        text.push_str(&update(r#"{"sessionUpdate":"tool_call","toolCallId":"r","title":"read_file","rawInput":{"target_file":"README.md"},"_meta":{"x.ai/tool":{"name":"read_file"}}}"#));
        text.push('\n');
        append(&file, &text);
        std::fs::write(
            dir.join("signals.json"),
            r#"{"contextTokensUsed":128000,"contextWindowTokens":256000}"#,
        )
        .unwrap();
        let mut tail = tail(Format::Grok, &root);
        // Start inside the last few hundred bytes: the fragment it lands in
        // is skipped, and the lines after it are read.
        tail.start_back = 600;
        tail.poll_file(&file);
        let summary = sent(&mut tail).unwrap();
        assert_eq!(
            summary.now,
            Some(Now {
                act: Act::Read,
                target: Some("README.md".into()),
                count: 1
            })
        );
        assert_eq!(summary.said, None, "the new turn cleared what came before");
        assert_eq!(
            summary.context,
            Some(Context {
                used: 128_000,
                window: Some(256_000)
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pane_is_heard_from_at_most_once_a_second() {
        let dir = scratch("throttle");
        let file = dir.join("s1.jsonl");
        let root = dir.to_string_lossy().into_owned();
        let said = |text: &str| {
            serde_json::json!({"type": "assistant", "uuid": text, "message": {"content": [{"type": "text", "text": text}]}})
                .to_string()
                + "\n"
        };
        append(&file, &said("one"));
        let mut tail = tail(Format::Claude, &root);
        let start = Instant::now();
        tail.poll_file(&file);
        assert!(tail.due(start).is_some());
        append(&file, &said("two"));
        tail.poll_file(&file);
        assert_eq!(tail.due(start + Duration::from_millis(100)), None);
        let later = tail.due(start + EMIT_EVERY).unwrap();
        assert_eq!(later.said.as_deref(), Some("two"), "held back, not lost");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn panes_are_kept_started_and_restarted_as_the_window_asks() {
        let spec = |pane: &str, session: &str| FollowSpec {
            pane_id: pane.into(),
            agent_id: "codex".into(),
            account_id: None,
            session_id: session.into(),
            cwd: "/p".into(),
            root: "/p".into(),
        };
        let mut tails = HashMap::new();
        reconcile(&mut tails, &[spec("a", "s1"), spec("b", "s2")]);
        tails.get_mut("a").unwrap().offset = 42;
        reconcile(&mut tails, &[spec("a", "s1"), spec("b", "s3")]);
        assert_eq!(tails["a"].offset, 42, "unchanged panes keep their place");
        assert_eq!(tails["b"].spec.session_id, "s3");
        reconcile(&mut tails, &[]);
        assert!(tails.is_empty());
    }

    #[test]
    fn a_call_that_arrives_after_a_later_one_is_ignored() {
        let spec = |pane: &str, session: &str| FollowSpec {
            pane_id: pane.into(),
            agent_id: "codex".into(),
            account_id: None,
            session_id: session.into(),
            cwd: "/p".into(),
            root: "/p".into(),
        };
        let mut wanted = Wanted::default();
        assert!(wanted.accept(10, vec![spec("a", "s1")]));
        // Sent second, with the conversation /new started; it lands first.
        assert!(wanted.accept(12, vec![spec("a", "s2")]));
        // The first call's checks took longer, and it lands after.
        assert!(!wanted.accept(11, vec![spec("a", "s1")]));
        assert_eq!(wanted.panes, vec![spec("a", "s2")]);
        assert_eq!(wanted.revision, 2);
        // The same set again changes nothing, but is still the latest call.
        assert!(!wanted.accept(13, vec![spec("a", "s2")]));
        assert!(!wanted.accept(12, vec![]));
        assert!(wanted.accept(14, vec![]));
    }

    /// Reads real conversation files on this machine. Not run by default: set
    /// KEEL_TRAIL_REAL to `agent=home=file=root`, `;`-separated.
    #[test]
    #[ignore]
    fn follow_real_sessions() {
        let Ok(list) = std::env::var("KEEL_TRAIL_REAL") else {
            return;
        };
        for entry in list.split(';') {
            let parts: Vec<&str> = entry.splitn(4, '=').collect();
            let [agent, home, file, root] = parts[..] else {
                panic!("bad entry {entry}");
            };
            let format = Format::of(agent).unwrap();
            let mut tail = tail(format, root);
            tail.home = Some(PathBuf::from(home));
            let started = Instant::now();
            tail.poll_file(Path::new(file));
            let summary = sent(&mut tail).unwrap_or_default();
            println!(
                "{agent}: read in {:?}; now {:?}; said {} chars; context {:?}; {} files",
                started.elapsed(),
                summary.now.map(|now| (now.act, now.count)),
                summary.said.map_or(0, |said| said.chars().count()),
                summary.context,
                summary.files.len(),
            );
        }
    }

    #[test]
    fn only_an_exact_model_has_a_window() {
        let catalogue = serde_json::json!({"catalog": {"config": {"models": [
            {"id": "claude-opus-5-5", "runtime": {"max_input_tokens": 1_000_000}},
            {"id": "claude-haiku-4-5", "runtime": {}},
        ]}}});
        assert_eq!(model_window(&catalogue, "claude-opus-5-5"), Some(1_000_000));
        assert_eq!(model_window(&catalogue, "claude-opus-5"), None);
        assert_eq!(model_window(&catalogue, "claude-haiku-4-5"), None);
    }
}
