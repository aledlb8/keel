//! Pane-scoped provider events. Terminal bytes are deliberately not involved.
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

const MAX_BODY: usize = 1024 * 1024;
type Routes = Arc<Mutex<HashMap<String, Route>>>;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvent {
    pub agent_id: String,
    pub session_id: String,
    pub kind: String,
    pub sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// "http" when Claude posted the event itself rather than through the
    /// helper. Only Keel's own check that http hooks work reads it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
}

/// Where a pane's events go. Returns false once nobody is listening.
pub type EventSink = Arc<dyn Fn(AgentEvent) -> bool + Send + Sync>;

struct Route {
    sink: EventSink,
    sequence: u64,
    alive: Arc<AtomicBool>,
    origin: Option<HookOrigin>,
}

#[derive(Clone)]
struct HookOrigin {
    shell_pid: u32,
    agents: Vec<crate::procs::AgentNeedle>,
}

pub struct HookLease {
    token: String,
    routes: Routes,
    pub port: u16,
    pub alive: Arc<AtomicBool>,
}

impl HookLease {
    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn bind_process(&self, shell_pid: u32, agents: Vec<crate::procs::AgentNeedle>) {
        if let Ok(mut routes) = self.routes.lock() {
            if let Some(route) = routes.get_mut(&self.token) {
                route.origin = Some(HookOrigin { shell_pid, agents });
            }
        }
    }
}

impl Drop for HookLease {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::SeqCst);
        if let Ok(mut routes) = self.routes.lock() {
            routes.remove(&self.token);
        }
    }
}

struct Server {
    port: u16,
    routes: Routes,
}

fn server() -> Result<&'static Server, String> {
    static SERVER: OnceLock<Result<Server, String>> = OnceLock::new();
    SERVER
        .get_or_init(start_server)
        .as_ref()
        .map_err(Clone::clone)
}

/// Start the listener before the first pane does, so which port it got, and
/// whether Claude's http hooks point at it, is known.
pub fn ensure_listener() -> Option<u16> {
    server().ok().map(|server| server.port)
}

pub fn register(sink: EventSink) -> Result<HookLease, String> {
    let server = server()?;
    let token = uuid::Uuid::new_v4().to_string();
    let alive = Arc::new(AtomicBool::new(true));
    server.routes.lock().map_err(|e| e.to_string())?.insert(
        token.clone(),
        Route {
            sink,
            sequence: 0,
            alive: alive.clone(),
            origin: None,
        },
    );
    Ok(HookLease {
        token,
        routes: server.routes.clone(),
        port: server.port,
        alive,
    })
}

fn start_server() -> Result<Server, String> {
    // Claude's http hooks name a fixed port, so take the saved one if it is free.
    let listener = match crate::claude_http::preferred_port().map(bind_loopback) {
        Some(Ok(listener)) => listener,
        _ => bind_loopback(0).map_err(|e| e.to_string())?,
    };
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    crate::claude_http::note_listener(port);
    let routes: Routes = Arc::new(Mutex::new(HashMap::new()));
    let worker_routes = routes.clone();
    let relay = start_relay()?;
    std::thread::Builder::new().name("keel-agent-hooks".into()).spawn(move || {
        // One FIFO keeps event delivery ordered, with no thread or queue per token.
        let mut snapshots = Snapshots::default();
        for mut stream in listener.incoming().flatten() {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
            let started = Instant::now();
            let header = read_header(&mut stream, started);
            if header.as_deref().is_some_and(is_claude_http) {
                let header = header.unwrap_or_default();
                let context = ClaudeContext { routes: &worker_routes, port, relay: &relay };
                claude_http(&mut stream, &header, started, &context, &mut snapshots);
                continue;
            }
            let accepted = header
                .and_then(|header| receive(&mut stream, &header, started, &worker_routes, &mut snapshots))
                .is_some();
            let status = if accepted { "200 OK" } else { "400 Bad Request" };
            // Observation only: never allow/deny a tool or add model context.
            let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
        }
    }).map_err(|e| e.to_string())?;
    Ok(Server { port, routes })
}

/// A loopback listener nobody else can bind over. Claude's http hooks send
/// whole events (prompts, tool output) to this port, so a second socket must
/// not be able to share it, as Windows otherwise allows with SO_REUSEADDR.
pub(crate) fn bind_loopback(port: u16) -> std::io::Result<TcpListener> {
    use socket2::{Domain, Protocol, Socket, Type};
    let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawSocket;
        use winapi::um::winsock2::{setsockopt, SOCKET, SOL_SOCKET, SO_EXCLUSIVEADDRUSE};
        let on: i32 = 1;
        let result = unsafe {
            setsockopt(
                socket.as_raw_socket() as SOCKET,
                SOL_SOCKET,
                SO_EXCLUSIVEADDRUSE,
                (&on as *const i32).cast(),
                std::mem::size_of::<i32>() as i32,
            )
        };
        if result != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    socket.bind(&std::net::SocketAddr::from(([127, 0, 0, 1], port)).into())?;
    socket.listen(128)?;
    Ok(socket.into())
}

/// Events for another Keel's panes: (that Keel's port, pane token, helper body).
type Relay = std::sync::mpsc::SyncSender<(u16, String, String)>;

/// Passes events on to another Keel's listener, off the listener thread, so a
/// slow or vanished Keel never delays Claude's next hook.
fn start_relay() -> Result<Relay, String> {
    let (sender, receiver) = std::sync::mpsc::sync_channel::<(u16, String, String)>(256);
    std::thread::Builder::new()
        .name("keel-agent-hooks-relay".into())
        .spawn(move || {
            for (port, token, body) in receiver {
                let _ = post_loopback(port, &format!("/{token}/claude"), &body);
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(sender)
}

fn read_header(stream: &mut TcpStream, started: Instant) -> Option<String> {
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        if header.len() >= 8192 || started.elapsed() > Duration::from_secs(2) {
            return None;
        }
        let mut byte = [0];
        stream.read_exact(&mut byte).ok()?;
        header.push(byte[0]);
    }
    String::from_utf8(header).ok()
}

/// How long a process snapshot may stand in for a new one.
const SNAPSHOT_REUSE: Duration = Duration::from_millis(250);

/// The last process snapshot. Taking one costs milliseconds, events are handled
/// one at a time, and an agent running tools side by side fires its hooks
/// together. A snapshot that already shows the sender was taken after it
/// started, so it shows the whole line of processes above it too.
#[derive(Default)]
struct Snapshots {
    taken: Option<Instant>,
    rows: Vec<crate::procs::ProcessRow>,
}

impl Snapshots {
    fn showing(&mut self, sender: u32) -> &[crate::procs::ProcessRow] {
        let fresh = self.taken.is_some_and(|at| at.elapsed() < SNAPSHOT_REUSE);
        if !fresh || !self.rows.iter().any(|row| row.pid == sender) {
            self.rows = crate::procs::process_snapshot();
            self.taken = Some(Instant::now());
        }
        &self.rows
    }
}

fn receive(
    stream: &mut TcpStream,
    header: &str,
    started: Instant,
    routes: &Routes,
    snapshots: &mut Snapshots,
) -> Option<()> {
    let mut lines = header.split("\r\n");
    let request = lines.next()?;
    let path = request.strip_prefix("POST /")?.strip_suffix(" HTTP/1.1")?;
    let (token, source) = path.split_once('/')?;
    if !routes.lock().ok()?.contains_key(token) {
        return None;
    }
    let mut length = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                if length.is_some() {
                    return None;
                }
                length = Some(value.trim().parse::<usize>().ok()?);
            }
            if name.eq_ignore_ascii_case("transfer-encoding") {
                return None;
            }
        }
    }
    let length = length.filter(|n| *n <= MAX_BODY)?;
    let mut body = vec![0; length];
    let mut offset = 0;
    while offset < length {
        if started.elapsed() > Duration::from_secs(2) {
            return None;
        }
        let read = stream.read(&mut body[offset..]).ok()?;
        if read == 0 {
            return None;
        }
        offset += read;
    }
    let body: Value = serde_json::from_slice(&body).ok()?;
    // Ignore unsupported/child events successfully so hooks never affect the CLI.
    if let Some(mut event) = normalize(source, &body) {
        let origin = routes.lock().ok()?.get(token)?.origin.clone()?;
        let sender = body
            .get("sender_pid")?
            .as_u64()
            .and_then(|pid| u32::try_from(pid).ok())?;
        let Some(owner_pid) = crate::procs::hook_source_owner(
            snapshots.showing(sender),
            origin.shell_pid,
            sender,
            source,
            &origin.agents,
            crate::procs::command_args,
        ) else {
            return Some(());
        };
        event.process_id = Some(crate::procs::process_identity(owner_pid));
        // Another Keel received this from Claude and passed it on.
        if body.get("transport").and_then(Value::as_str) == Some("http") {
            event.transport = Some("http".into());
        }
        publish(routes, token, event)?;
    }
    Some(())
}

/// Hand a verified event to its pane, in order.
fn publish(routes: &Routes, token: &str, mut event: AgentEvent) -> Option<()> {
    let mut routes = routes.lock().ok()?;
    let route = routes.get_mut(token)?;
    if !route.alive.load(Ordering::SeqCst) {
        return None;
    }
    route.sequence += 1;
    event.sequence = route.sequence;
    (route.sink)(event).then_some(())
}

// ---- Claude Code's http hooks ----------------------------------------------

/// Claude Code reads an empty 2xx as "success, no output": never a decision,
/// never context for the model. Every http hook gets exactly this answer.
const NEUTRAL: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
/// What Keel reads of one event. PostToolUse carries the tool's whole output,
/// so allow more than the helper's one value; beyond this it is drained unread.
const MAX_HTTP_BODY: usize = 8 * 1024 * 1024;

fn is_claude_http(header: &str) -> bool {
    let request = header.split("\r\n").next().unwrap_or("");
    let target = format!("POST {} HTTP/1.", crate::claude_http::HOOK_PATH);
    request.starts_with(&target)
}

struct ClaudeContext<'a> {
    routes: &'a Routes,
    /// This listener's port, to tell this Keel's panes from another's.
    port: u16,
    relay: &'a Relay,
}

/// One event from Claude Code: identifiers only, read from the body without
/// keeping the prompt, tool input or output it also carries.
struct ClaudeRequest {
    token: String,
    /// The `KEEL_HOOK_PORT` of the pane's shell.
    port: Option<u16>,
    body: Option<Value>,
}

/// The fields `normalize` reads. Everything else in the body is skipped.
#[derive(Deserialize)]
struct ClaudeFields {
    session_id: Option<Value>,
    hook_event_name: Option<Value>,
    tool_name: Option<Value>,
    source: Option<Value>,
    turn_id: Option<Value>,
    agent_id: Option<Value>,
    parent_session_id: Option<Value>,
    subagent_type: Option<Value>,
}

impl ClaudeFields {
    fn into_value(self) -> Value {
        let mut object = serde_json::Map::new();
        for (key, value) in [
            ("session_id", self.session_id),
            ("hook_event_name", self.hook_event_name),
            ("tool_name", self.tool_name),
            ("source", self.source),
            ("turn_id", self.turn_id),
            ("agent_id", self.agent_id),
            ("parent_session_id", self.parent_session_id),
            ("subagent_type", self.subagent_type),
        ] {
            if let Some(value) = value {
                object.insert(key.into(), value);
            }
        }
        Value::Object(object)
    }
}

fn claude_http(
    stream: &mut TcpStream,
    header: &str,
    started: Instant,
    context: &ClaudeContext,
    snapshots: &mut Snapshots,
) {
    let request = read_claude_request(stream, header, started);
    // While Claude waits for the answer the connection is still open, so the
    // system's TCP table still says which process made it. Sessions started
    // outside Keel carry no token and are not looked up at all.
    let sender = request
        .as_ref()
        .filter(|request| !request.token.is_empty())
        .and_then(|_| peer_process(stream));
    // Answer before anything slow: Claude holds the tool call until it does.
    let _ = stream.write_all(NEUTRAL);
    let _ = stream.flush();
    let _ = stream.shutdown(std::net::Shutdown::Write);
    if let Some(request) = request {
        accept_claude(request, sender, context, snapshots);
    }
}

fn peer_process(stream: &TcpStream) -> Option<u32> {
    use std::net::SocketAddr;
    match (stream.local_addr().ok()?, stream.peer_addr().ok()?) {
        (SocketAddr::V4(local), SocketAddr::V4(peer)) => {
            crate::tcp_owner::connection_owner(local, peer)
        }
        _ => None,
    }
}

/// Deliver, pass on or drop one of Claude's events. `sender` is the process
/// that opened the connection; without one the event is not trusted.
fn accept_claude(
    request: ClaudeRequest,
    sender: Option<u32>,
    context: &ClaudeContext,
    snapshots: &mut Snapshots,
) -> Option<()> {
    let sender = sender?;
    let mut event = normalize("claude", request.body.as_ref()?)?;
    event.transport = Some("http".into());
    let token = request.token;
    let local = context
        .routes
        .lock()
        .ok()?
        .get(&token)
        .map(|route| route.origin.clone());
    let Some(origin) = local else {
        // A pane of another Keel on this machine, whose shell named its own
        // listener. Pass it on as its helper would have, from the process
        // the system says sent it; that Keel checks the process tree itself.
        let port = request
            .port
            .filter(|port| *port != context.port && *port != 0)?;
        uuid::Uuid::parse_str(&token).ok()?;
        let mut body = helper_body(&event, sender);
        body["transport"] = Value::from("http");
        let _ = context.relay.try_send((port, token, body.to_string()));
        return Some(());
    };
    let origin = origin?;
    // The same rule as the helper's: the sender is the pane's Claude or runs
    // under it, with no other agent in between.
    let owner_pid = crate::procs::hook_source_owner(
        snapshots.showing(sender),
        origin.shell_pid,
        sender,
        "claude",
        &origin.agents,
        crate::procs::command_args,
    )?;
    event.process_id = Some(crate::procs::process_identity(owner_pid));
    publish(context.routes, &token, event)
}

fn read_claude_request(
    stream: &mut TcpStream,
    header: &str,
    started: Instant,
) -> Option<ClaudeRequest> {
    let mut token = String::new();
    let mut port = None;
    let mut length = None;
    let mut chunked = false;
    for line in header.split("\r\n").skip(1) {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let (name, value) = (name.trim(), value.trim());
        if name.eq_ignore_ascii_case(crate::claude_http::TOKEN_HEADER) {
            token = value.to_string();
        } else if name.eq_ignore_ascii_case(crate::claude_http::PORT_HEADER) {
            port = value.parse::<u16>().ok();
        } else if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() {
                return None;
            }
            length = Some(value.parse::<usize>().ok()?);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            chunked = value.eq_ignore_ascii_case("chunked");
            if !chunked {
                return None;
            }
        }
    }
    let body = if chunked {
        read_chunked(stream, started)?
    } else {
        read_exact_body(stream, length.unwrap_or(0), started)?
    };
    let body = body
        .and_then(|bytes| serde_json::from_slice::<ClaudeFields>(&bytes).ok())
        .map(ClaudeFields::into_value);
    Some(ClaudeRequest { token, port, body })
}

/// Reads `length` bytes. `Some(None)`: read, but too large to keep.
fn read_exact_body(
    stream: &mut TcpStream,
    length: usize,
    started: Instant,
) -> Option<Option<Vec<u8>>> {
    let keep = length <= MAX_HTTP_BODY;
    let mut body = if keep { vec![0; length] } else { Vec::new() };
    let mut scratch = [0u8; 16 * 1024];
    let mut offset = 0;
    while offset < length {
        if started.elapsed() > Duration::from_secs(2) {
            return None;
        }
        let window = if keep {
            &mut body[offset..]
        } else {
            let take = (length - offset).min(scratch.len());
            &mut scratch[..take]
        };
        let read = stream.read(window).ok()?;
        if read == 0 {
            return None;
        }
        offset += read;
    }
    Some(keep.then_some(body))
}

/// A chunked body (RFC 9112 §7.1), without extensions or trailers kept.
fn read_chunked(stream: &mut TcpStream, started: Instant) -> Option<Option<Vec<u8>>> {
    let mut body = Vec::new();
    let mut keep = true;
    loop {
        let line = read_line(stream, started)?;
        let size = usize::from_str_radix(line.split(';').next()?.trim(), 16).ok()?;
        if size == 0 {
            // Trailer fields, then the empty line.
            while !read_line(stream, started)?.is_empty() {}
            return Some(keep.then_some(body));
        }
        let chunk = read_exact_body(stream, size, started)?;
        match chunk {
            Some(chunk) if keep && body.len() + chunk.len() <= MAX_HTTP_BODY => {
                body.extend_from_slice(&chunk)
            }
            _ => {
                keep = false;
                body = Vec::new();
            }
        }
        if !read_line(stream, started)?.is_empty() {
            return None;
        }
    }
}

fn read_line(stream: &mut TcpStream, started: Instant) -> Option<String> {
    let mut line = Vec::new();
    while !line.ends_with(b"\r\n") {
        if line.len() > 1024 || started.elapsed() > Duration::from_secs(2) {
            return None;
        }
        let mut byte = [0];
        stream.read_exact(&mut byte).ok()?;
        line.push(byte[0]);
    }
    line.truncate(line.len() - 2);
    String::from_utf8(line).ok()
}

pub fn normalize(source: &str, body: &Value) -> Option<AgentEvent> {
    if !matches!(source, "claude" | "codex" | "grok" | "opencode" | "pi") {
        return None;
    }
    // Child turns must never bind their identity or finish their parent's pane.
    for key in [
        "agent_id",
        "parent_session_id",
        "parentID",
        "subagent_type",
        "subagentType",
    ] {
        if body
            .get(key)
            .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
        {
            return None;
        }
    }
    let id = body
        .get("session_id")
        .or_else(|| body.get("sessionId"))?
        .as_str()?;
    if !crate::sessions::is_session_id(id) {
        return None;
    }
    let name = body
        .get("hook_event_name")
        .or_else(|| body.get("hookEventName"))
        .or_else(|| body.get("hook_type"))
        .or_else(|| body.get("hookType"))?
        .as_str()?;
    let name = name.replace('_', "").to_ascii_lowercase();
    let kind = match name.as_str() {
        "sessionstart" if body.get("source").and_then(Value::as_str) == Some("compact") => {
            "identity"
        }
        "sessionstart" => "session",
        "sessionidentity" => "identity",
        "userpromptsubmit" => "working",
        "pretooluse" | "posttooluse" | "posttoolusefailure" => "progress",
        "permissionrequest" | "askuserquestion" => "waiting",
        "stop" => "completed",
        "stopcancelled" | "interrupt" => "cancelled",
        "stopfailure" | "sessionerror" => "failed",
        "sessionend" => "ended",
        "postcompact" => "identity",
        _ => return None,
    };
    let kind = if name == "pretooluse"
        && body
            .get("tool_name")
            .and_then(Value::as_str)
            .is_some_and(|name| {
                matches!(
                    name,
                    "AskUserQuestion"
                        | "askuserquestion"
                        | "request_user_input"
                        | "ask_user_question"
                )
            }) {
        "waiting"
    } else {
        kind
    };
    Some(AgentEvent {
        agent_id: source.into(),
        session_id: id.into(),
        kind: kind.into(),
        sequence: 0,
        process_id: None,
        turn_id: body
            .get("turn_id")
            .and_then(Value::as_str)
            .filter(|id| crate::sessions::is_session_id(id))
            .map(str::to_owned),
        transport: None,
    })
}

/// Invoked by CLI command hooks, before Tauri starts. No agent prompts or output
/// are retained. The environment capability exists only in a Keel-owned shell.
pub fn run_helper() -> bool {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("--keel-agent-hook") {
        return false;
    }
    let _ = forward_hook(args.get(2).map(String::as_str).unwrap_or(""));
    println!("{{}}");
    true
}

fn forward_hook(source: &str) -> Option<()> {
    // Parse exactly one JSON value without waiting for EOF (Grok keeps stdin
    // open). Also accepts pretty-printed input, unlike a read_line parser.
    let mut input = serde_json::Deserializer::from_reader(std::io::stdin().take(MAX_BODY as u64));
    let body = Value::deserialize(&mut input).ok()?;
    // Grok imports ~/.claude/settings.json and runs those commands too. The
    // command's label identifies its config source, not necessarily its caller.
    // Only Grok's native observer may publish a Grok-run event.
    if imported_grok_hook(source, std::env::var_os("GROK_HOOK_EVENT").as_deref()) {
        return None;
    }
    let port: u16 = std::env::var("KEEL_HOOK_PORT").ok()?.parse().ok()?;
    let token = std::env::var("KEEL_HOOK_TOKEN").ok()?;
    uuid::Uuid::parse_str(&token).ok()?;
    if !matches!(source, "claude" | "codex" | "grok") {
        return None;
    }
    let event = normalize(source, &body)?;
    let normalized = helper_body(&event, std::process::id());
    post_loopback(port, &format!("/{token}/{source}"), &normalized.to_string())
}

/// What a helper posts: only the lifecycle identity, never prompts, tool
/// arguments or transcripts.
fn helper_body(event: &AgentEvent, sender_pid: u32) -> Value {
    serde_json::json!({
        "sender_pid": sender_pid,
        "session_id": event.session_id,
        "turn_id": event.turn_id,
        "hook_event_name": match event.kind.as_str() {
            "session" => "SessionStart", "working" => "UserPromptSubmit",
            "identity" => "SessionIdentity",
            "progress" => "PostToolUse",
            "waiting" => "PermissionRequest", "completed" => "Stop",
            "cancelled" => "StopCancelled", "failed" => "StopFailure",
            "ended" => "SessionEnd", _ => "PostCompact",
        }
    })
}

/// One HTTP POST to Keel's listener, by hand. An HTTP client would load the
/// system's TLS roots and start an async runtime on every hook, and the agent
/// waits for each one. The reply is awaited: Keel checks this process's place
/// in the process tree while it answers, so it must still be running.
fn post_loopback(port: u16, path: &str, body: &str) -> Option<()> {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    stream
        .set_write_timeout(Some(Duration::from_secs(2)))
        .ok()?;
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut reply = [0u8; 16];
    let mut read = 0;
    while read < reply.len() {
        match stream.read(&mut reply[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(_) => return None,
        }
    }
    reply[..read].starts_with(b"HTTP/1.1 200").then_some(())
}

fn imported_grok_hook(source: &str, grok_event: Option<&std::ffi::OsStr>) -> bool {
    source != "grok" && grok_event.is_some_and(|event| !event.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Child entry point for the transport test. It reads stdin through the
    // production helper and connects to the parent's real loopback listener.
    #[test]
    fn helper_subprocess() {
        if let Ok(source) = std::env::var("KEEL_TEST_HOOK_SOURCE") {
            assert!(forward_hook(&source).is_some());
        }
    }

    #[test]
    fn helper_transports_identity_from_a_live_child_without_waiting_for_eof() {
        use std::process::{Command, Stdio};
        let rows = crate::procs::process_snapshot();
        let owner = rows.iter().find(|p| p.pid == std::process::id()).unwrap();
        for source in ["claude", "codex", "grok"] {
            let events = Arc::new(Mutex::new(Vec::<AgentEvent>::new()));
            let received = events.clone();
            let lease = register(Arc::new(move |event| {
                received.lock().unwrap().push(event);
                true
            }))
            .unwrap();
            lease.bind_process(
                owner.parent,
                vec![crate::procs::AgentNeedle {
                    id: source.into(),
                    names: vec![crate::procs::executable_stem(&owner.image)],
                }],
            );
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "agent_hooks::tests::helper_subprocess",
                    "--nocapture",
                ])
                .env("KEEL_TEST_HOOK_SOURCE", source)
                .env("KEEL_HOOK_PORT", lease.port.to_string())
                .env("KEEL_HOOK_TOKEN", lease.token())
                .env_remove("GROK_HOOK_EVENT")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            // Keep stdin OPEN: Grok does this, so read_to_end would deadlock.
            child
                .stdin
                .as_mut()
                .unwrap()
                .write_all(
                    br#"{
              "session_id": "transport-chat", "hook_event_name": "UserPromptSubmit",
              "turn_id": "transport-turn", "prompt": "must not leave this process"
            }"#,
                )
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            let status = loop {
                if let Some(status) = child.try_wait().unwrap() {
                    break status;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("{source} helper waited for EOF or failed to exit");
                }
                std::thread::sleep(Duration::from_millis(10));
            };
            let output = child.wait_with_output().unwrap();
            assert!(
                status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            let events = events.lock().unwrap();
            assert_eq!(events.len(), 1, "{source}");
            let event = &events[0];
            assert_eq!(event.agent_id, source);
            assert_eq!(event.session_id, "transport-chat");
            assert_eq!(event.kind, "working");
            assert_eq!(event.turn_id.as_deref(), Some("transport-turn"));
            assert_eq!(
                event.process_id,
                Some(crate::procs::process_identity(owner.pid))
            );
            assert_eq!(event.sequence, 1);
            assert!(!serde_json::to_string(event)
                .unwrap()
                .contains("must not leave"));
        }
    }

    #[test]
    fn imported_claude_observer_cannot_publish_grok_as_claude() {
        use std::ffi::OsStr;
        for event in ["session_start", "user_prompt_submit", "stop", "session_end"] {
            assert!(imported_grok_hook("claude", Some(OsStr::new(event))));
            assert!(!imported_grok_hook("grok", Some(OsStr::new(event))));
        }
        assert!(!imported_grok_hook("claude", None));
        assert!(!imported_grok_hook("claude", Some(OsStr::new(""))));
    }

    #[test]
    fn normalizes_provider_identity_and_drops_children() {
        for source in ["claude", "codex", "grok", "opencode", "pi"] {
            let body = json!({"session_id":"chat-1", "hook_event_name":"Stop"});
            let event = normalize(source, &body).unwrap();
            assert_eq!(event.session_id, "chat-1");
            assert_eq!(event.kind, "completed");
            for field in ["agent_id", "parent_session_id", "subagentType"] {
                let mut child = body.clone();
                child[field] = json!("child");
                assert!(normalize(source, &child).is_none());
            }
        }
        assert_eq!(
            normalize(
                "grok",
                &json!({"sessionId":"grok-1", "hookEventName":"StopCancelled"})
            )
            .unwrap()
            .kind,
            "cancelled"
        );
        assert!(normalize(
            "claude",
            &json!({"session_id":"bad;command", "hook_event_name":"Stop"})
        )
        .is_none());
        assert!(normalize(
            "claude",
            &json!({"session_id":"chat", "hook_event_name":"SubagentStop"})
        )
        .is_none());
    }

    #[test]
    fn recognizes_permission_tools_and_compaction_without_finishing_a_turn() {
        for tool in ["AskUserQuestion", "request_user_input", "ask_user_question"] {
            let event = normalize(
                "claude",
                &json!({
                    "session_id": "chat", "hook_event_name": "PreToolUse", "tool_name": tool
                }),
            )
            .unwrap();
            assert_eq!(event.kind, "waiting");
        }
        let compact = normalize(
            "claude",
            &json!({
                "session_id": "chat", "hook_event_name": "SessionStart", "source": "compact"
            }),
        )
        .unwrap();
        assert_eq!(compact.kind, "identity");
        let grok = normalize(
            "grok",
            &json!({
                "sessionId": "chat", "hook_type": "user_prompt_submit"
            }),
        )
        .unwrap();
        assert_eq!(grok.kind, "working");
    }

    #[test]
    fn listener_isolates_panes_and_revokes_dead_generations() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let received = events.clone();
        let lease = register(Arc::new(move |event| {
            received.lock().unwrap().push(event);
            true
        }))
        .unwrap();
        let rows = crate::procs::process_snapshot();
        let this_process = rows
            .iter()
            .find(|row| row.pid == std::process::id())
            .unwrap();
        lease.bind_process(
            this_process.parent,
            vec![crate::procs::AgentNeedle {
                id: "claude".into(),
                names: vec![crate::procs::executable_stem(&this_process.image)],
            }],
        );
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .build()
            .unwrap();
        let url = format!("http://127.0.0.1:{}/{}/claude", lease.port, lease.token());
        let body = json!({"session_id":"chat-a", "hook_event_name":"UserPromptSubmit", "sender_pid": std::process::id()});
        assert!(client
            .post(&url)
            .json(&body)
            .send()
            .unwrap()
            .status()
            .is_success());
        assert_eq!(events.lock().unwrap().len(), 1);
        // An authenticated token is insufficient: the provider must match the
        // invoking process, and the sender must still belong to this pane.
        assert!(client
            .post(url.replace("/claude", "/grok"))
            .json(&body)
            .send()
            .unwrap()
            .status()
            .is_success());
        let mut foreign = body.clone();
        foreign["sender_pid"] = json!(this_process.parent);
        assert!(client
            .post(&url)
            .json(&foreign)
            .send()
            .unwrap()
            .status()
            .is_success());
        assert_eq!(events.lock().unwrap().len(), 1);
        let invalid = format!("http://127.0.0.1:{}/unknown/claude", lease.port);
        assert!(!client
            .post(invalid)
            .json(&body)
            .send()
            .is_ok_and(|response| response.status().is_success()));
        lease.alive.store(false, Ordering::SeqCst);
        assert!(!client
            .post(&url)
            .json(&body)
            .send()
            .is_ok_and(|response| response.status().is_success()));
        drop(lease);
        assert!(!client
            .post(&url)
            .json(&body)
            .send()
            .is_ok_and(|response| response.status().is_success()));
        assert_eq!(events.lock().unwrap().len(), 1);
    }

    // ---- Claude Code's http hooks ----

    /// A lease whose pane's "Claude" is this test process.
    fn claude_lease() -> (HookLease, Arc<Mutex<Vec<AgentEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let received = events.clone();
        let lease = register(Arc::new(move |event| {
            received.lock().unwrap().push(event);
            true
        }))
        .unwrap();
        let rows = crate::procs::process_snapshot();
        let this = rows
            .iter()
            .find(|row| row.pid == std::process::id())
            .unwrap();
        lease.bind_process(
            this.parent,
            vec![crate::procs::AgentNeedle {
                id: "claude".into(),
                names: vec![crate::procs::executable_stem(&this.image)],
            }],
        );
        (lease, events)
    }

    /// One POST the way Claude Code makes it, from this process; the whole reply.
    fn post_claude(port: u16, headers: &[(&str, &str)], body: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = format!(
            "POST /claude-hook HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        );
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        request.push_str(body);
        stream.write_all(request.as_bytes()).unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        reply
    }

    /// The reply comes before delivery; give it a moment.
    fn wait_for(events: &Arc<Mutex<Vec<AgentEvent>>>, count: usize) -> Vec<AgentEvent> {
        let deadline = Instant::now() + Duration::from_secs(3);
        while events.lock().unwrap().len() < count && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        events.lock().unwrap().clone()
    }

    const NEUTRAL_REPLY: &str = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    #[cfg(windows)]
    #[test]
    fn claude_http_hook_from_the_panes_claude_is_delivered_with_a_neutral_reply() {
        let (lease, events) = claude_lease();
        let body = r#"{"session_id":"http-chat","hook_event_name":"UserPromptSubmit","prompt":"must not leave Claude","turn_id":"http-turn"}"#;
        let reply = post_claude(lease.port, &[("X-Keel-Token", lease.token())], body);
        assert_eq!(reply, NEUTRAL_REPLY);
        let delivered = wait_for(&events, 1);
        assert_eq!(delivered.len(), 1);
        let event = &delivered[0];
        assert_eq!(event.agent_id, "claude");
        assert_eq!(event.session_id, "http-chat");
        assert_eq!(event.kind, "working");
        assert_eq!(event.turn_id.as_deref(), Some("http-turn"));
        assert_eq!(event.transport.as_deref(), Some("http"));
        assert_eq!(
            event.process_id,
            Some(crate::procs::process_identity(std::process::id()))
        );
        assert!(!serde_json::to_string(event)
            .unwrap()
            .contains("must not leave"));
        // A chunked body, and header names in any case, work the same.
        let mut stream = TcpStream::connect(("127.0.0.1", lease.port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let chunk =
            r#"{"session_id":"http-chat","hook_event_name":"PostToolUse","tool_name":"Bash"}"#;
        write!(
            stream,
            "POST /claude-hook HTTP/1.1\r\nhost: x\r\nx-keel-token: {}\r\ntransfer-encoding: chunked\r\n\r\n{:x}\r\n{chunk}\r\n0\r\n\r\n",
            lease.token(),
            chunk.len()
        )
        .unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        assert_eq!(reply, NEUTRAL_REPLY);
        let delivered = wait_for(&events, 2);
        assert_eq!(delivered.len(), 2);
        assert_eq!(delivered[1].kind, "progress");
        assert_eq!(delivered[1].sequence, delivered[0].sequence + 1);
    }

    #[test]
    fn claude_http_hooks_without_a_valid_pane_are_answered_and_ignored() {
        let (lease, events) = claude_lease();
        let body = r#"{"session_id":"chat","hook_event_name":"Stop"}"#;
        // A Claude session started outside Keel has no token to send.
        assert_eq!(post_claude(lease.port, &[], body), NEUTRAL_REPLY);
        assert_eq!(
            post_claude(lease.port, &[("X-Keel-Token", "")], body),
            NEUTRAL_REPLY
        );
        let stranger = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            post_claude(lease.port, &[("X-Keel-Token", &stranger)], body),
            NEUTRAL_REPLY
        );
        // Malformed bodies and events Keel does not use.
        for bad in [
            "not json",
            "[1,2]",
            r#"{"session_id":"bad;id","hook_event_name":"Stop"}"#,
            r#"{"session_id":"chat","hook_event_name":"SubagentStop"}"#,
            r#"{"session_id":"chat","hook_event_name":"Stop","agent_id":"sub"}"#,
        ] {
            assert_eq!(
                post_claude(lease.port, &[("X-Keel-Token", lease.token())], bad),
                NEUTRAL_REPLY
            );
        }
        // A revoked pane.
        lease.alive.store(false, Ordering::SeqCst);
        assert_eq!(
            post_claude(lease.port, &[("X-Keel-Token", lease.token())], body),
            NEUTRAL_REPLY
        );
        std::thread::sleep(Duration::from_millis(200));
        assert!(events.lock().unwrap().is_empty());
    }

    #[test]
    fn claude_http_hooks_need_a_sender_inside_the_panes_claude() {
        let routes: Routes = Arc::new(Mutex::new(HashMap::new()));
        let events = Arc::new(Mutex::new(Vec::new()));
        let received = events.clone();
        let rows = crate::procs::process_snapshot();
        let this = rows
            .iter()
            .find(|row| row.pid == std::process::id())
            .unwrap();
        let token = uuid::Uuid::new_v4().to_string();
        routes.lock().unwrap().insert(
            token.clone(),
            Route {
                sink: Arc::new(move |event| {
                    received.lock().unwrap().push(event);
                    true
                }),
                sequence: 0,
                alive: Arc::new(AtomicBool::new(true)),
                origin: Some(HookOrigin {
                    shell_pid: this.parent,
                    agents: vec![crate::procs::AgentNeedle {
                        id: "claude".into(),
                        names: vec![crate::procs::executable_stem(&this.image)],
                    }],
                }),
            },
        );
        let (relay, relayed) = std::sync::mpsc::sync_channel(4);
        let context = ClaudeContext {
            routes: &routes,
            port: 1,
            relay: &relay,
        };
        let mut snapshots = Snapshots::default();
        let request = || ClaudeRequest {
            token: token.clone(),
            port: Some(1),
            body: Some(json!({"session_id": "chat", "hook_event_name": "Stop"})),
        };
        // The connection's owner could not be found: never accepted on trust.
        assert!(accept_claude(request(), None, &context, &mut snapshots).is_none());
        // A process outside the pane's tree (its shell) is not its Claude.
        assert!(accept_claude(request(), Some(this.parent), &context, &mut snapshots).is_none());
        assert!(events.lock().unwrap().is_empty());
        // The pane's Claude itself is.
        assert!(accept_claude(request(), Some(this.pid), &context, &mut snapshots).is_some());
        assert_eq!(events.lock().unwrap().len(), 1);
        // An unknown token naming this listener's own port is not passed on.
        let mut own = request();
        own.token = uuid::Uuid::new_v4().to_string();
        assert!(accept_claude(own, Some(this.pid), &context, &mut snapshots).is_none());
        assert!(relayed.try_recv().is_err());
    }

    #[test]
    fn claude_http_hooks_for_another_keels_pane_are_passed_on_as_its_helper_would() {
        let (lease, events) = claude_lease();
        // Stands in for the other Keel's listener.
        let sibling = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let sibling_port = sibling.local_addr().unwrap().port();
        let (sender, received) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = sibling.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let header = read_header(&mut stream, Instant::now()).unwrap();
            let length: usize = header
                .split("\r\n")
                .find_map(|line| line.strip_prefix("Content-Length: "))
                .unwrap()
                .parse()
                .unwrap();
            let mut body = vec![0; length];
            stream.read_exact(&mut body).unwrap();
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
            sender
                .send((header, String::from_utf8(body).unwrap()))
                .unwrap();
        });
        let token = uuid::Uuid::new_v4().to_string();
        let port = sibling_port.to_string();
        let body = r#"{"session_id":"their-chat","hook_event_name":"Stop","last_assistant_message":"private"}"#;
        let reply = post_claude(
            lease.port,
            &[("X-Keel-Token", &token), ("X-Keel-Port", &port)],
            body,
        );
        assert_eq!(reply, NEUTRAL_REPLY);
        if !cfg!(windows) {
            // Nowhere to look up the sender: nothing is passed on.
            assert!(received.recv_timeout(Duration::from_millis(300)).is_err());
            return;
        }
        let (header, relayed) = received.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(header.starts_with(&format!("POST /{token}/claude HTTP/1.1")));
        let relayed: Value = serde_json::from_str(&relayed).unwrap();
        assert_eq!(relayed["sender_pid"], std::process::id());
        assert_eq!(relayed["session_id"], "their-chat");
        assert_eq!(relayed["hook_event_name"], "Stop");
        assert_eq!(relayed["transport"], "http");
        assert!(!relayed.to_string().contains("private"));
        assert!(events.lock().unwrap().is_empty());
    }
}
