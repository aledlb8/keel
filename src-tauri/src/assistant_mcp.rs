//! Keel as an MCP server, so the main agent can see and drive the app.
//!
//! Streamable HTTP on loopback, answering every request with a single JSON
//! body (the transport allows that instead of an event stream, and every CLI
//! the main agent can be accepts it). A bearer token minted per launch keeps
//! other local programs out.
//!
//! The tools describe and change the workspace, and the workspace is owned by
//! the webview's store. So a call is handed to the window as an event, and the
//! HTTP request waits for the window's answer. The exceptions are the tools in
//! `LOCAL_TOOLS` (the phone, reminders), which the assistant answers in Rust.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

const MAX_BODY: usize = 1024 * 1024;
const MAX_CONNECTIONS: usize = 16;
/// Starting an agent waits for its prompt to be typed; nothing else is close.
const CALL_TIMEOUT: Duration = Duration::from_secs(90);
/// See `call_timeout`.
const HANDOFF_TIMEOUT: Duration = Duration::from_secs(12 * 60);

type Pending = Arc<Mutex<HashMap<String, Sender<Result<String, String>>>>>;
/// Answers the tools in `LOCAL_TOOLS`.
pub type Local = Box<dyn Fn(&ToolCall) -> Result<String, String> + Send + Sync>;
type LocalSlot = Arc<OnceLock<Local>>;

/// Tools the assistant answers itself instead of the window.
pub const LOCAL_TOOLS: &[&str] = &[
    "tell_user",
    "send_file",
    "ask_user",
    "remind_me",
    "list_reminders",
    "cancel_reminder",
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub call_id: String,
    pub name: String,
    pub arguments: Value,
}

pub struct McpServer {
    pub port: u16,
    pub token: String,
    pending: Pending,
    /// How many times an agent has asked for the tools, so a turn that never
    /// did can be told apart from one that had them.
    listed: Arc<AtomicUsize>,
    local: LocalSlot,
}

impl McpServer {
    pub fn start(app: AppHandle) -> Result<Self, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|err| err.to_string())?;
        let port = listener.local_addr().map_err(|err| err.to_string())?.port();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let pending: Pending = Arc::default();
        let open = Arc::new(AtomicUsize::new(0));
        let listed = Arc::new(AtomicUsize::new(0));
        let local: LocalSlot = Arc::default();

        let worker_token = token.clone();
        let worker_pending = pending.clone();
        let worker_listed = listed.clone();
        let worker_local = local.clone();
        std::thread::Builder::new()
            .name("keel-assistant-mcp".into())
            .spawn(move || {
                for stream in listener.incoming().flatten() {
                    // A tool call can wait on the window, so each request gets
                    // its own thread — but only a handful at once.
                    if open.load(Ordering::SeqCst) >= MAX_CONNECTIONS {
                        continue;
                    }
                    open.fetch_add(1, Ordering::SeqCst);
                    let open = open.clone();
                    let app = app.clone();
                    let token = worker_token.clone();
                    let pending = worker_pending.clone();
                    let listed = worker_listed.clone();
                    let local = worker_local.clone();
                    let _ = std::thread::Builder::new()
                        .name("keel-assistant-mcp-call".into())
                        .spawn(move || {
                            serve(stream, &app, &token, &pending, &listed, &local);
                            open.fetch_sub(1, Ordering::SeqCst);
                        });
                }
            })
            .map_err(|err| err.to_string())?;

        Ok(Self {
            port,
            token,
            pending,
            listed,
            local,
        })
    }

    /// Who answers `LOCAL_TOOLS`. Set once.
    pub fn set_local(&self, local: Local) {
        let _ = self.local.set(local);
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.port)
    }

    /// Times an agent has listed the tools since Keel started.
    pub fn listings(&self) -> usize {
        self.listed.load(Ordering::SeqCst)
    }

    /// Run a tool for Keel itself, not for the agent.
    pub fn ask(&self, app: &AppHandle, call: ToolCall) -> Result<String, String> {
        forward(app, &self.pending, &self.local, call)
    }

    /// The window's answer to a call it was handed.
    pub fn resolve(&self, call_id: &str, result: Result<String, String>) {
        let sender = self
            .pending
            .lock()
            .ok()
            .and_then(|mut pending| pending.remove(call_id));
        if let Some(sender) = sender {
            let _ = sender.send(result);
        }
    }
}

struct Request {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let started = Instant::now();
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        if header.len() >= 16 * 1024 || started.elapsed() > Duration::from_secs(5) {
            return None;
        }
        let mut byte = [0];
        stream.read_exact(&mut byte).ok()?;
        header.push(byte[0]);
    }
    let header = std::str::from_utf8(&header).ok()?;
    let mut lines = header.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let method = request_line.next()?.to_string();
    let path = request_line.next()?.to_string();
    let mut length = 0;
    let mut authorization = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            length = value.parse::<usize>().ok()?;
        } else if name.eq_ignore_ascii_case("authorization") {
            authorization = Some(value.to_string());
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            return None;
        }
    }
    if length > MAX_BODY {
        return None;
    }
    let mut body = vec![0; length];
    stream.read_exact(&mut body).ok()?;
    Some(Request {
        method,
        path,
        authorization,
        body,
    })
}

fn respond(stream: &mut TcpStream, status: &str, body: Option<&Value>) {
    let text = body.map(Value::to_string).unwrap_or_default();
    let content_type = if body.is_some() {
        "Content-Type: application/json\r\n"
    } else {
        ""
    };
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\n{content_type}Content-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
    let _ = stream.flush();
}

/// Constant-time, so the token cannot be guessed a byte at a time.
fn token_matches(header: Option<&str>, token: &str) -> bool {
    let Some(given) = header.and_then(|value| value.strip_prefix("Bearer ")) else {
        return false;
    };
    let (given, token) = (given.trim().as_bytes(), token.as_bytes());
    given.len() == token.len()
        && given
            .iter()
            .zip(token)
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

fn serve(
    mut stream: TcpStream,
    app: &AppHandle,
    token: &str,
    pending: &Pending,
    listed: &AtomicUsize,
    local: &LocalSlot,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let Some(request) = read_request(&mut stream) else {
        respond(&mut stream, "400 Bad Request", None);
        return;
    };
    if request.path.split('?').next() != Some("/mcp") {
        respond(&mut stream, "404 Not Found", None);
        return;
    }
    if !token_matches(request.authorization.as_deref(), token) {
        respond(&mut stream, "401 Unauthorized", None);
        return;
    }
    match request.method.as_str() {
        "POST" => {}
        // No server-initiated stream and no sessions to end.
        "GET" | "DELETE" => {
            respond(&mut stream, "405 Method Not Allowed", None);
            return;
        }
        _ => {
            respond(&mut stream, "405 Method Not Allowed", None);
            return;
        }
    }
    let Ok(message) = serde_json::from_slice::<Value>(&request.body) else {
        respond(
            &mut stream,
            "400 Bad Request",
            Some(&rpc_error(Value::Null, -32700, "Parse error")),
        );
        return;
    };
    if message.get("method").and_then(Value::as_str) == Some("tools/list") {
        listed.fetch_add(1, Ordering::SeqCst);
    }
    match handle(message, |call| forward(app, pending, local, call)) {
        Some(reply) => respond(&mut stream, "200 OK", Some(&reply)),
        None => respond(&mut stream, "202 Accepted", None),
    }
}

fn forward(
    app: &AppHandle,
    pending: &Pending,
    local: &LocalSlot,
    call: ToolCall,
) -> Result<String, String> {
    if LOCAL_TOOLS.contains(&call.name.as_str()) {
        let local = local.get().ok_or("Telegram isn't connected.")?;
        return local(&call);
    }
    if call.name == "open_project" {
        // The folder allowlist is Rust's: register it here, then let the
        // window add the project the same way a folder pick would.
        let path = call
            .arguments
            .get("path")
            .and_then(Value::as_str)
            .ok_or("Give the project's folder as `path`.")?;
        let canon = crate::roots::register(Path::new(path))?;
        let mut call = call;
        call.arguments["path"] = json!(canon.to_string_lossy());
        return ask_window(app, pending, call);
    }
    if call.name == "read_pane" {
        // A screen is what a program printed: fenced, never Keel's words.
        return ask_window(app, pending, call)
            .map(|screen| crate::assistant_report::read_pane_answer(&screen));
    }
    ask_window(app, pending, call)
}

fn ask_window(app: &AppHandle, pending: &Pending, call: ToolCall) -> Result<String, String> {
    let (sender, receiver) = mpsc::channel();
    let id = call.call_id.clone();
    pending
        .lock()
        .map_err(|err| err.to_string())?
        .insert(id.clone(), sender);
    if app.emit("assistant:tool", &call).is_err() {
        pending.lock().map_err(|err| err.to_string())?.remove(&id);
        return Err("Keel's window isn't available.".into());
    }
    let answer = receiver.recv_timeout(call_timeout(&call.name));
    if let Ok(mut pending) = pending.lock() {
        pending.remove(&id);
    }
    answer.unwrap_or_else(|_| Err("Keel didn't answer in time.".into()))
}

/// How long the window may take over a call. A handoff that asks the first
/// agent for notes waits for that agent's turn, up to the ten minutes the
/// window gives it, then writes and opens the new pane.
fn call_timeout(name: &str) -> Duration {
    match name {
        "hand_off" => HANDOFF_TIMEOUT,
        _ => CALL_TIMEOUT,
    }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// One JSON-RPC message in, its reply out. Notifications have no reply.
pub fn handle(
    message: Value,
    call: impl FnOnce(ToolCall) -> Result<String, String>,
) -> Option<Value> {
    let id = message.get("id").cloned()?;
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "keel", "version": env!("CARGO_PKG_VERSION") },
            "instructions": "Tools for Keel, the desktop app the user runs their coding agents in.",
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools() }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            if !tools()
                .iter()
                .any(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
            {
                return Some(rpc_error(id, -32602, &format!("Unknown tool: {name}")));
            }
            let outcome = call(ToolCall {
                call_id: uuid::Uuid::new_v4().to_string(),
                name: name.to_string(),
                arguments: params
                    .get("arguments")
                    .cloned()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({})),
            });
            let (text, is_error) = match outcome {
                Ok(text) => (text, false),
                Err(text) => (text, true),
            };
            json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
        }
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false,
        },
    })
}

fn tools() -> Vec<Value> {
    let pane = json!({ "type": "string", "description": "Pane id from list_projects." });
    vec![
        tool(
            "tell_user",
            "Send the user a short message right away, where they're talking to you from, without ending your turn. Use it once, at the start of a task that takes work, to confirm in a sentence what you understood and what you're doing now. Not for the final answer.",
            json!({ "text": { "type": "string", "description": "One short sentence." } }),
            &["text"],
        ),
        tool(
            "send_file",
            "Send the user a file from this computer on Telegram: a screenshot, a recording, a log, a build, anything up to 50 MB. Pictures (png, jpg, webp) show as photos and mp4 videos play in the chat; everything else arrives as a file. When they're talking to you in Keel's window, they're shown where the file is instead. Only send what the user asked for.",
            json!({
                "path": { "type": "string", "description": "Absolute path, or relative to your folder." },
                "caption": { "type": "string", "description": "Optional short line saying what it is. Your reply still follows, so don't repeat it there." },
            }),
            &["path"],
        ),
        tool(
            "ask_user",
            "Ask the user to pick one of a few options, as buttons they tap on Telegram or click in Keel's window. Their choice comes back to you as their next message, quoting the question. After asking, end your turn with exactly NO_REPLY. A newer message from them closes the question, and so does the pane it's relayed from being answered in Keel first.",
            json!({
                "question": { "type": "string", "description": "One short question." },
                "pane_id": { "type": "string", "description": "When relaying a pane's question, that pane's id from list_projects, so the question closes if the user answers the pane in Keel first." },
                "options": {
                    "type": "array",
                    "items": { "type": "string" },
                    "minItems": 2,
                    "maxItems": 6,
                    "description": "2 to 6 short options, each under 60 characters; for an agent's menu, its options as it gives them.",
                },
            }),
            &["question", "options"],
        ),
        tool(
            "remind_me",
            "Wake yourself up later: after `minutes`, you get a [Keel] message with the note, and can do what it says. With `times` above 1 it repeats every `minutes`, for check-ins like 'look at the Codex pane every 10 minutes'. Reminders are kept if Keel closes; one that comes due meanwhile fires once, late, when Keel is back.",
            json!({
                "minutes": { "type": "integer", "minimum": 1, "maximum": 1440 },
                "note": { "type": "string", "description": "What to do or tell the user when it fires, in enough detail to act on cold." },
                "times": { "type": "integer", "minimum": 1, "maximum": 48, "description": "How many times it fires. Default 1." },
            }),
            &["minutes", "note"],
        ),
        tool(
            "list_reminders",
            "Reminders and check-ins still waiting to fire, with their ids.",
            json!({}),
            &[],
        ),
        tool(
            "cancel_reminder",
            "Cancel a reminder by id, or all of them with \"all\".",
            json!({ "id": { "type": "string", "description": "Id from list_reminders, or \"all\"." } }),
            &["id"],
        ),
        tool(
            "check_usage",
            "How much of each signed-in agent's plan limits is used (5-hour, weekly…) and when each resets.",
            json!({}),
            &[],
        ),
        tool(
            "list_projects",
            "Everything open in Keel: workspaces, projects (name, folder), and every terminal pane in them with its agent, status (working, waiting for input, done, idle) and folder. Call this first to find project and pane ids.",
            json!({}),
            &[],
        ),
        tool(
            "read_pane",
            "The last lines on a terminal pane's screen, as text, fenced like a screen in a [Keel] message. Use it to see what an agent is doing or what it answered.",
            json!({
                "pane_id": pane,
                "lines": { "type": "integer", "minimum": 5, "maximum": 400, "description": "How many lines from the bottom. Default 60." },
            }),
            &["pane_id"],
        ),
        tool(
            "read_conversation",
            "What was said in a pane's agent conversation, from the CLI's own record rather than the screen: the user's messages and the agent's replies in full, each tool call as one line, newest last. Use it for \"what did it do / say\". Works for Claude Code, Codex, Grok and opencode panes with a linked conversation; for anything else, or for what's on screen now (a menu, a prompt), use read_pane.",
            json!({
                "pane_id": pane,
                "last_n": { "type": "integer", "minimum": 1, "maximum": 20, "description": "How many recent exchanges (a user message and what followed it). Default 3." },
            }),
            &["pane_id"],
        ),
        tool(
            "start_agent",
            "Open a new terminal pane in a project and start a coding agent in it, optionally typing a first prompt once it is ready. The user can watch it in Keel. When it finishes you will be told and can report back.",
            json!({
                "project": { "type": "string", "description": "Project id, name or folder." },
                "agent": { "type": "string", "description": "Agent id (see list_projects -> agents). Leave out for a plain shell." },
                "prompt": { "type": "string", "description": "First message to give the agent: the user's request in their own words, not rewritten or expanded." },
                "title": { "type": "string", "description": "Short pane name." },
            }),
            &["project"],
        ),
        tool(
            "pane_changes",
            "What's uncommitted in a pane's folder: each changed file with lines added and removed, and new files, like git diff --stat against HEAD (capped). Other panes in the same folder count too. For \"what changed?\" without opening a shell.",
            json!({ "pane_id": pane }),
            &["pane_id"],
        ),
        tool(
            "hand_off",
            "Hand a pane's conversation to another agent, as the pane's Hand off menu does: Keel writes the conversation down and opens the new agent in a pane beside it, told to carry on from there. Works for Claude Code, Codex, Grok and opencode panes with a linked conversation. Returns the new pane, or why it couldn't. The new pane counts as one you started: you're told when it finishes.",
            json!({
                "pane_id": pane,
                "agent": { "type": "string", "description": "Agent id to hand to (see list_projects -> agents). The same agent gives it a fresh chat." },
                "ask_for_notes": { "type": "boolean", "description": "First ask the agent in the pane to write handoff notes, if it's at its prompt. Carries its reasoning over but costs it a turn, which can take minutes. Default false." },
            }),
            &["pane_id", "agent"],
        ),
        tool(
            "send_to_pane",
            "Type text into a terminal pane, as if the user pasted it, and press Enter unless submit is false. Use it to give an agent a follow-up about its own work, or a typed answer it is waiting for. A menu doesn't take pasted text as a choice: pick options with press_key.",
            json!({
                "pane_id": pane,
                "text": { "type": "string", "description": "When passing on something the user said, keep their wording." },
                "submit": { "type": "boolean", "description": "Press Enter after the text. Default true." },
            }),
            &["pane_id", "text"],
        ),
        tool(
            "press_key",
            "Press a key in a terminal pane: escape or ctrl_c to interrupt an agent or a command; a number to pick that option in an agent's menu, or arrows then enter; tab, shift_tab, backspace. Check the result with read_pane.",
            json!({
                "pane_id": pane,
                "key": { "type": "string", "enum": ["escape", "ctrl_c", "enter", "tab", "shift_tab", "up", "down", "left", "right", "backspace", "1", "2", "3", "4", "5", "6", "7", "8", "9"] },
                "times": { "type": "integer", "minimum": 1, "maximum": 10, "description": "Press it this many times. Default 1." },
            }),
            &["pane_id", "key"],
        ),
        tool(
            "open_project",
            "Add a folder on this computer to Keel as a project.",
            json!({
                "path": { "type": "string", "description": "Absolute folder path." },
                "name": { "type": "string" },
            }),
            &["path"],
        ),
        tool(
            "list_windows",
            "The monitors, numbered left to right, and what each Keel window on them shows: the main window, decks in windows of their own, the agent board.",
            json!({}),
            &[],
        ),
        tool(
            "show_deck",
            "Put a deck on a monitor: in the Keel window already there, or a new window filling that monitor. Use monitor \"main\" to bring it back into the main window. Only when the user asks to arrange their screens.",
            json!({
                "project": { "type": "string", "description": "Project id, name or folder." },
                "deck": { "type": "string", "description": "Deck id or name from list_projects. Leave out when the project has one deck." },
                "monitor": {
                    "description": "Monitor number from list_windows, 1 being the leftmost, or \"main\" for the main window.",
                    "anyOf": [{ "type": "integer", "minimum": 1 }, { "type": "string", "enum": ["main"] }],
                },
            }),
            &["project", "monitor"],
        ),
        tool(
            "focus_pane",
            "Bring a pane to the front in Keel's window, switching project and deck if needed.",
            json!({ "pane_id": pane }),
            &["pane_id"],
        ),
        tool(
            "close_pane",
            "Close a pane you started with start_agent, ending whatever runs in it. Panes the user opened can't be closed this way.",
            json!({ "pane_id": pane }),
            &["pane_id"],
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiates_and_lists_tools() {
        let init = handle(
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }),
            |_| unreachable!(),
        )
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert!(init["result"]["capabilities"]["tools"].is_object());

        let list = handle(
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            |_| unreachable!(),
        )
        .unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"list_projects"));
        assert!(names.contains(&"start_agent"));
        for name in LOCAL_TOOLS.iter().chain(&[
            "press_key",
            "check_usage",
            "send_to_pane",
            "read_conversation",
            "hand_off",
            "ask_user",
            "pane_changes",
        ]) {
            assert!(names.contains(name), "{name} isn't listed");
        }
    }

    #[test]
    fn a_handoff_may_wait_for_the_first_agents_notes() {
        assert_eq!(call_timeout("read_pane"), CALL_TIMEOUT);
        // The window waits up to ten minutes for notes before going without.
        assert!(call_timeout("hand_off") > Duration::from_secs(10 * 60));
    }

    #[test]
    fn notifications_get_no_reply() {
        assert!(handle(
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            |_| unreachable!()
        )
        .is_none());
    }

    #[test]
    fn calls_reach_the_window_and_errors_come_back_as_tool_errors() {
        let ok = handle(
            json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "read_pane", "arguments": { "pane_id": "p1" } } }),
            |call| {
                assert_eq!(call.name, "read_pane");
                assert_eq!(call.arguments["pane_id"], "p1");
                Ok("screen".into())
            },
        )
        .unwrap();
        assert_eq!(ok["result"]["content"][0]["text"], "screen");
        assert_eq!(ok["result"]["isError"], false);

        let failed = handle(
            json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "focus_pane", "arguments": {} } }),
            |_| Err("No such pane.".into()),
        )
        .unwrap();
        assert_eq!(failed["result"]["isError"], true);

        let unknown = handle(
            json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "rm_rf" } }),
            |_| unreachable!(),
        )
        .unwrap();
        assert_eq!(unknown["error"]["code"], -32602);
    }

    #[test]
    fn bearer_token_must_match_exactly() {
        assert!(token_matches(Some("Bearer abc"), "abc"));
        assert!(!token_matches(Some("Bearer abd"), "abc"));
        assert!(!token_matches(Some("Bearer ab"), "abc"));
        assert!(!token_matches(Some("abc"), "abc"));
        assert!(!token_matches(None, "abc"));
    }
}
