//! What a live agent is doing, read from its own record of the conversation.
//!
//! `trail` follows the file as it grows and hands each complete line here.
//! The records go through the same parsing a handoff uses (`handoff_read`'s
//! `Feed`), and come out as a small summary for the pane:
//!
//! - **now**: the tool call in flight, as an act and its target (`edit`,
//!   `src/state/store.ts`), or how many calls of one act are running at once;
//!   nothing when no call is waiting, which the window reads as thinking;
//! - **said**: the first line of the last thing the agent said;
//! - **context**: tokens in the context window after the latest request, and
//!   the window's size when the CLI wrote it down somewhere Keel can read;
//! - **files**: what the agent wrote or edited this turn, relative to the
//!   project, oldest first.
//!
//! The words a person reads ("Editing …", "Reading 3 files") are the
//! window's (`src/lib/trail.ts`). Nothing here is logged or kept.

use serde::Serialize;
use serde_json::Value;

use crate::handoff_read::{Feed, Format, Item, Tool, INTERRUPTED};

/// What a tool call does, in the few kinds a person tells apart at a glance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Act {
    Edit,
    Write,
    Read,
    Run,
    Search,
    Find,
    List,
    Fetch,
    Web,
    Agent,
    Ask,
    Plan,
    Wait,
    Tool,
}

impl Act {
    /// Acts whose target is a path, made relative to the project.
    fn on_path(self) -> bool {
        matches!(self, Act::Edit | Act::Write | Act::Read | Act::List)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Now {
    pub act: Act,
    /// What it acts on, when exactly one call of this act is running.
    pub target: Option<String>,
    /// How many calls of this act are running.
    pub count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Context {
    pub used: u64,
    /// `None` when no file the CLI keeps says how big its window is.
    pub window: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Summary {
    pub now: Option<Now>,
    pub said: Option<String>,
    pub context: Option<Context>,
    pub files: Vec<String>,
}

/// Files listed for one turn. A turn that touches more is summed up by the
/// newest ones.
pub const MAX_FILES: usize = 20;
/// Long enough for any line a row can show; the window cuts it to fit.
const SAID_CHARS: usize = 200;
const TARGET_CHARS: usize = 160;
/// Grok streams a message in chunks; the first line is all that is kept.
const STREAM_CHARS: usize = 4096;

/// One pane's conversation, folded into a `Summary` as lines arrive.
#[derive(Debug)]
pub struct Tracker {
    format: Format,
    feed: Feed,
    /// The project folder, which files and paths are given relative to.
    root: String,
    /// Where the agent runs, which relative paths in its calls start from.
    cwd: String,
    said: Option<String>,
    /// Grok: the message being streamed, while its chunks keep coming.
    streaming: Option<String>,
    files: Vec<String>,
    used: Option<u64>,
    window: Option<u64>,
    /// Codex reports each file change it made; once it has, those reports
    /// are the record of what changed, not patches read out of scripts.
    reports_changes: bool,
}

impl Tracker {
    pub fn new(format: Format, root: &str, cwd: &str) -> Self {
        Self {
            format,
            feed: Feed::new(format),
            root: root.to_string(),
            cwd: cwd.to_string(),
            said: None,
            streaming: None,
            files: Vec::new(),
            used: None,
            window: None,
            reports_changes: false,
        }
    }

    /// One complete line of the conversation file. Anything that is not a
    /// record Keel knows is skipped.
    pub fn line(&mut self, line: &str) {
        let Ok(record) = serde_json::from_str::<Value>(line.trim()) else {
            return;
        };
        self.feed.record(&record);
        for item in self.feed.take(ends_turn) {
            self.item(item);
        }
        self.extras(&record);
    }

    /// The model the latest request went to, for looking up its window.
    pub fn model(&self) -> Option<&str> {
        self.feed.model()
    }

    /// The window of the model in use, looked up somewhere other than the
    /// conversation file (Claude Code's model catalogue). `None` is unknown.
    pub fn set_window(&mut self, window: Option<u64>) {
        self.window = window;
    }

    /// Context use reported beside the conversation file (Grok's signals).
    pub fn set_context(&mut self, used: u64, window: Option<u64>) {
        self.used = Some(used);
        self.keep_window(window);
    }

    /// A window a record names. One that names none leaves it as it was.
    fn keep_window(&mut self, window: Option<u64>) {
        if let Some(window) = window.filter(|window| *window > 0) {
            self.window = Some(window);
        }
    }

    pub fn summary(&self) -> Summary {
        let calls: Vec<(Act, Option<String>)> = self.feed.waiting().flat_map(classify).collect();
        let now = calls.last().map(|(act, _)| {
            let same: Vec<&Option<String>> = calls
                .iter()
                .filter(|(other, _)| other == act)
                .map(|(_, target)| target)
                .collect();
            Now {
                act: *act,
                target: match same.as_slice() {
                    [only] => only.as_deref().map(|target| self.target(*act, target)),
                    _ => None,
                },
                count: same.len(),
            }
        });
        Summary {
            now,
            said: self.said.clone(),
            context: self.used.map(|used| Context {
                used,
                window: self.window,
            }),
            files: self.files.clone(),
        }
    }

    fn item(&mut self, item: Item) {
        let streamed = self.streaming.take();
        match item {
            Item::User(text) => {
                if is_prompt(&text) {
                    self.files.clear();
                    self.said = None;
                }
            }
            Item::Agent(text) => {
                // Grok's chunks of one message arrive as separate items when
                // a read lands between them.
                let text = match streamed {
                    Some(mut so_far) if self.format == Format::Grok => {
                        if so_far.len() < STREAM_CHARS {
                            so_far.push_str(&text);
                        }
                        so_far
                    }
                    _ => text,
                };
                if let Some(line) = first_line(&text) {
                    self.said = Some(line);
                }
                self.streaming = Some(text);
            }
            Item::Tool(tool) if tool.output.is_some() && !tool.failed => {
                for (act, target) in classify(&tool) {
                    let patched = tool.name == "exec" || tool.name == "apply_patch";
                    if matches!(act, Act::Edit | Act::Write) && !(patched && self.reports_changes) {
                        if let Some(path) = target {
                            self.touch(&path);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// What the parsed conversation leaves out: how full the context is, and
    /// Codex's own reports of the files it changed.
    fn extras(&mut self, record: &Value) {
        match self.format {
            Format::Claude => {
                if record.get("type").and_then(Value::as_str) != Some("assistant")
                    || record.get("isSidechain").and_then(Value::as_bool) == Some(true)
                {
                    return;
                }
                let model = record
                    .pointer("/message/model")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let Some(usage) = record.pointer("/message/usage") else {
                    return;
                };
                // What the next request sends: everything read, and this answer.
                let used: u64 = [
                    "input_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                    "output_tokens",
                ]
                .iter()
                .filter_map(|key| usage.get(*key).and_then(Value::as_u64))
                .sum();
                // `<synthetic>` records stand in for failed requests.
                if used > 0 && !model.starts_with('<') {
                    self.used = Some(used);
                }
            }
            Format::Codex => {
                let payload = record.get("payload").unwrap_or(&Value::Null);
                match (
                    record.get("type").and_then(Value::as_str),
                    payload.get("type").and_then(Value::as_str),
                ) {
                    (Some("event_msg"), Some("token_count")) => {
                        let info = payload.get("info").unwrap_or(&Value::Null);
                        if let Some(used) = info
                            .pointer("/last_token_usage/total_tokens")
                            .and_then(Value::as_u64)
                        {
                            self.used = Some(used);
                        }
                        self.keep_window(info.get("model_context_window").and_then(Value::as_u64));
                    }
                    (Some("event_msg"), Some("task_started")) => {
                        self.keep_window(
                            payload.get("model_context_window").and_then(Value::as_u64),
                        );
                    }
                    (Some("event_msg"), Some("item_completed")) => {
                        let item = payload.get("item").unwrap_or(&Value::Null);
                        if item.get("type").and_then(Value::as_str) != Some("FileChange") {
                            return;
                        }
                        self.reports_changes = true;
                        if !matches!(
                            item.get("status").and_then(Value::as_str),
                            None | Some("completed")
                        ) {
                            return;
                        }
                        let changes = item.get("changes").and_then(Value::as_object);
                        for (path, change) in changes.into_iter().flatten() {
                            let moved = change.get("move_path").and_then(Value::as_str);
                            self.touch(moved.unwrap_or(path));
                        }
                    }
                    _ => {}
                }
            }
            Format::Grok => {
                let Some(update) = record.pointer("/params/update") else {
                    return;
                };
                match update.get("sessionUpdate").and_then(Value::as_str) {
                    Some("auto_compact_started") => {
                        if let Some(used) = update.get("tokens_used").and_then(Value::as_u64) {
                            self.used = Some(used);
                        }
                        self.keep_window(update.get("context_window").and_then(Value::as_u64));
                    }
                    Some("auto_compact_completed") => {
                        if let Some(used) = update.get("tokens_after").and_then(Value::as_u64) {
                            self.used = Some(used);
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    fn touch(&mut self, path: &str) {
        let path = relative(path, &self.root, &self.cwd);
        if path.is_empty() || self.files.contains(&path) {
            return;
        }
        if self.files.len() >= MAX_FILES {
            self.files.remove(0);
        }
        self.files.push(path);
    }

    fn target(&self, act: Act, target: &str) -> String {
        if act.on_path() {
            return relative(target, &self.root, &self.cwd);
        }
        match act {
            Act::Fetch => host(target),
            _ => cap(target.trim(), TARGET_CHARS),
        }
    }
}

/// A turn is over for any call still waiting once the user speaks again or
/// interrupts it.
fn ends_turn(item: &Item) -> bool {
    match item {
        Item::User(_) => true,
        Item::Note(note) => note == INTERRUPTED,
        _ => false,
    }
}

/// Typed by the user, rather than an interruption marker or a harness tag
/// (Codex sends an answer to its own question as `<…_reply>`).
fn is_prompt(text: &str) -> bool {
    let text = text.trim_start();
    !text.starts_with("[Request interrupted") && !text.starts_with('<')
}

/// The first line of a message that says something, without the Markdown
/// around it, capped.
pub fn first_line(text: &str) -> Option<String> {
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("```") || line.chars().all(|c| "-*_=".contains(c)) {
            continue;
        }
        let line = line.trim_start_matches('#').trim_start();
        let line = line.trim_start_matches('>').trim_start();
        let line = line
            .strip_prefix("- ")
            .or_else(|| line.strip_prefix("* "))
            .unwrap_or(line);
        let line = line.replace("**", "").replace("__", "");
        let line = line.trim();
        if !line.is_empty() {
            return Some(cap(line, SAID_CHARS));
        }
    }
    None
}

fn cap(text: &str, chars: usize) -> String {
    if text.chars().count() <= chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn host(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let host = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    cap(host.trim_start_matches("www."), TARGET_CHARS)
}

/// A path as the project knows it: relative to its folder when inside it,
/// forward slashes either way. Relative paths start from where the agent runs.
pub fn relative(path: &str, root: &str, cwd: &str) -> String {
    let clean = |path: &str| {
        path.trim()
            .trim_start_matches(r"\\?\")
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string()
    };
    let path = clean(path);
    if path.is_empty() {
        return path;
    }
    let absolute = path.starts_with('/')
        || (path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic());
    let full = if absolute {
        path
    } else {
        let cwd = clean(cwd);
        let rest = path.trim_start_matches("./");
        if cwd.is_empty() {
            rest.to_string()
        } else {
            format!("{cwd}/{rest}")
        }
    };
    let root = clean(root);
    let same = |a: &str, b: &str| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    if !root.is_empty() && full.len() > root.len() + 1 && full.is_char_boundary(root.len()) {
        let (head, tail) = full.split_at(root.len());
        if same(head, &root) && tail.starts_with('/') {
            return tail[1..].to_string();
        }
    }
    full
}

/// What a tool call does, one entry per action: a Codex script can run
/// several commands, a patch can touch several files.
pub fn classify(tool: &Tool) -> Vec<(Act, Option<String>)> {
    let input: Option<Value> = serde_json::from_str::<Value>(&tool.input)
        .ok()
        .filter(Value::is_object);
    let text = |keys: &[&str]| -> Option<String> {
        let input = input.as_ref()?;
        keys.iter().find_map(|key| match input.get(*key)? {
            Value::String(text) if !text.trim().is_empty() => Some(text.clone()),
            Value::Array(parts) => command_words(parts),
            _ => None,
        })
    };
    let one = |act: Act, target: Option<String>| vec![(act, target)];
    let path = || text(&["file_path", "notebook_path", "target_file", "path", "file"]);
    let name = tool.name.to_ascii_lowercase();
    let name = name.trim();
    match name {
        // Codex's code mode: a script that calls Codex's own tools.
        "exec" if input.is_none() => codex_script(&tool.input),
        "apply_patch" => {
            let patch = text(&["input", "patch"]).unwrap_or_else(|| tool.input.clone());
            let files = patch_files(&patch);
            if files.is_empty() {
                one(Act::Edit, None)
            } else {
                files
            }
        }
        "edit"
        | "multiedit"
        | "notebookedit"
        | "search_replace"
        | "edit_file"
        | "replace"
        | "str_replace"
        | "str_replace_editor"
        | "str_replace_based_edit_tool" => one(Act::Edit, path()),
        "write" | "write_file" | "create_file" => one(Act::Write, path()),
        "read" | "read_file" | "view_image" | "notebookread" | "view" | "read_many_files" => {
            one(Act::Read, path())
        }
        "bash"
        | "powershell"
        | "shell"
        | "local_shell"
        | "exec_command"
        | "run_terminal_command"
        | "run_terminal_cmd"
        | "run_shell_command"
        | "monitor" => one(
            Act::Run,
            text(&["command", "cmd"]).map(|command| run_line(&command)),
        ),
        "grep" | "search" | "grep_search" | "codebase_search" | "search_file_content" => {
            one(Act::Search, text(&["pattern", "query", "regex"]))
        }
        "glob" | "file_search" | "find" | "find_files" => {
            one(Act::Find, text(&["pattern", "query"]))
        }
        "list_dir" | "ls" | "list_directory" => {
            one(Act::List, text(&["target_directory", "path", "dir_path"]))
        }
        "webfetch" | "web_fetch" | "fetch" => one(Act::Fetch, text(&["url"])),
        "websearch" | "web_search" | "web search:" | "google_web_search" => {
            // Codex records the query as the input itself.
            one(Act::Web, text(&["query"]).or_else(|| plain(&tool.input)))
        }
        "agent" | "task" | "spawn_subagent" | "spawn_agent" => one(
            Act::Agent,
            text(&["description", "prompt"]).and_then(|text| first_line(&text)),
        ),
        "askuserquestion" | "request_user_input" | "request_user_input_async" | "ask_user" => {
            one(Act::Ask, None)
        }
        "todowrite" | "todo_write" | "update_plan" | "taskcreate" | "taskupdate"
        | "exitplanmode" => one(Act::Plan, None),
        "wait" | "get_command_or_subagent_output" | "bashoutput" | "taskoutput" | "write_stdin" => {
            one(Act::Wait, None)
        }
        _ => guess(
            name,
            &tool.name,
            input.as_ref(),
            path(),
            text(&["command", "cmd"]),
        ),
    }
}

/// A tool Keel has no name for, judged by what it was handed.
fn guess(
    lower: &str,
    name: &str,
    input: Option<&Value>,
    path: Option<String>,
    command: Option<String>,
) -> Vec<(Act, Option<String>)> {
    if let Some(path) = path {
        let act = if ["edit", "replace", "patch"]
            .iter()
            .any(|word| lower.contains(word))
        {
            Act::Edit
        } else if ["write", "create"].iter().any(|word| lower.contains(word)) {
            Act::Write
        } else if ["read", "view", "open"]
            .iter()
            .any(|word| lower.contains(word))
        {
            Act::Read
        } else {
            return vec![(Act::Tool, Some(tool_name(name)))];
        };
        return vec![(act, Some(path))];
    }
    if command.is_some() && input.is_some() {
        return vec![(Act::Run, command.map(|command| run_line(&command)))];
    }
    vec![(Act::Tool, Some(tool_name(name)))]
}

/// `mcp__server__search_threads` reads as `search_threads`.
fn tool_name(name: &str) -> String {
    let name = name.strip_prefix("mcp__").unwrap_or(name);
    let name = name.rsplit("__").next().unwrap_or(name);
    cap(name, TARGET_CHARS)
}

fn plain(input: &str) -> Option<String> {
    let input = input.trim();
    (!input.is_empty() && !input.starts_with('{')).then(|| input.to_string())
}

/// `["bash", "-lc", "pnpm test"]` is `pnpm test`; any other list, its words.
fn command_words(parts: &[Value]) -> Option<String> {
    let words: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
    let shell = words
        .first()
        .map(|first| crate::procs::executable_stem(first))
        .is_some_and(|stem| {
            matches!(
                stem.as_str(),
                "bash" | "sh" | "zsh" | "pwsh" | "powershell" | "cmd"
            )
        });
    let script = words.iter().position(|word| {
        matches!(
            word.to_ascii_lowercase().as_str(),
            "-c" | "-lc" | "-command" | "/c"
        )
    });
    match (shell, script) {
        (true, Some(at)) if at + 1 < words.len() => Some(words[at + 1..].join(" ")),
        _ if words.is_empty() => None,
        _ => Some(words.join(" ")),
    }
}

/// The line of a command a person would recognise it by.
fn run_line(command: &str) -> String {
    let line = command
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .unwrap_or("");
    cap(line, TARGET_CHARS)
}

/// Files a patch in Codex's format adds, changes, moves or deletes.
fn patch_files(patch: &str) -> Vec<(Act, Option<String>)> {
    let mut files = Vec::new();
    for line in patch.lines() {
        let line = line.trim();
        let found = [
            ("*** Add File: ", Act::Write),
            ("*** Update File: ", Act::Edit),
            ("*** Delete File: ", Act::Edit),
            ("*** Move to: ", Act::Write),
        ]
        .iter()
        .find_map(|(marker, act)| line.strip_prefix(marker).map(|path| (*act, path.trim())));
        if let Some((act, path)) = found.filter(|(_, path)| !path.is_empty()) {
            files.push((act, Some(path.to_string())));
        }
    }
    files
}

/// Codex's code mode: the model writes a script, such as
/// `await tools.exec_command({cmd:"pnpm test"})`, and Codex runs it. Each
/// command the script runs and each file its patches touch is an action.
fn codex_script(source: &str) -> Vec<(Act, Option<String>)> {
    let strings = js_strings(source);
    let mut actions = Vec::new();
    let calls: Vec<usize> = source
        .match_indices("exec_command")
        .map(|(at, _)| at)
        .collect();
    for (index, &at) in calls.iter().enumerate() {
        let end = calls.get(index + 1).copied().unwrap_or(source.len());
        let command = strings
            .iter()
            .filter(|(start, _)| *start > at && *start < end)
            .find(|(start, _)| {
                let before = source[at..*start].trim_end();
                before
                    .strip_suffix(':')
                    .map(|key| key.trim_end().trim_end_matches(['"', '\'']))
                    .is_some_and(|key| key.ends_with("cmd"))
            })
            .map(|(_, command)| run_line(command));
        actions.push((Act::Run, command));
    }
    for (_, text) in &strings {
        if text.contains("*** Begin Patch") {
            actions.extend(patch_files(text));
        }
    }
    if actions.is_empty() {
        actions.push((Act::Run, None));
    }
    actions
}

/// Every string literal in a script, unescaped, with where it starts.
/// Comments are skipped so an apostrophe in one cannot open a string.
fn js_strings(source: &str) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    let mut chars = source.char_indices().peekable();
    while let Some((at, ch)) = chars.next() {
        match ch {
            '/' if chars.peek().map(|(_, next)| *next) == Some('/') => {
                for (_, ch) in chars.by_ref() {
                    if ch == '\n' {
                        break;
                    }
                }
            }
            '/' if chars.peek().map(|(_, next)| *next) == Some('*') => {
                chars.next();
                let mut star = false;
                for (_, ch) in chars.by_ref() {
                    if star && ch == '/' {
                        break;
                    }
                    star = ch == '*';
                }
            }
            '"' | '\'' | '`' => {
                let quote = ch;
                let mut text = String::new();
                while let Some((_, ch)) = chars.next() {
                    match ch {
                        '\\' => match chars.next().map(|(_, ch)| ch) {
                            Some('n') => text.push('\n'),
                            Some('t') => text.push('\t'),
                            Some('r') => {}
                            Some(other) => text.push(other),
                            None => break,
                        },
                        _ if ch == quote => break,
                        _ => text.push(ch),
                    }
                }
                out.push((at, text));
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tracker(format: Format, lines: &[&str]) -> Tracker {
        let mut tracker = Tracker::new(format, r"C:\code\app", r"C:\code\app");
        for line in lines {
            tracker.line(line);
        }
        tracker
    }

    fn tool(name: &str, input: &str) -> Tool {
        Tool {
            name: name.into(),
            input: input.into(),
            ..Tool::default()
        }
    }

    #[test]
    fn claude_says_what_is_in_flight_then_what_it_changed() {
        let mut claude = tracker(
            Format::Claude,
            &[
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"Fix the store"}}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"model":"claude-opus-5-5","content":[{"type":"text","text":"**On it.** Reading first."}],"usage":{"input_tokens":10,"cache_creation_input_tokens":1000,"cache_read_input_tokens":50000,"output_tokens":90}}}"#,
                r#"{"type":"assistant","uuid":"a2","message":{"model":"claude-opus-5-5","content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"C:\\code\\app\\src\\state\\store.ts","old_string":"a","new_string":"b"}}]}}"#,
                r#"{"type":"some-future-record","whatever":true}"#,
            ],
        );
        let summary = claude.summary();
        assert_eq!(
            summary.now,
            Some(Now {
                act: Act::Edit,
                target: Some("src/state/store.ts".into()),
                count: 1
            })
        );
        assert_eq!(summary.said.as_deref(), Some("On it. Reading first."));
        assert_eq!(
            summary.context,
            Some(Context {
                used: 51_100,
                window: None
            })
        );
        assert!(
            summary.files.is_empty(),
            "nothing is written until the edit lands"
        );
        assert_eq!(claude.model(), Some("claude-opus-5-5"));

        claude.line(r#"{"type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#);
        let summary = claude.summary();
        assert_eq!(summary.now, None, "no call in flight reads as thinking");
        assert_eq!(summary.files, ["src/state/store.ts"]);

        // A failed edit changed nothing; parallel reads count together.
        for line in [
            r#"{"type":"assistant","uuid":"a3","message":{"content":[{"type":"tool_use","id":"t2","name":"Write","input":{"file_path":"notes.md","content":"x"}}]}}"#,
            r#"{"type":"user","uuid":"r2","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"denied","is_error":true}]}}"#,
            r#"{"type":"assistant","uuid":"a4","message":{"content":[{"type":"tool_use","id":"t3","name":"Read","input":{"file_path":"a.ts"}},{"type":"tool_use","id":"t4","name":"Read","input":{"file_path":"b.ts"}},{"type":"tool_use","id":"t5","name":"Read","input":{"file_path":"c.ts"}}]}}"#,
        ] {
            claude.line(line);
        }
        let summary = claude.summary();
        assert_eq!(summary.files, ["src/state/store.ts"]);
        assert_eq!(
            summary.now,
            Some(Now {
                act: Act::Read,
                target: None,
                count: 3
            })
        );

        // An interruption ends the calls but not the turn's files.
        claude.line(r#"{"type":"user","uuid":"i1","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#);
        assert_eq!(claude.summary().now, None);
        assert_eq!(claude.summary().files, ["src/state/store.ts"]);
        // The next prompt starts a new turn.
        claude.line(
            r#"{"type":"user","uuid":"u2","message":{"role":"user","content":"Now the docs"}}"#,
        );
        assert!(claude.summary().files.is_empty());
        assert_eq!(claude.summary().said, None);
    }

    #[test]
    fn codex_reads_its_scripts_reports_and_window() {
        let script = r#"const r = await Promise.allSettled([tools.exec_command({cmd:"pnpm check", yield_time_ms: 1000}), tools.exec_command({workdir:"x", cmd:'rg \'useKeel\''})]); // don't"#;
        let call = serde_json::json!({
            "type": "response_item",
            "payload": {"type": "custom_tool_call", "call_id": "c1", "name": "exec", "input": script},
        })
        .to_string();
        let mut codex = tracker(
            Format::Codex,
            &[
                r#"{"type":"session_meta","payload":{"id":"x","cwd":"C:\\code\\app"}}"#,
                r#"{"type":"event_msg","payload":{"type":"task_started","model_context_window":272000}}"#,
                r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Make it faster"}]}}"#,
                &call,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":136000},"model_context_window":272000}}}"#,
            ],
        );
        let summary = codex.summary();
        assert_eq!(
            summary.now,
            Some(Now {
                act: Act::Run,
                target: None,
                count: 2
            })
        );
        assert_eq!(
            summary.context,
            Some(Context {
                used: 136_000,
                window: Some(272_000)
            })
        );

        for line in [
            r#"{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":[{"type":"input_text","text":"done"}]}}"#,
            r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"FileChange","status":"completed","changes":{"C:\\code\\app\\src\\lib\\trail.ts":{"type":"update"}}}}}"#,
            r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"FileChange","status":"failed","changes":{"C:\\code\\app\\nope.ts":{"type":"update"}}}}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"\n\nWhich of these two approaches do you want?\n1. A\n2. B"}]}}"#,
            // Its own question's answer is not a new prompt.
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<send_user_message_question_reply>A</send_user_message_question_reply>"}]}}"#,
        ] {
            codex.line(line);
        }
        let summary = codex.summary();
        assert_eq!(summary.now, None);
        assert_eq!(summary.files, ["src/lib/trail.ts"]);
        assert_eq!(
            summary.said.as_deref(),
            Some("Which of these two approaches do you want?")
        );
    }

    #[test]
    fn grok_joins_a_streamed_message_and_reads_compaction() {
        let update =
            |body: &str| format!(r#"{{"method":"session/update","params":{{"update":{body}}}}}"#);
        let mut grok = Tracker::new(Format::Grok, "/home/me/app", "/home/me/app");
        for line in [
            update(
                r#"{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"Why?"}}"#,
            ),
            update(
                r#"{"sessionUpdate":"tool_call","toolCallId":"g","title":"grep","rawInput":{"pattern":"useKeel"},"_meta":{"x.ai/tool":{"name":"grep"}}}"#,
            ),
        ] {
            grok.line(&line);
        }
        assert_eq!(
            grok.summary().now,
            Some(Now {
                act: Act::Search,
                target: Some("useKeel".into()),
                count: 1
            })
        );
        for line in [
            update(
                r#"{"sessionUpdate":"tool_call_update","toolCallId":"g","status":"completed","content":[]}"#,
            ),
            update(
                r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"They fire "}}"#,
            ),
            update(
                r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"downward."}}"#,
            ),
            update(
                r#"{"sessionUpdate":"auto_compact_started","tokens_used":205000,"context_window":256000}"#,
            ),
            update(
                r#"{"sessionUpdate":"auto_compact_completed","tokens_before":205000,"tokens_after":40000}"#,
            ),
        ] {
            grok.line(&line);
        }
        let summary = grok.summary();
        assert_eq!(summary.said.as_deref(), Some("They fire downward."));
        assert_eq!(
            summary.context,
            Some(Context {
                used: 40_000,
                window: Some(256_000)
            })
        );
        grok.set_context(50_000, Some(256_000));
        assert_eq!(
            grok.summary().context.map(|context| context.used),
            Some(50_000)
        );
    }

    #[test]
    fn tools_are_named_by_what_they_do() {
        let acts = |name: &str, input: &str| classify(&tool(name, input));
        assert_eq!(
            acts("Bash", r#"{"command":"pnpm check\necho done"}"#),
            [(Act::Run, Some("pnpm check".into()))]
        );
        assert_eq!(
            acts("shell", r#"{"command":["bash","-lc","cargo test"]}"#),
            [(Act::Run, Some("cargo test".into()))]
        );
        assert_eq!(
            acts(
                "apply_patch",
                "*** Begin Patch\n*** Add File: a.rs\n+x\n*** Update File: b.rs\n*** End Patch"
            ),
            [
                (Act::Write, Some("a.rs".into())),
                (Act::Edit, Some("b.rs".into()))
            ]
        );
        assert_eq!(
            acts("web_search", "rust tail file"),
            [(Act::Web, Some("rust tail file".into()))]
        );
        assert_eq!(
            acts("Agent", r#"{"description":"Find the parser","prompt":"…"}"#),
            [(Act::Agent, Some("Find the parser".into()))]
        );
        assert_eq!(
            acts("mcp__claude_ai_Gmail__search_threads", r#"{"q":"x"}"#),
            [(Act::Tool, Some("search_threads".into()))]
        );
        assert_eq!(
            acts("open_notebook", r#"{"file_path":"a.ipynb"}"#),
            [(Act::Read, Some("a.ipynb".into()))]
        );
        // A script that patches through code mode.
        let script = r#"await tools.apply_patch(`*** Begin Patch
*** Update File: src\\app.ts
*** End Patch`)"#;
        assert_eq!(
            acts("exec", script),
            [(Act::Edit, Some(r"src\app.ts".into()))]
        );
        assert_eq!(acts("exec", "1 + 1"), [(Act::Run, None)]);
    }

    #[test]
    fn paths_are_given_relative_to_the_project() {
        assert_eq!(
            relative(r"C:\code\app\src\x.ts", r"C:\code\app", r"C:\code\app"),
            "src/x.ts"
        );
        assert_eq!(relative("./src/x.ts", "/p", "/p/web"), "web/src/x.ts");
        assert_eq!(relative("/elsewhere/x.ts", "/p", "/p"), "/elsewhere/x.ts");
        assert_eq!(
            relative("/p2/x.ts", "/p", "/p"),
            "/p2/x.ts",
            "a sibling folder is not inside"
        );
        if cfg!(windows) {
            assert_eq!(relative(r"c:\CODE\app\a.ts", r"C:\code\app", ""), "a.ts");
        }
    }

    #[test]
    fn the_first_line_is_what_it_said() {
        assert_eq!(first_line("```\ncode\n```"), Some("code".into()));
        assert_eq!(first_line("\n## Done\nmore"), Some("Done".into()));
        assert_eq!(first_line("- **Fixed** it"), Some("Fixed it".into()));
        assert_eq!(first_line("   \n---\n"), None);
        let long = "x".repeat(500);
        assert_eq!(
            first_line(&long).map(|line| line.chars().count()),
            Some(SAID_CHARS)
        );
        assert_eq!(host("https://www.example.com/a?b"), "example.com");
    }

    #[test]
    fn files_are_capped_to_the_newest() {
        let mut tracker = Tracker::new(Format::Codex, "/p", "/p");
        for index in 0..MAX_FILES + 5 {
            tracker.touch(&format!("/p/f{index}.rs"));
        }
        // Touching a listed file again changes nothing.
        tracker.touch("/p/f10.rs");
        let files = tracker.summary().files;
        assert_eq!(files.len(), MAX_FILES);
        assert_eq!(files.first().map(String::as_str), Some("f5.rs"));
        assert_eq!(files.last().map(String::as_str), Some("f24.rs"));
    }
}
