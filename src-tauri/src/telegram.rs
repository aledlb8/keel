//! Telegram Bot API, the transport for Keel's main agent.
//!
//! Long polling only: no webhook, no open port, so it works behind any router.
//! Every call is blocking and runs on the assistant's own threads.
//!
//! Errors never carry the request URL — the bot token is part of it.
//!
//! Sending is patient: a message that meets a rate limit, a Telegram hiccup
//! or a connection that couldn't be made is tried again a few times, waiting
//! as long as Telegram asks (`retry_after`), before the caller hears it
//! failed. One that went out and got no answer (a timeout, a connection
//! dropped mid-way) isn't tried again here: Telegram may have it already.
//! The caller hears it may have arrived and decides: a question with buttons
//! or an edit is never sent again, a plain reply once, saying it's a resend.

use std::time::Duration;

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Telegram rejects a message over 4096 characters. Markdown grows a little on
/// its way to HTML, so a chunk is cut well under that.
const CHUNK_CHARS: usize = 3500;
const MESSAGE_LIMIT: usize = 4096;

/// Waits before each retry of a send, when Telegram doesn't say how long.
const BACKOFF_SECS: [u64; 4] = [1, 3, 8, 20];
/// A `retry_after` longer than this isn't waited out by the sender: the
/// caller keeps the message and sends it later instead.
const LONGEST_WAIT_SECS: u64 = 60;

#[derive(Debug, Clone)]
pub struct ApiError {
    pub code: Option<u16>,
    pub description: String,
    pub retry_after: Option<u64>,
    /// The request never reached Telegram: the connection couldn't be made.
    pub network: bool,
    /// The request went out but no answer came back (a timeout, or the
    /// connection dropped mid-way), so Telegram may well have acted on it.
    pub unanswered: bool,
}

impl ApiError {
    fn local(description: impl Into<String>) -> Self {
        Self {
            code: None,
            description: description.into(),
            retry_after: None,
            network: false,
            unanswered: false,
        }
    }

    fn network(description: impl Into<String>) -> Self {
        Self {
            network: true,
            ..Self::local(description)
        }
    }

    fn unanswered(description: impl Into<String>) -> Self {
        Self {
            unanswered: true,
            ..Self::local(description)
        }
    }

    /// A request that got no answer. Only one that never connected is known
    /// not to have arrived; any other may have, and mustn't be sent again.
    fn transport(err: reqwest::Error) -> Self {
        let (connect, builder) = (err.is_connect(), err.is_builder());
        let description = describe_transport(err);
        if connect {
            Self::network(description)
        } else if builder {
            Self::local(description)
        } else {
            Self::unanswered(description)
        }
    }

    /// Sent, and Telegram may have it, though it never said so. Sending it
    /// again could deliver it twice.
    pub fn may_have_arrived(&self) -> bool {
        self.unanswered
    }

    /// Turned down for good, by Telegram or before it went out, and known not
    /// to have arrived: sent differently (plain text instead of formatted) it
    /// may go through.
    pub fn refused(&self) -> bool {
        !self.is_transient() && !self.unanswered
    }

    /// Another client is polling this bot, or a webhook is set.
    pub fn is_conflict(&self) -> bool {
        self.code == Some(409)
    }

    pub fn is_unauthorized(&self) -> bool {
        self.code == Some(401) || self.code == Some(404)
    }

    /// Worth trying again: a rate limit, Telegram's own trouble, or a request
    /// that never reached it. Anything else would fail the same way, or (one
    /// that went out unanswered) might arrive twice.
    pub fn is_transient(&self) -> bool {
        self.network || self.code == Some(429) || self.code.is_some_and(|code| code >= 500)
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.description)
    }
}

/// How long to wait before retry number `retries` (0 for the first) after
/// `err`, or `None` to give up.
fn retry_wait(err: &ApiError, retries: usize) -> Option<Duration> {
    if !err.is_transient() {
        return None;
    }
    let backoff = *BACKOFF_SECS.get(retries)?;
    match err.retry_after {
        Some(secs) if secs > LONGEST_WAIT_SECS => None,
        Some(secs) => Some(Duration::from_secs(secs.max(1))),
        None => Some(Duration::from_secs(backoff)),
    }
}

/// A message that didn't all reach the chat: why, and the part still to send.
#[derive(Debug, Clone)]
pub struct Unsent {
    pub error: ApiError,
    /// The piece that went out unanswered and may have arrived
    /// (`ApiError::may_have_arrived`), when that's what stopped it.
    pub unconfirmed: Option<String>,
    /// The text that didn't go out: from the first piece that failed, or
    /// after the unconfirmed one. Pieces before it went. Can be empty.
    pub rest: String,
}

impl std::fmt::Display for Unsent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.error.fmt(f)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub update_id: i64,
    pub message_id: i64,
    pub chat_id: i64,
    pub private: bool,
    pub from_id: i64,
    pub from_name: String,
    /// The text, or the caption of a photo or file. Empty for a bare voice note.
    pub text: String,
    /// Unix seconds when it was sent.
    pub date: i64,
    pub media: Option<Media>,
    /// Photos sent together arrive as separate messages sharing this.
    pub media_group: Option<String>,
}

/// A tap on a button under one of the bot's messages.
#[derive(Debug, Clone, PartialEq)]
pub struct Callback {
    /// Answered with `answer_callback`, or the phone keeps a spinner on the
    /// button.
    pub id: String,
    pub from_id: i64,
    /// The chat and message the button was on. Telegram leaves the message
    /// out when it's too old.
    pub chat_id: Option<i64>,
    pub message_id: Option<i64>,
    /// What the button carries.
    pub data: String,
}

/// What `get_updates` hands back.
#[derive(Debug, Clone, PartialEq)]
pub enum Update {
    Message(Message),
    Callback(Callback),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaKind {
    Photo,
    Voice,
    Audio,
    /// A video, round video message or GIF. Not passed on.
    Video,
    Document,
}

/// Something attached to a message, still on Telegram's servers. Kept with a
/// message waiting its turn across a restart: Telegram serves a file id for a
/// good while after it was sent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub kind: MediaKind,
    pub file_id: String,
    pub file_name: Option<String>,
    pub mime: Option<String>,
    /// Bytes, when Telegram says.
    pub size: Option<u64>,
    /// Seconds, for audio.
    pub duration: Option<u64>,
}

impl Media {
    /// A photo, or an image sent as a file to keep its quality.
    pub fn is_image(&self) -> bool {
        self.kind == MediaKind::Photo
            || (self.kind == MediaKind::Document
                && self
                    .mime
                    .as_deref()
                    .is_some_and(|mime| mime.starts_with("image/")))
    }

    /// A voice note, or an audio file (sent as audio or as a file).
    pub fn is_audio(&self) -> bool {
        matches!(self.kind, MediaKind::Voice | MediaKind::Audio)
            || (self.kind == MediaKind::Document
                && self
                    .mime
                    .as_deref()
                    .is_some_and(|mime| mime.starts_with("audio/")))
    }
}

/// Bots may download files up to this size.
pub const DOWNLOAD_LIMIT: u64 = 20 * 1024 * 1024;
/// And send them up to this one.
const UPLOAD_LIMIT: u64 = 50 * 1024 * 1024;
/// Over this, a picture has to go as a document.
const PHOTO_LIMIT: u64 = 10 * 1024 * 1024;
const CAPTION_LIMIT: usize = 1024;

/// How Telegram can show a file in the chat, if it can: the method and its
/// file field. Pictures as photos; mp4, the one format Telegram documents for
/// videos, as a video that plays in place instead of a file to download.
fn shown_inline(path: &std::path::Path, size: u64) -> Option<(&'static str, &'static str)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" | "png" | "webp" if size <= PHOTO_LIMIT => Some(("sendPhoto", "photo")),
        "mp4" => Some(("sendVideo", "video")),
        _ => None,
    }
}

/// Digits, a colon, then the secret. Anything else could escape the URL path.
pub fn valid_token(token: &str) -> bool {
    let Some((id, secret)) = token.split_once(':') else {
        return false;
    };
    !id.is_empty()
        && id.chars().all(|ch| ch.is_ascii_digit())
        && secret.len() >= 20
        && secret
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

pub struct Bot {
    client: Client,
    base: String,
    files: String,
    /// How a retry waits; tests don't.
    pause: fn(Duration),
}

impl Bot {
    pub fn new(token: &str, proxy: Option<String>) -> Result<Self, ApiError> {
        if !valid_token(token) {
            return Err(ApiError::local("That doesn't look like a bot token."));
        }
        // Long polls hold the request open for up to 25 seconds.
        let mut builder = Client::builder().timeout(Duration::from_secs(40));
        if let Some(url) = proxy.filter(|url| !url.is_empty()) {
            let proxy = reqwest::Proxy::all(url).map_err(|err| ApiError::local(err.to_string()))?;
            builder = builder.proxy(proxy);
        }
        let client = builder
            .build()
            .map_err(|err| ApiError::local(err.without_url().to_string()))?;
        // Debug builds can talk to a stand-in server, so the whole loop can be
        // exercised without a real bot. Release builds always use Telegram.
        #[cfg(debug_assertions)]
        let api = std::env::var("KEEL_TELEGRAM_API")
            .unwrap_or_else(|_| "https://api.telegram.org".into());
        #[cfg(not(debug_assertions))]
        let api = "https://api.telegram.org";
        Ok(Self {
            client,
            base: format!("{}/bot{token}", api.trim_end_matches('/')),
            files: format!("{}/file/bot{token}", api.trim_end_matches('/')),
            pause: std::thread::sleep,
        })
    }

    fn call(&self, method: &str, body: Value) -> Result<Value, ApiError> {
        let response = self
            .client
            .post(format!("{}/{method}", self.base))
            .json(&body)
            .send()
            .map_err(ApiError::transport)?;
        Self::result(response)
    }

    /// Run `send` again while it fails in a way worth retrying, waiting as
    /// long as Telegram asks, up to a few times.
    fn patiently<T>(&self, mut send: impl FnMut() -> Result<T, ApiError>) -> Result<T, ApiError> {
        let mut retries = 0;
        loop {
            match send() {
                Err(err) => match retry_wait(&err, retries) {
                    Some(wait) => {
                        (self.pause)(wait);
                        retries += 1;
                    }
                    None => return Err(err),
                },
                done => return done,
            }
        }
    }

    fn result(response: reqwest::blocking::Response) -> Result<Value, ApiError> {
        let status = response.status().as_u16();
        // A proxy or Telegram's front end can answer an outage with a page
        // that isn't JSON; its status still says whether to try again. A
        // success whose answer was cut off did go through.
        let value: Value = response.json().map_err(|err| ApiError {
            code: Some(status),
            unanswered: (200..300).contains(&status),
            ..ApiError::local(err.without_url().to_string())
        })?;
        if value.get("ok").and_then(Value::as_bool) == Some(true) {
            return Ok(value.get("result").cloned().unwrap_or(Value::Null));
        }
        Err(ApiError {
            code: value
                .get("error_code")
                .and_then(Value::as_u64)
                .and_then(|code| u16::try_from(code).ok())
                .or(Some(status)),
            description: value
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("Telegram refused the request.")
                .to_string(),
            retry_after: value
                .pointer("/parameters/retry_after")
                .and_then(Value::as_u64),
            network: false,
            unanswered: false,
        })
    }

    /// The bot's @username.
    pub fn get_me(&self) -> Result<String, ApiError> {
        let me = self.call("getMe", json!({}))?;
        Ok(me
            .get("username")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string())
    }

    /// Messages and button taps after `offset`, waiting up to `timeout`
    /// seconds for one. Returns the next offset alongside, so updates that are
    /// neither are skipped too.
    pub fn get_updates(&self, offset: i64, timeout: u64) -> Result<(Vec<Update>, i64), ApiError> {
        let result = self.call(
            "getUpdates",
            json!({
                "offset": offset,
                "timeout": timeout,
                "allowed_updates": ["message", "callback_query"],
            }),
        )?;
        let mut next = offset;
        let mut updates = Vec::new();
        for update in result.as_array().into_iter().flatten() {
            let Some(id) = update.get("update_id").and_then(Value::as_i64) else {
                continue;
            };
            next = next.max(id + 1);
            if let Some(message) = parse_message(id, update) {
                updates.push(Update::Message(message));
            } else if let Some(tap) = parse_callback(update) {
                updates.push(Update::Callback(tap));
            }
        }
        Ok((updates, next))
    }

    /// A message with a button per option under it, one to a row so each is
    /// easy to hit. `buttons` are (label, data). Returns the message's id.
    pub fn send_choices(
        &self,
        chat_id: i64,
        markdown: &str,
        buttons: &[(String, String)],
    ) -> Result<i64, ApiError> {
        let rows: Vec<Value> = buttons
            .iter()
            .map(|(label, data)| json!([{ "text": label, "callback_data": data }]))
            .collect();
        let send = |text: &str, html: bool| {
            let mut body = json!({
                "chat_id": chat_id,
                "text": text,
                "link_preview_options": { "is_disabled": true },
                "reply_markup": { "inline_keyboard": rows },
            });
            if html {
                body["parse_mode"] = json!("HTML");
            }
            self.patiently(|| self.call("sendMessage", body.clone()))
        };
        let sent = match send(&markdown_to_html(markdown), true) {
            // Telegram couldn't parse it: plain text rather than not at all.
            Err(err) if err.refused() => send(markdown, false),
            other => other,
        }?;
        Ok(sent.get("message_id").and_then(Value::as_i64).unwrap_or(0))
    }

    /// Answer a tap, so the phone stops showing a spinner on the button;
    /// `text`, if any, shows briefly at the top of the chat.
    pub fn answer_callback(&self, id: &str, text: Option<&str>) -> Result<(), ApiError> {
        let mut body = json!({ "callback_query_id": id });
        if let Some(text) = text {
            body["text"] = json!(text);
        }
        self.patiently(|| self.call("answerCallbackQuery", body.clone()))
            .map(|_| ())
    }

    /// A question answered: its message now says what was chosen, and its
    /// buttons are gone (an edit without them takes them away).
    pub fn show_answer(
        &self,
        chat_id: i64,
        message_id: i64,
        question: &str,
        choice: &str,
    ) -> Result<(), ApiError> {
        let html = format!(
            "{}\n\n<i>You chose:</i> <b>{}</b>",
            markdown_to_html(question),
            escape(choice)
        );
        let plain = format!("{question}\n\nYou chose: {choice}");
        self.rewrite_question(chat_id, message_id, html, plain)
    }

    /// A question that closed without a tap: its message now says why, and
    /// its buttons are gone.
    pub fn show_closed(
        &self,
        chat_id: i64,
        message_id: i64,
        question: &str,
        why: &str,
    ) -> Result<(), ApiError> {
        let html = format!("{}\n\n<i>{}</i>", markdown_to_html(question), escape(why));
        let plain = format!("{question}\n\n{why}");
        self.rewrite_question(chat_id, message_id, html, plain)
    }

    /// Replace a question's text, which takes its buttons away; as plain text
    /// if Telegram can't take the HTML.
    fn rewrite_question(
        &self,
        chat_id: i64,
        message_id: i64,
        html: String,
        plain: String,
    ) -> Result<(), ApiError> {
        let edit = |text: String, html: bool| {
            let mut body = json!({
                "chat_id": chat_id,
                "message_id": message_id,
                "text": text,
                "link_preview_options": { "is_disabled": true },
            });
            if html {
                body["parse_mode"] = json!("HTML");
            }
            self.patiently(|| self.call("editMessageText", body.clone()))
        };
        match edit(html, true) {
            Err(err) if err.refused() => edit(plain, false),
            other => other,
        }
        .map(|_| ())
    }

    /// Take the buttons off a message, leaving its text.
    pub fn drop_buttons(&self, chat_id: i64, message_id: i64) -> Result<(), ApiError> {
        self.patiently(|| {
            self.call(
                "editMessageReplyMarkup",
                json!({
                    "chat_id": chat_id,
                    "message_id": message_id,
                    "reply_markup": { "inline_keyboard": [] },
                }),
            )
        })
        .map(|_| ())
    }

    /// One message, tried again on a rate limit, Telegram's own trouble or a
    /// connection that couldn't be made; never after one that went unanswered.
    pub fn send(&self, chat_id: i64, text: &str, html: bool) -> Result<i64, ApiError> {
        let mut body = json!({
            "chat_id": chat_id,
            "text": text,
            "link_preview_options": { "is_disabled": true },
        });
        if html {
            body["parse_mode"] = json!("HTML");
        }
        let sent = self.patiently(|| self.call("sendMessage", body.clone()))?;
        Ok(sent.get("message_id").and_then(Value::as_i64).unwrap_or(0))
    }

    /// Agent Markdown, split to fit and formatted for Telegram. A chunk Telegram
    /// cannot parse goes again as plain text rather than not at all. When a
    /// chunk can't be sent at all, the error says what's left, so a later try
    /// doesn't repeat the chunks that went.
    pub fn send_markdown(&self, chat_id: i64, markdown: &str) -> Result<(), Unsent> {
        let chunks = chunk_markdown(markdown, CHUNK_CHARS);
        for (index, chunk) in chunks.iter().enumerate() {
            let html = markdown_to_html(chunk);
            let sent = if html.chars().count() <= MESSAGE_LIMIT {
                self.send(chat_id, &html, true)
            } else {
                Err(ApiError::local("too long once formatted"))
            };
            let sent = match sent {
                // Telegram couldn't take it formatted. Anything else was
                // already tried again, or may have arrived: plain text would
                // meet the same trouble, or say it twice.
                Err(err) if err.refused() => self.send(chat_id, chunk, false),
                other => other,
            };
            if let Err(error) = sent {
                let (unconfirmed, from) = if error.may_have_arrived() {
                    (Some(chunk.clone()), index + 1)
                } else {
                    (None, index)
                };
                return Err(Unsent {
                    error,
                    unconfirmed,
                    rest: chunks[from..].join("\n\n"),
                });
            }
        }
        Ok(())
    }

    /// Upload a file from this PC. Pictures go as photos and mp4s as videos,
    /// shown in the chat, unless a picture is over Telegram's photo limit or
    /// Telegram turns the file down as one (odd dimensions, a codec it can't
    /// play); then, like everything else, as a document.
    pub fn send_file(
        &self,
        chat_id: i64,
        path: &std::path::Path,
        caption: Option<&str>,
    ) -> Result<(), ApiError> {
        let size = std::fs::metadata(path)
            .map_err(|err| ApiError::local(err.to_string()))?
            .len();
        if size > UPLOAD_LIMIT {
            return Err(ApiError::local(
                "The file is over Telegram's 50 MB limit for bots.",
            ));
        }
        if let Some((method, field)) = shown_inline(path, size) {
            match self.patiently(|| self.upload(chat_id, method, field, path, caption)) {
                Err(err) if err.code == Some(400) => {}
                other => return other,
            }
        }
        self.patiently(|| self.upload(chat_id, "sendDocument", "document", path, caption))
    }

    fn upload(
        &self,
        chat_id: i64,
        method: &str,
        field: &str,
        path: &std::path::Path,
        caption: Option<&str>,
    ) -> Result<(), ApiError> {
        let part = reqwest::blocking::multipart::Part::file(path)
            .map_err(|err| ApiError::local(err.to_string()))?;
        let mut form = reqwest::blocking::multipart::Form::new()
            .text("chat_id", chat_id.to_string())
            .part(field.to_string(), part);
        if let Some(caption) = caption.map(str::trim).filter(|text| !text.is_empty()) {
            form = form.text(
                "caption",
                caption.chars().take(CAPTION_LIMIT).collect::<String>(),
            );
        }
        if field == "video" {
            // Plays while it downloads, instead of after.
            form = form.text("supports_streaming", "true");
        }
        let response = self
            .client
            .post(format!("{}/{method}", self.base))
            .multipart(form)
            .timeout(Duration::from_secs(300))
            .send()
            // Five minutes without an answer: the file may well have arrived,
            // and sending it again is another five. So it isn't.
            .map_err(ApiError::transport)?;
        Self::result(response).map(|_| ())
    }

    /// "typing…" under the bot's name, for about five seconds.
    pub fn typing(&self, chat_id: i64) {
        let _ = self.call(
            "sendChatAction",
            json!({ "chat_id": chat_id, "action": "typing" }),
        );
    }

    /// Download an attachment to `dest`. Telegram serves bots files up to 20 MB.
    pub fn download(&self, file_id: &str, dest: &std::path::Path) -> Result<u64, ApiError> {
        let file = self.call("getFile", json!({ "file_id": file_id }))?;
        let path = file
            .get("file_path")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::local("Telegram didn't say where the file is."))?;
        if path.contains("..") {
            return Err(ApiError::local("Telegram gave an odd file path."));
        }
        let mut response = self
            .client
            .get(format!("{}/{path}", self.files))
            .timeout(Duration::from_secs(120))
            .send()
            .map_err(|err| ApiError::local(describe_transport(err)))?;
        if !response.status().is_success() {
            return Err(ApiError::local(format!(
                "Couldn't download the file ({}).",
                response.status().as_u16()
            )));
        }
        let mut out =
            std::fs::File::create(dest).map_err(|err| ApiError::local(err.to_string()))?;
        let copied = std::io::copy(
            &mut std::io::Read::take(&mut response, DOWNLOAD_LIMIT + 1),
            &mut out,
        )
        .map_err(|err| ApiError::local(err.to_string()))?;
        if copied > DOWNLOAD_LIMIT {
            drop(out);
            let _ = std::fs::remove_file(dest);
            return Err(ApiError::local(
                "The file is over Telegram's 20 MB limit for bots.",
            ));
        }
        Ok(copied)
    }

    pub fn set_commands(&self, commands: &[(&str, &str)]) {
        let commands: Vec<Value> = commands
            .iter()
            .map(|(command, description)| json!({ "command": command, "description": description }))
            .collect();
        let _ = self.call("setMyCommands", json!({ "commands": commands }));
    }
}

fn describe_transport(err: reqwest::Error) -> String {
    if err.is_timeout() {
        "Telegram didn't answer in time.".into()
    } else if err.is_connect() {
        "Couldn't reach Telegram.".into()
    } else {
        err.without_url().to_string()
    }
}

fn parse_message(update_id: i64, update: &Value) -> Option<Message> {
    let message = update.get("message")?;
    let chat = message.get("chat")?;
    let from = message.get("from")?;
    let first = from.get("first_name").and_then(Value::as_str).unwrap_or("");
    let username = from.get("username").and_then(Value::as_str).unwrap_or("");
    let text = message
        .get("text")
        .or_else(|| message.get("caption"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let media = parse_media(message);
    if text.is_empty() && media.is_none() {
        return None;
    }
    Some(Message {
        update_id,
        message_id: message.get("message_id")?.as_i64()?,
        chat_id: chat.get("id")?.as_i64()?,
        private: chat.get("type").and_then(Value::as_str) == Some("private"),
        from_id: from.get("id")?.as_i64()?,
        from_name: if first.is_empty() { username } else { first }.to_string(),
        text,
        date: message.get("date").and_then(Value::as_i64).unwrap_or(0),
        media,
        media_group: message
            .get("media_group_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

fn parse_callback(update: &Value) -> Option<Callback> {
    let query = update.get("callback_query")?;
    Some(Callback {
        id: query.get("id")?.as_str()?.to_string(),
        from_id: query.pointer("/from/id")?.as_i64()?,
        chat_id: query.pointer("/message/chat/id").and_then(Value::as_i64),
        message_id: query.pointer("/message/message_id").and_then(Value::as_i64),
        data: query
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

fn parse_media(message: &Value) -> Option<Media> {
    let field =
        |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    let number = |value: &Value, key: &str| value.get(key).and_then(Value::as_u64);
    let attached = |kind: MediaKind, value: &Value| {
        Some(Media {
            kind,
            file_id: field(value, "file_id")?,
            file_name: field(value, "file_name"),
            mime: field(value, "mime_type"),
            size: number(value, "file_size"),
            duration: number(value, "duration"),
        })
    };
    // Telegram sends every size of a photo; the last is the largest.
    if let Some(photo) = message
        .get("photo")
        .and_then(Value::as_array)
        .and_then(|sizes| sizes.last())
    {
        return attached(MediaKind::Photo, photo);
    }
    // A GIF also carries a `document`; it has to be seen as a video first.
    for (key, kind) in [
        ("voice", MediaKind::Voice),
        ("audio", MediaKind::Audio),
        ("video_note", MediaKind::Video),
        ("animation", MediaKind::Video),
        ("video", MediaKind::Video),
        ("document", MediaKind::Document),
    ] {
        if let Some(value) = message.get(key) {
            return attached(kind, value);
        }
    }
    None
}

/// Split Markdown into pieces of at most `max` characters, on line breaks where
/// it can. A code fence cut in two is closed and reopened so both halves render.
pub fn chunk_markdown(markdown: &str, max: usize) -> Vec<String> {
    let max = max.max(64);
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut fence: Option<String> = None;

    let flush = |current: &mut String, chunks: &mut Vec<String>, fence: &Option<String>| {
        if current.trim().is_empty() {
            current.clear();
            return;
        }
        if fence.is_some() {
            current.push_str("```");
        }
        chunks.push(std::mem::take(current).trim_end().to_string());
        if let Some(open) = fence {
            current.push_str(open);
            current.push('\n');
        }
    };

    for line in markdown.lines() {
        let mut line = line;
        // A single line longer than a whole chunk is cut by characters.
        while line.chars().count() > max - 8 {
            let cut = line
                .char_indices()
                .nth(max - 8)
                .map(|(index, _)| index)
                .unwrap_or(line.len());
            flush(&mut current, &mut chunks, &fence);
            current.push_str(&line[..cut]);
            current.push('\n');
            line = &line[cut..];
        }
        if current.chars().count() + line.chars().count() + 4 > max {
            flush(&mut current, &mut chunks, &fence);
        }
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            fence = match fence {
                Some(_) => None,
                None => Some(trimmed.to_string()),
            };
        }
        current.push_str(line);
        current.push('\n');
    }
    if !current.trim().is_empty() {
        chunks.push(current.trim_end().to_string());
    }
    if chunks.is_empty() {
        chunks.push(String::new());
    }
    chunks
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The Markdown agents write, as the HTML subset Telegram renders: bold, italic,
/// strikethrough, code, fenced blocks, links, headings and quotes. Every tag it
/// opens it closes; anything it does not recognise is escaped text.
pub fn markdown_to_html(markdown: &str) -> String {
    let mut out = String::new();
    let mut lines = markdown.lines().peekable();
    let mut first = true;

    while let Some(line) = lines.next() {
        if !first {
            out.push('\n');
        }
        first = false;
        let trimmed = line.trim_start();

        if let Some(info) = trimmed.strip_prefix("```") {
            let lang: String = info
                .trim()
                .chars()
                .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '+' | '#' | '_'))
                .collect();
            if lang.is_empty() {
                out.push_str("<pre>");
            } else {
                out.push_str(&format!("<pre><code class=\"language-{lang}\">"));
            }
            let mut body = Vec::new();
            for inner in lines.by_ref() {
                if inner.trim_start().starts_with("```") {
                    break;
                }
                body.push(escape(inner));
            }
            out.push_str(&body.join("\n"));
            out.push_str(if lang.is_empty() {
                "</pre>"
            } else {
                "</code></pre>"
            });
            continue;
        }

        if trimmed.starts_with('>') {
            let mut quoted = vec![inline(trimmed.trim_start_matches('>').trim_start())];
            while let Some(next) = lines.peek() {
                let next = next.trim_start();
                if !next.starts_with('>') {
                    break;
                }
                quoted.push(inline(next.trim_start_matches('>').trim_start()));
                lines.next();
            }
            out.push_str("<blockquote>");
            out.push_str(&quoted.join("\n"));
            out.push_str("</blockquote>");
            continue;
        }

        let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
        if (1..=6).contains(&hashes) && trimmed[hashes..].starts_with(' ') {
            out.push_str("<b>");
            out.push_str(&inline(trimmed[hashes..].trim()));
            out.push_str("</b>");
            continue;
        }

        if is_rule(trimmed) {
            out.push_str("──────────");
            continue;
        }

        let indent = &line[..line.len() - trimmed.len()];
        if let Some(rest) = ["- ", "* ", "+ "]
            .iter()
            .find_map(|bullet| trimmed.strip_prefix(bullet))
        {
            out.push_str(indent);
            out.push_str("• ");
            out.push_str(&inline(rest));
            continue;
        }

        out.push_str(&inline(line));
    }
    out
}

fn is_rule(line: &str) -> bool {
    let compact: String = line.chars().filter(|ch| !ch.is_whitespace()).collect();
    compact.len() >= 3
        && ['-', '*', '_']
            .iter()
            .any(|mark| compact.chars().all(|ch| ch == *mark))
}

/// Inline spans within one line.
fn inline(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];

        if ch == '`' {
            if let Some(end) = find(&chars, i + 1, &['`']) {
                let code: String = chars[i + 1..end].iter().collect();
                out.push_str("<code>");
                out.push_str(&escape(&code));
                out.push_str("</code>");
                i = end + 1;
                continue;
            }
        }

        let double = [
            (&['*', '*'][..], "b"),
            (&['_', '_'][..], "b"),
            (&['~', '~'][..], "s"),
        ]
        .into_iter()
        .find_map(|(mark, tag)| {
            if !chars[i..].starts_with(mark) || !opens(&chars, i + 2) {
                return None;
            }
            find_closing(&chars, i + 2, mark).map(|end| (tag, end))
        });
        if let Some((tag, end)) = double {
            let inner: String = chars[i + 2..end].iter().collect();
            out.push_str(&format!("<{tag}>{}</{tag}>", inline(&inner)));
            i = end + 2;
            continue;
        }

        if (ch == '*' || ch == '_')
            && opens(&chars, i + 1)
            && (ch == '*' || boundary(&chars, i, -1))
        {
            if let Some(end) = find_closing(&chars, i + 1, &[ch]) {
                if ch == '*' || boundary(&chars, end, 1) {
                    let inner: String = chars[i + 1..end].iter().collect();
                    out.push_str(&format!("<i>{}</i>", inline(&inner)));
                    i = end + 1;
                    continue;
                }
            }
        }

        if ch == '[' {
            if let Some((label, url, end)) = link(&chars, i) {
                out.push_str(&format!(
                    "<a href=\"{}\">{}</a>",
                    escape(&url).replace('"', "&quot;"),
                    inline(&label)
                ));
                i = end;
                continue;
            }
        }

        out.push_str(&escape(&ch.to_string()));
        i += 1;
    }
    out
}

/// An opening marker must be followed by something other than a space.
fn opens(chars: &[char], at: usize) -> bool {
    chars.get(at).is_some_and(|ch| !ch.is_whitespace())
}

/// `_` only counts at a word edge, so snake_case stays snake_case.
fn boundary(chars: &[char], at: usize, step: isize) -> bool {
    let index = at as isize + step;
    if index < 0 {
        return true;
    }
    chars
        .get(index as usize)
        .is_none_or(|ch| !ch.is_alphanumeric())
}

fn find(chars: &[char], from: usize, mark: &[char]) -> Option<usize> {
    (from..chars.len()).find(|&index| chars[index..].starts_with(mark))
}

/// A closing marker follows something other than a space, and is not empty.
fn find_closing(chars: &[char], from: usize, mark: &[char]) -> Option<usize> {
    (from + 1..chars.len())
        .find(|&index| chars[index..].starts_with(mark) && !chars[index - 1].is_whitespace())
}

fn link(chars: &[char], at: usize) -> Option<(String, String, usize)> {
    let close = find(chars, at + 1, &[']'])?;
    if chars.get(close + 1) != Some(&'(') {
        return None;
    }
    let end = find(chars, close + 2, &[')'])?;
    let url: String = chars[close + 2..end].iter().collect();
    if !(url.starts_with("https://") || url.starts_with("http://"))
        || url.contains(char::is_whitespace)
    {
        return None;
    }
    Some((chars[at + 1..close].iter().collect(), url, end + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_checked_before_they_reach_a_url() {
        assert!(valid_token("123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"));
        assert!(!valid_token("123456789:short"));
        assert!(!valid_token("abc:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"));
        assert!(!valid_token("123:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/../x"));
        assert!(!valid_token("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"));
    }

    #[test]
    fn formats_the_markdown_agents_write() {
        assert_eq!(
            markdown_to_html("**Done.** Ran `pnpm test` & it <passed>."),
            "<b>Done.</b> Ran <code>pnpm test</code> &amp; it &lt;passed&gt;."
        );
        assert_eq!(markdown_to_html("## Summary"), "<b>Summary</b>");
        assert_eq!(markdown_to_html("- one\n  * two"), "• one\n  • two");
        assert_eq!(
            markdown_to_html("see [docs](https://x.dev/a?b=1&c=2)"),
            "see <a href=\"https://x.dev/a?b=1&amp;c=2\">docs</a>"
        );
        assert_eq!(
            markdown_to_html("an *aside* and ~~old~~"),
            "an <i>aside</i> and <s>old</s>"
        );
    }

    #[test]
    fn leaves_identifiers_and_loose_marks_alone() {
        assert_eq!(markdown_to_html("snake_case_name"), "snake_case_name");
        assert_eq!(markdown_to_html("2 * 3 * 4"), "2 * 3 * 4");
        assert_eq!(markdown_to_html("a ** b"), "a ** b");
        assert_eq!(
            markdown_to_html("[x](javascript:alert(1))"),
            "[x](javascript:alert(1))"
        );
    }

    #[test]
    fn code_blocks_are_escaped_and_closed() {
        assert_eq!(
            markdown_to_html("```rust\nlet a = b < c;\n```"),
            "<pre><code class=\"language-rust\">let a = b &lt; c;</code></pre>"
        );
        assert_eq!(
            markdown_to_html("```\n**not bold**"),
            "<pre>**not bold**</pre>"
        );
        assert_eq!(
            markdown_to_html("> quoted\n> twice"),
            "<blockquote>quoted\ntwice</blockquote>"
        );
    }

    #[test]
    fn chunks_fit_and_reopen_a_split_fence() {
        let body: String = (0..200).map(|n| format!("line {n}\n")).collect();
        let markdown = format!("intro\n```\n{body}```\nafter");
        let chunks = chunk_markdown(&markdown, 300);
        assert!(chunks.len() > 1);
        for chunk in &chunks {
            assert!(chunk.chars().count() <= 300, "{}", chunk.len());
            assert_eq!(chunk.matches("```").count() % 2, 0, "{chunk}");
        }
        assert!(chunks.last().unwrap().ends_with("after"));
    }

    #[test]
    fn a_single_huge_line_is_cut() {
        let line = "x".repeat(1000);
        let chunks = chunk_markdown(&line, 300);
        assert!(chunks.iter().all(|chunk| chunk.chars().count() <= 300));
        assert_eq!(chunks.concat().len(), 1000);
    }

    #[test]
    fn reads_text_messages_from_updates() {
        let update = json!({
            "update_id": 7,
            "message": {
                "message_id": 3,
                "chat": { "id": 42, "type": "private" },
                "from": { "id": 42, "first_name": "Ale", "username": "ale" },
                "text": "hi"
            }
        });
        let message = parse_message(7, &update).unwrap();
        assert_eq!(message.chat_id, 42);
        assert!(message.private);
        assert_eq!(message.from_name, "Ale");
        assert!(parse_message(8, &json!({ "update_id": 8, "edited_message": {} })).is_none());
    }

    fn with(extra: Value) -> Value {
        let mut message = json!({
            "message_id": 3,
            "chat": { "id": 42, "type": "private" },
            "from": { "id": 42, "first_name": "Ale" },
        });
        for (key, value) in extra.as_object().unwrap() {
            message[key] = value.clone();
        }
        json!({ "update_id": 9, "message": message })
    }

    #[test]
    fn reads_attachments() {
        let voice = parse_message(9, &with(json!({
            "voice": { "file_id": "v1", "duration": 7, "mime_type": "audio/ogg", "file_size": 17831 }
        })))
        .unwrap();
        assert_eq!(voice.text, "");
        let media = voice.media.unwrap();
        assert!(media.is_audio());
        assert_eq!(media.duration, Some(7));

        let photo = parse_message(
            9,
            &with(json!({
                "caption": "what's wrong here?",
                "media_group_id": "g1",
                "photo": [
                    { "file_id": "small", "width": 90, "height": 90 },
                    { "file_id": "large", "width": 1280, "height": 1280, "file_size": 120000 }
                ]
            })),
        )
        .unwrap();
        assert_eq!(photo.text, "what's wrong here?");
        assert_eq!(photo.media_group.as_deref(), Some("g1"));
        let media = photo.media.unwrap();
        assert_eq!(media.file_id, "large");
        assert!(media.is_image());

        let screenshot = parse_message(
            9,
            &with(json!({
                "document": { "file_id": "d1", "file_name": "shot.png", "mime_type": "image/png" }
            })),
        )
        .unwrap();
        assert!(screenshot.media.unwrap().is_image());

        let gif = parse_message(
            9,
            &with(json!({
                "animation": { "file_id": "a1", "duration": 2 },
                "document": { "file_id": "a1", "file_name": "x.mp4", "mime_type": "video/mp4" }
            })),
        )
        .unwrap();
        let media = gif.media.unwrap();
        assert_eq!(media.kind, MediaKind::Video);
        assert!(!media.is_image() && !media.is_audio());

        assert!(parse_message(9, &with(json!({ "sticker": { "file_id": "s" } }))).is_none());
    }

    /// A stand-in Bot API that answers one request and hands back what it got.
    fn stand_in(reply: &'static str) -> (Bot, std::thread::JoinHandle<String>) {
        let (bot, server) = stand_in_for(vec![("200 OK", reply)]);
        let server = std::thread::spawn(move || server.join().unwrap().remove(0));
        (bot, server)
    }

    /// One that answers a request with each reply in turn, and hands back
    /// every request it got.
    fn stand_in_for(
        replies: Vec<(&'static str, &'static str)>,
    ) -> (Bot, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, reply) in replies {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_millis(500)))
                    .unwrap();
                let mut got = Vec::new();
                let mut buffer = [0u8; 8192];
                while let Ok(read) = stream.read(&mut buffer) {
                    if read == 0 {
                        break;
                    }
                    got.extend_from_slice(&buffer[..read]);
                }
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
                requests.push(String::from_utf8_lossy(&got).into_owned());
            }
            requests
        });
        let bot = Bot {
            client: Client::new(),
            base: format!("http://127.0.0.1:{port}/botTEST"),
            files: String::new(),
            pause: |_| {},
        };
        (bot, server)
    }

    #[test]
    fn a_rate_limited_message_is_sent_again_when_telegram_says() {
        let (bot, server) = stand_in_for(vec![
            (
                "429 Too Many Requests",
                r#"{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 3","parameters":{"retry_after":3}}"#,
            ),
            ("502 Bad Gateway", "<html>bad gateway</html>"),
            ("200 OK", r#"{"ok":true,"result":{"message_id":9}}"#),
        ]);
        assert_eq!(bot.send(42, "Done, tests pass.", false).unwrap(), 9);
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests.iter().all(|got| got.contains("Done, tests pass.")));
    }

    #[test]
    fn retries_wait_as_asked_and_give_up_in_the_end() {
        let limited = ApiError {
            code: Some(429),
            retry_after: Some(7),
            ..ApiError::local("Too Many Requests")
        };
        assert_eq!(retry_wait(&limited, 0), Some(Duration::from_secs(7)));
        let long = ApiError {
            retry_after: Some(3600),
            ..limited.clone()
        };
        assert_eq!(retry_wait(&long, 0), None, "kept for later instead");
        let dropped = ApiError::network("Couldn't reach Telegram.");
        assert_eq!(retry_wait(&dropped, 0), Some(Duration::from_secs(1)));
        assert_eq!(retry_wait(&dropped, BACKOFF_SECS.len()), None);
        let refused = ApiError {
            code: Some(400),
            ..ApiError::local("Bad Request: chat not found")
        };
        assert_eq!(retry_wait(&refused, 0), None);
        // Sent and never answered: it may have arrived, so it isn't sent again.
        let unanswered = ApiError::unanswered("Telegram didn't answer in time.");
        assert_eq!(retry_wait(&unanswered, 0), None);
        assert!(unanswered.may_have_arrived() && !unanswered.refused());
        assert!(refused.refused() && !dropped.refused());
    }

    /// A stand-in that takes every request for `open` and never answers one:
    /// it holds each connection for `hold`, then drops it. Hands back how
    /// many requests came.
    fn never_answers(open: Duration, hold: Duration) -> (u16, std::thread::JoinHandle<usize>) {
        use std::io::Read;
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + open;
            let mut count = 0;
            while std::time::Instant::now() < deadline {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                count += 1;
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_millis(200)))
                    .unwrap();
                let mut buffer = [0u8; 16 * 1024];
                while matches!(stream.read(&mut buffer), Ok(read) if read > 0) {}
                std::thread::sleep(hold);
            }
            count
        });
        (port, server)
    }

    fn bot_at(port: u16, timeout: Option<Duration>) -> Bot {
        let mut client = Client::builder();
        if let Some(timeout) = timeout {
            client = client.timeout(timeout);
        }
        Bot {
            client: client.build().unwrap(),
            base: format!("http://127.0.0.1:{port}/botTEST"),
            files: String::new(),
            pause: |_| {},
        }
    }

    #[test]
    fn a_message_that_went_out_unanswered_may_have_arrived_and_is_not_retried() {
        // The connection drops once the request is in.
        let (port, server) = never_answers(Duration::from_millis(1500), Duration::ZERO);
        let bot = bot_at(port, None);
        let err = bot.send(42, "Which branch?", false).unwrap_err();
        assert!(err.may_have_arrived(), "{err:?}");
        assert_eq!(server.join().unwrap(), 1, "sent once, not retried");

        // Telegram takes longer than Keel waits.
        let (port, server) = never_answers(Duration::from_millis(1500), Duration::from_millis(900));
        let bot = bot_at(port, Some(Duration::from_millis(300)));
        let err = bot.send(42, "Done, tests pass.", false).unwrap_err();
        assert!(err.may_have_arrived(), "{err:?}");
        assert_eq!(server.join().unwrap(), 1, "sent once, not retried");

        // A question with buttons, or an edit, isn't sent again either, not
        // even as plain text: a second copy would break the question.
        let buttons = vec![("Yes".to_string(), "q:1:0".to_string())];
        let (port, server) = never_answers(Duration::from_millis(1500), Duration::ZERO);
        let err = bot_at(port, None)
            .send_choices(42, "Allow it?", &buttons)
            .unwrap_err();
        assert!(err.may_have_arrived(), "{err:?}");
        assert_eq!(server.join().unwrap(), 1);
        let (port, server) = never_answers(Duration::from_millis(1500), Duration::ZERO);
        let err = bot_at(port, None)
            .show_answer(42, 7, "Allow it?", "Yes")
            .unwrap_err();
        assert!(err.may_have_arrived(), "{err:?}");
        assert_eq!(server.join().unwrap(), 1);

        // Of a long reply, the piece that may have arrived is handed back on
        // its own, for the caller to resend once, and isn't tried as plain
        // text here; the pieces after it are the rest.
        let (port, server) = never_answers(Duration::from_millis(1500), Duration::ZERO);
        let bot = bot_at(port, None);
        let reply = format!("{}\n\n{}", "a".repeat(3000), "b".repeat(3000));
        let unsent = bot.send_markdown(42, &reply).unwrap_err();
        assert!(unsent.error.may_have_arrived());
        assert_eq!(unsent.unconfirmed, Some("a".repeat(3000)));
        assert_eq!(unsent.rest, "b".repeat(3000));
        assert_eq!(server.join().unwrap(), 1);
    }

    #[test]
    fn reads_button_taps() {
        let update = json!({
            "update_id": 11,
            "callback_query": {
                "id": "cb1",
                "from": { "id": 42, "first_name": "Ale" },
                "message": { "message_id": 9, "chat": { "id": 42, "type": "private" }, "text": "Which branch?" },
                "data": "q:5:1"
            }
        });
        assert!(parse_message(11, &update).is_none());
        let tap = parse_callback(&update).unwrap();
        assert_eq!(tap.id, "cb1");
        assert_eq!(tap.from_id, 42);
        assert_eq!((tap.chat_id, tap.message_id), (Some(42), Some(9)));
        assert_eq!(tap.data, "q:5:1");
        // A message too old for Telegram to include still has who tapped.
        let bare =
            json!({ "update_id": 12, "callback_query": { "id": "cb2", "from": { "id": 42 } } });
        let tap = parse_callback(&bare).unwrap();
        assert_eq!(
            (tap.chat_id, tap.message_id, tap.data.as_str()),
            (None, None, "")
        );
    }

    #[test]
    fn choices_go_out_as_buttons_and_taps_are_answered() {
        let (bot, server) = stand_in(r#"{"ok":true,"result":{"message_id":31}}"#);
        let buttons = vec![
            ("main".to_string(), "q:5:0".to_string()),
            ("dev".to_string(), "q:5:1".to_string()),
        ];
        assert_eq!(
            bot.send_choices(42, "Which **branch**?", &buttons).unwrap(),
            31
        );
        let request = server.join().unwrap();
        assert!(
            request.starts_with("POST /botTEST/sendMessage "),
            "{request}"
        );
        // One button to a row.
        assert!(request.contains(r#""inline_keyboard":[[{"#), "{request}");
        assert_eq!(request.matches("}],[{").count(), 1, "{request}");
        for part in [
            r#""callback_data":"q:5:0""#,
            r#""text":"main""#,
            r#""callback_data":"q:5:1""#,
        ] {
            assert!(request.contains(part), "{request}");
        }
        assert!(request.contains("Which <b>branch</b>?"));

        let (bot, server) = stand_in(r#"{"ok":true,"result":true}"#);
        bot.answer_callback("cb1", Some("That question is closed"))
            .unwrap();
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /botTEST/answerCallbackQuery "));
        assert!(request.contains(r#""callback_query_id":"cb1""#));
        assert!(request.contains("That question is closed"));

        let (bot, server) = stand_in(r#"{"ok":true,"result":{"message_id":31}}"#);
        bot.show_answer(42, 31, "Which branch?", "dev <1>").unwrap();
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /botTEST/editMessageText "));
        assert!(request.contains(r#""message_id":31"#));
        assert!(request.contains("You chose:</i> <b>dev &lt;1&gt;</b>"));
        assert!(
            !request.contains("reply_markup"),
            "the edit takes the buttons away"
        );

        let (bot, server) = stand_in(r#"{"ok":true,"result":{"message_id":31}}"#);
        bot.show_closed(
            42,
            31,
            "Allow it?",
            "Closed: the agent isn't waiting for this any more.",
        )
        .unwrap();
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /botTEST/editMessageText "));
        assert!(request
            .contains("Allow it?\\n\\n<i>Closed: the agent isn't waiting for this any more.</i>"));
        assert!(!request.contains("reply_markup"));
    }

    #[test]
    fn a_message_that_cant_go_out_says_what_is_left() {
        // Nothing listens here, so every try fails to connect.
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let bot = Bot {
            client: Client::new(),
            base: format!("http://127.0.0.1:{port}/botTEST"),
            files: String::new(),
            pause: |_| {},
        };
        let unsent = bot.send_markdown(42, "**Done.** All green.").unwrap_err();
        // Never connected, so it can't have arrived: retried, then all kept.
        assert!(unsent.error.network && unsent.error.is_transient());
        assert!(!unsent.error.may_have_arrived());
        assert_eq!(unsent.unconfirmed, None);
        assert_eq!(unsent.rest, "**Done.** All green.");
    }

    #[test]
    fn pictures_and_videos_show_in_the_chat_and_the_rest_go_as_documents() {
        let dir = std::env::temp_dir().join(format!("keel-tg-upload-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shot = dir.join("shot.png");
        std::fs::write(&shot, b"not really a png").unwrap();

        let (bot, server) = stand_in(r#"{"ok":true,"result":{"message_id":5}}"#);
        bot.send_file(42, &shot, Some("the bug")).unwrap();
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /botTEST/sendPhoto "), "{request}");
        assert!(request.contains("name=\"chat_id\"\r\n\r\n42"));
        assert!(request.contains("name=\"caption\"\r\n\r\nthe bug"));
        assert!(request.contains("name=\"photo\"; filename=\"shot.png\""));
        assert!(request.contains("not really a png"));

        let log = dir.join("build.log");
        std::fs::write(&log, b"ok").unwrap();
        let (bot, server) = stand_in(r#"{"ok":true,"result":{"message_id":6}}"#);
        bot.send_file(42, &log, None).unwrap();
        let request = server.join().unwrap();
        assert!(
            request.starts_with("POST /botTEST/sendDocument "),
            "{request}"
        );
        assert!(request.contains("name=\"document\"; filename=\"build.log\""));
        assert!(!request.contains("name=\"caption\""));

        // A recording plays in the chat rather than arriving as a download.
        let clip = dir.join("chaff-preview.mp4");
        std::fs::write(&clip, b"not really a video").unwrap();
        let (bot, server) = stand_in(r#"{"ok":true,"result":{"message_id":7}}"#);
        bot.send_file(42, &clip, Some("the chaff")).unwrap();
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /botTEST/sendVideo "), "{request}");
        assert!(request.contains("name=\"video\"; filename=\"chaff-preview.mp4\""));
        assert!(request.contains("name=\"supports_streaming\"\r\n\r\ntrue"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
