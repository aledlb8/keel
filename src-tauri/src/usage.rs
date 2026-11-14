//! Subscription usage for the agent CLIs Keel launches.
//!
//! Keel does not mint credentials. Each vendor's own CLI already wrote an auth
//! file; we read it and call the same quota endpoint that CLI uses for `/usage`
//! or `/status`. Agents with no reachable quota API are omitted from the snapshot.
//!
//! Those auth files belong to the CLIs. Claude, Codex and Grok hand out a new
//! refresh token with every refresh, and a CLI that is running holds its pair
//! in memory and renews it itself. So Keel uses a token while it is good, and
//! when it has expired:
//!
//! - if that login's CLI is running in Keel (`running` on the query, which the
//!   main window works out from its panes and the Telegram assistant, and the
//!   same set it last sent; see `busy`) or in another Keel using the same
//!   config folder, Keel waits: the CLI renews it on its next request, and
//!   spending the same refresh token first would leave that CLI holding a
//!   dead one. A CLI running outside any Keel cannot be seen;
//! - if nothing is running it — the login you switch to in the morning — Keel
//!   renews it the careful way described in `renew`: re-reading the file before
//!   refreshing and before writing, letting a CLI that got there first win,
//!   writing the expiry with the tokens, and replacing the file atomically;
//! - if the vendor refuses the refresh, the sign-in really has expired.
//!
//! Only a 401 from a usage request means the token is not accepted; any other
//! refusal (a 403 from an account without access, or from bot protection in
//! front of the service) is reported as it is and never leads to a renewal.
//! A token turned down after renewing gets no second renewal until the file
//! changes (see `renew`).
//!
//! Gemini's Google sign-in does not rotate its refresh token, so Keel gets
//! itself a short-lived access token from it, in memory only; that file is
//! never touched.

mod busy;
mod renew;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use reqwest::blocking::Client;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::pty::home_dir;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// A token is only taken as expired this long after its recorded expiry, so
/// clocks that disagree a little do not hide a working sign-in.
const EXPIRY_GRACE_MS: u64 = 60_000;

const UNREACHABLE: &str = "Couldn't reach the usage service.";

const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";

const CODEX_USAGE_URL: &str = "https://chatgpt.com/backend-api/wham/usage";

const GEMINI_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GEMINI_LOAD_URL: &str = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const GEMINI_QUOTA_URL: &str = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";
// Public installed-app client shipped by Gemini CLI. Not a secret.
const GEMINI_CLIENT_ID: &str =
    "681255809395-oo8ft2oprdrnp8qvt5l3j5pl19ae17ez.apps.googleusercontent.com";
const GEMINI_CLIENT_SECRET: &str = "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";

const GROK_CREDITS_URL: &str = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GROK_MONTHLY_URL: &str = "https://cli-chat-proxy.grok.com/v1/billing";

const OPENCODE_GO_USAGE_URL: &str = "https://opencode.ai/zen/go/v1/usage";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageAgentQuery {
    pub id: String,
    pub short: String,
    pub name: String,
    pub accent: String,
    #[serde(default)]
    pub account_id: Option<String>,
    /// This login's CLI is running in Keel right now, so it renews its own
    /// sign-in and Keel must not.
    #[serde(default)]
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub used_percent: f64,
    pub window_minutes: u32,
    pub resets_at: Option<u64>,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    pub agent_id: String,
    pub account_id: Option<String>,
    pub short: String,
    pub name: String,
    pub accent: String,
    pub plan: Option<String>,
    pub windows: Vec<UsageWindow>,
    pub status: String,
    pub error: Option<String>,
    pub updated_at: u64,
    /// The windows are numbers the CLI saved, dated by when it wrote them —
    /// not an answer from the service just now. Only these may be judged
    /// older than what the meter already shows; a live answer never is, or a
    /// clock set back would keep old numbers looking current.
    pub saved: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshot {
    pub agents: Vec<AgentUsage>,
    pub fetched_at: u64,
}

struct Creds {
    access: String,
    /// Present when the token came from a file Keel may renew it in.
    refresh: Option<String>,
    /// When the access token stops working, as the CLI recorded it.
    expires_at: Option<u64>,
    extra: HeaderMap,
}

impl Creds {
    fn expired(&self, now: u64) -> bool {
        renew::expired_at(self.expires_at, now)
    }

    fn from_file(cli: renew::Cli, home: &Path) -> Option<Self> {
        let stored = renew::stored(cli, &read_json(&cli.file(home))?)?;
        Some(Self {
            access: stored.access,
            refresh: stored.refresh,
            expires_at: stored.expires_at,
            extra: HeaderMap::new(),
        })
    }
}

/// What a usage request made of the token it was given.
enum Call<T> {
    Done(T),
    /// The token was turned down.
    Unauthorized,
    Failed(String),
}

/// A usage request that did not answer 200. Only a 401 says the token is not
/// accepted, and only that may lead to a renewal. A 403 is a refusal of
/// something else — an account without access to its usage, or bot
/// protection in front of the service (usage requests go through Keel's
/// tunnel) — and renewing would spend the refresh token for nothing.
fn denied<T>(status: u16) -> Call<T> {
    match status {
        401 => Call::Unauthorized,
        _ => Call::Failed(http_message(status)),
    }
}

/// Run a usage request with a working token: the CLI's own while it is good;
/// for an idle login whose token has expired, one Keel renewed; and never a
/// renewal while that login's CLI is running (see the module comment).
/// `refresh` asks the vendor for a fresh pair (`renew::request_refresh`).
fn with_sign_in<T>(
    cli: renew::Cli,
    home: &Path,
    creds: &Creds,
    query: &UsageAgentQuery,
    refresh: &dyn Fn(&str) -> Result<Value, renew::Refusal>,
    mut call: impl FnMut(&str) -> Call<T>,
) -> Result<T, String> {
    use renew::SignIn;
    let name = query.name.as_str();
    let path = cli.file(home);
    let can_renew = creds.refresh.is_some();
    let mut token = match renew::sign_in(creds.expired(now_ms()), query.running, can_renew) {
        SignIn::Use => creds.access.clone(),
        SignIn::Wait => return Err(renew::waiting_message(name)),
        SignIn::Expired => return Err(expired_message(name)),
        SignIn::Renew => renew::renew(cli, &path, name, None, refresh)?,
    };
    let mut renewed = token != creds.access;
    loop {
        match call(&token) {
            Call::Done(value) => return Ok(value),
            Call::Failed(reason) => return Err(reason),
            // A fresh token turned down too: renewing again would only rotate
            // the pair once more. Not until the file changes.
            Call::Unauthorized if renewed => {
                renew::remember_refused(&path, &token);
                return Err(expired_message(name));
            }
            // Turned down before its recorded expiry: treat it as expired.
            Call::Unauthorized => match renew::sign_in(true, query.running, can_renew) {
                SignIn::Wait => return Err(renew::waiting_message(name)),
                SignIn::Renew => {
                    token = renew::renew(cli, &path, name, Some(&token), refresh)?;
                    renewed = true;
                }
                SignIn::Use | SignIn::Expired => return Err(expired_message(name)),
            },
        }
    }
}

fn now_ms() -> u64 {
    millis(SystemTime::now())
}

fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn expired_message(name: &str) -> String {
    format!("Sign-in expired. Run {name} to renew it.")
}

fn http_message(status: u16) -> String {
    match status {
        403 => format!("Couldn't read usage for this login (HTTP {status})."),
        429 => "Too many usage checks. Trying again shortly.".into(),
        500..=599 => format!("The usage service is having trouble (HTTP {status})."),
        _ => format!("Usage check failed (HTTP {status})."),
    }
}

/// The `exp` claim of a JWT access token, in ms. Codex records no expiry of
/// its own, but its token says when it ends.
fn jwt_expiry(token: &str) -> Option<u64> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    json_time_ms(claims.get("exp"))
}

fn clamp_percent(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    value.clamp(0.0, 100.0)
}

fn window_label(minutes: u32) -> &'static str {
    if minutes <= 360 {
        "5h"
    } else if minutes <= 1_560 {
        "1d"
    } else if minutes <= 10_800 {
        "wk"
    } else {
        "mo"
    }
}

fn usage_window(used_percent: f64, window_minutes: u32, resets_at: Option<u64>) -> UsageWindow {
    UsageWindow {
        used_percent: clamp_percent(used_percent),
        window_minutes,
        resets_at,
        label: window_label(window_minutes).to_string(),
    }
}

fn parse_iso_ms(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    OffsetDateTime::parse(trimmed, &Rfc3339).ok().map(|stamp| {
        let seconds = stamp.unix_timestamp().max(0) as u64;
        seconds * 1000 + u64::from(stamp.nanosecond()) / 1_000_000
    })
}

fn json_time_ms(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(number) => {
            let n = number.as_f64()?;
            if !n.is_finite() || n <= 0.0 {
                return None;
            }
            Some(if n > 10_000_000_000.0 {
                n as u64
            } else {
                (n * 1000.0) as u64
            })
        }
        Value::String(text) => {
            if let Ok(n) = text.parse::<f64>() {
                if n.is_finite() && n > 0.0 {
                    return Some(if n > 10_000_000_000.0 {
                        n as u64
                    } else {
                        (n * 1000.0) as u64
                    });
                }
            }
            parse_iso_ms(text)
        }
        _ => None,
    }
}

fn json_f64(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.parse().ok(),
        _ => None,
    }
}

fn url_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn form_body(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(key, value)| format!("{key}={}", url_encode(value)))
        .collect::<Vec<_>>()
        .join("&")
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn account_dir(app: &AppHandle, account_id: &str) -> Option<PathBuf> {
    let valid = account_id
        .chars()
        .all(|ch| ch == '_' || ch == '-' || ch.is_ascii_alphanumeric());
    if !valid || account_id.is_empty() {
        return None;
    }
    Some(
        app.path()
            .app_config_dir()
            .ok()?
            .join("accounts")
            .join(account_id),
    )
}

fn data_home() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
        return Some(PathBuf::from(xdg));
    }
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .or_else(|| home_dir().map(|home| home.join("AppData").join("Roaming")))
    }
    #[cfg(not(windows))]
    {
        home_dir().map(|home| home.join(".local").join("share"))
    }
}

/// Where a CLI keeps its files when no Keel profile is chosen: its own
/// override variable when set — as the CLI itself, the hook installer and the
/// Grok capture read it — else its folder in the user's home. Every reader
/// of a CLI's files (limits, the trail, Codex linking, hand-off) comes here.
fn default_home(agent_id: &str) -> Option<PathBuf> {
    resolve_default_home(agent_id, |name| std::env::var_os(name), home_dir())
}

fn resolve_default_home(
    agent_id: &str,
    variable: impl Fn(&str) -> Option<std::ffi::OsString>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    let overridden = match agent_id {
        "claude" => Some("CLAUDE_CONFIG_DIR"),
        "codex" => Some("CODEX_HOME"),
        "grok" => Some("GROK_HOME"),
        _ => None,
    }
    .and_then(variable)
    .filter(|value| !value.is_empty())
    .map(PathBuf::from);
    if overridden.is_some() {
        return overridden;
    }
    let home = home?;
    match agent_id {
        "claude" => Some(home.join(".claude")),
        "codex" => Some(home.join(".codex")),
        "gemini" => Some(home.join(".gemini")),
        "grok" => Some(home.join(".grok")),
        "opencode" => data_home().map(|base| base.join("opencode")),
        _ => None,
    }
}

#[cfg(test)]
mod default_home_tests {
    use std::ffi::OsString;
    use std::path::PathBuf;

    #[test]
    fn a_cli_home_variable_wins_over_the_home_folder() {
        let home = Some(PathBuf::from("/home/me"));
        let set = |name: &str| match name {
            "CODEX_HOME" => Some(OsString::from("/elsewhere/codex")),
            "GROK_HOME" => Some(OsString::from("/elsewhere/grok")),
            "CLAUDE_CONFIG_DIR" => Some(OsString::from("")),
            _ => None,
        };
        let pick = |agent: &str| super::resolve_default_home(agent, set, home.clone());
        assert_eq!(pick("codex"), Some(PathBuf::from("/elsewhere/codex")));
        assert_eq!(pick("grok"), Some(PathBuf::from("/elsewhere/grok")));
        // Set but empty means unset, as the CLIs read it.
        assert_eq!(
            pick("claude"),
            Some(PathBuf::from("/home/me").join(".claude"))
        );
        assert_eq!(
            pick("gemini"),
            Some(PathBuf::from("/home/me").join(".gemini"))
        );
        let unset = |_: &str| None;
        assert_eq!(
            super::resolve_default_home("codex", unset, home.clone()),
            Some(PathBuf::from("/home/me").join(".codex"))
        );
        // The variable is enough even without a home folder.
        assert_eq!(
            super::resolve_default_home("codex", set, None),
            Some(PathBuf::from("/elsewhere/codex"))
        );
    }
}

pub(crate) fn config_home(
    app: &AppHandle,
    agent_id: &str,
    account_id: Option<&str>,
) -> Option<PathBuf> {
    if let Some(account_id) = account_id.filter(|id| !id.is_empty()) {
        let dir = account_dir(app, account_id)?;
        if agent_id == "opencode" {
            let nested = dir.join("opencode");
            if nested.is_dir() || nested.join("auth.json").is_file() {
                return Some(nested);
            }
        }
        return Some(dir);
    }
    default_home(agent_id)
}

fn http_client(proxy: Option<&str>) -> Result<Client, String> {
    let mut builder = Client::builder().timeout(REQUEST_TIMEOUT);
    if let Some(proxy) = proxy.filter(|url| !url.is_empty()) {
        builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|err| err.to_string())?);
    }
    builder.build().map_err(|err| err.to_string())
}

fn header_map(pairs: &[(&str, &str)]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (key, value) in pairs {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(key.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.insert(name, val);
        }
    }
    headers
}

fn send_json(
    client: &Client,
    method: reqwest::Method,
    url: &str,
    headers: &HeaderMap,
    body: Option<&Value>,
) -> Result<(u16, Value), String> {
    let mut request = client.request(method, url).headers(headers.clone());
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().map_err(|err| err.to_string())?;
    let status = response.status().as_u16();
    let value = response.json::<Value>().unwrap_or(Value::Null);
    Ok((status, value))
}

fn post_form(client: &Client, url: &str, pairs: &[(&str, &str)]) -> Result<Value, String> {
    let response = client
        .post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .body(form_body(pairs))
        .send()
        .map_err(|err| err.to_string())?;
    if !response.status().is_success() {
        return Err(format!("http {}", response.status()));
    }
    response.json().map_err(|err| err.to_string())
}

fn json_access_token(value: &Value) -> Option<String> {
    value
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string)
}

fn failed(query: &UsageAgentQuery, error: impl Into<String>) -> AgentUsage {
    AgentUsage {
        agent_id: query.id.clone(),
        account_id: query.account_id.clone(),
        short: query.short.clone(),
        name: query.name.clone(),
        accent: query.accent.clone(),
        plan: None,
        windows: Vec::new(),
        status: "error".into(),
        error: Some(error.into()),
        updated_at: now_ms(),
        saved: false,
    }
}

fn ok(
    query: &UsageAgentQuery,
    plan: Option<String>,
    windows: Vec<UsageWindow>,
) -> Option<AgentUsage> {
    if windows.is_empty() {
        return None;
    }
    Some(AgentUsage {
        agent_id: query.id.clone(),
        account_id: query.account_id.clone(),
        short: query.short.clone(),
        name: query.name.clone(),
        accent: query.accent.clone(),
        plan,
        windows,
        status: "ok".into(),
        error: None,
        updated_at: now_ms(),
        saved: false,
    })
}

fn parse_claude_usage(data: &Value) -> Vec<UsageWindow> {
    let mut windows = Vec::new();
    if let Some(window) = claude_window(data.get("five_hour"), 300) {
        windows.push(window);
    }
    if let Some(window) = claude_window(data.get("seven_day"), 10_080) {
        windows.push(window);
    }
    let fable = data
        .get("fable_weekly")
        .or_else(|| data.get("fable_seven_day"))
        .or_else(|| data.get("seven_day_fable"))
        .or_else(|| data.get("seven_day_opus"));
    if let Some(mut window) = claude_window(fable, 10_080) {
        let is_fable = data.get("fable_weekly").is_some()
            || data.get("fable_seven_day").is_some()
            || data.get("seven_day_fable").is_some();
        if is_fable {
            window.label = "Fable".into();
        } else {
            window.label = "Opus".into();
        }
        windows.push(window);
    }
    if let Some(Value::Array(limits)) = data.get("limits") {
        for limit in limits {
            let kind = limit.get("kind").and_then(Value::as_str).unwrap_or("");
            let name = limit
                .pointer("/scope/model/display_name")
                .and_then(Value::as_str)
                .unwrap_or("");
            if kind == "weekly_scoped" && name.eq_ignore_ascii_case("fable") {
                if let Some(percent) = json_f64(limit.get("percent")) {
                    let mut window =
                        usage_window(percent, 10_080, json_time_ms(limit.get("resets_at")));
                    window.label = "Fable".into();
                    if !windows.iter().any(|item| item.label == "Fable") {
                        windows.push(window);
                    }
                }
            }
        }
    }
    windows
}

fn claude_window(raw: Option<&Value>, minutes: u32) -> Option<UsageWindow> {
    let object = raw?;
    let used = json_f64(object.get("utilization"))
        .or_else(|| json_f64(object.get("used_percentage")))
        .or_else(|| json_f64(object.get("used_percent")))?;
    Some(usage_window(
        used,
        minutes,
        json_time_ms(object.get("resets_at")),
    ))
}

fn parse_codex_usage(data: &Value) -> (Option<String>, Vec<UsageWindow>) {
    let plan = data
        .get("plan_type")
        .and_then(Value::as_str)
        .map(str::to_string);
    let rate = data.get("rate_limit").unwrap_or(&Value::Null);
    let mut classified: Vec<(u32, f64, Option<u64>)> = Vec::new();
    for key in ["primary_window", "secondary_window"] {
        if let Some(window) = rate.get(key) {
            if let Some(parsed) = codex_raw_window(window) {
                classified.push(parsed);
            }
        }
    }
    if let Some(Value::Array(extra)) = rate.get("additional_rate_limits") {
        for window in extra {
            if let Some(parsed) = codex_raw_window(window) {
                classified.push(parsed);
            }
        }
    }
    let windows = classified
        .into_iter()
        .map(|(minutes, used, reset)| usage_window(used, minutes, reset))
        .collect();
    (plan, windows)
}

fn codex_raw_window(raw: &Value) -> Option<(u32, f64, Option<u64>)> {
    let used = json_f64(raw.get("used_percent"))?;
    let seconds = json_f64(raw.get("limit_window_seconds")).unwrap_or(0.0);
    let minutes = if seconds > 0.0 {
        (seconds / 60.0).ceil().max(1.0) as u32
    } else {
        300
    };
    Some((minutes, used, json_time_ms(raw.get("reset_at"))))
}

fn parse_gemini_quota(data: &Value) -> Vec<UsageWindow> {
    let buckets = data
        .get("buckets")
        .or_else(|| data.get("quotaBuckets"))
        .and_then(Value::as_array);
    let Some(buckets) = buckets else {
        return Vec::new();
    };
    let mut best: Vec<(String, UsageWindow)> = Vec::new();
    for bucket in buckets {
        let token_type = bucket
            .get("tokenType")
            .or_else(|| bucket.get("token_type"))
            .and_then(Value::as_str)
            .unwrap_or("REQUESTS");
        if !token_type.eq_ignore_ascii_case("REQUESTS") {
            continue;
        }
        let Some(remaining) = json_f64(bucket.get("remainingFraction"))
            .or_else(|| json_f64(bucket.get("remaining_fraction")))
        else {
            continue;
        };
        let used = (1.0 - remaining) * 100.0;
        let reset = json_time_ms(bucket.get("resetTime"))
            .or_else(|| json_time_ms(bucket.get("reset_time")));
        let model = bucket
            .get("modelId")
            .or_else(|| bucket.get("model_id"))
            .and_then(Value::as_str)
            .unwrap_or("Gemini");
        let label = gemini_bucket_label(model);
        let mut window = usage_window(used, 1_440, reset);
        window.label = label.clone();
        if let Some(existing) = best.iter_mut().find(|(name, _)| *name == label) {
            if window.used_percent > existing.1.used_percent {
                existing.1 = window;
            }
        } else {
            best.push((label, window));
        }
    }
    best.into_iter().map(|(_, window)| window).collect()
}

fn gemini_bucket_label(model: &str) -> String {
    let lower = model.to_ascii_lowercase();
    if lower.contains("flash") {
        "Flash".into()
    } else if lower.contains("pro") {
        "Pro".into()
    } else {
        "1d".into()
    }
}

fn parse_grok_credits(data: &Value) -> Option<UsageWindow> {
    let config = data.get("config")?;
    let used = json_f64(config.get("creditUsagePercent")).or_else(|| {
        let cap = config.pointer("/onDemandCap/val").and_then(Value::as_f64)?;
        let spent = config
            .pointer("/onDemandUsed/val")
            .and_then(Value::as_f64)?;
        if cap > 0.0 {
            Some(spent / cap * 100.0)
        } else {
            Some(0.0)
        }
    })?;
    let period = config.get("currentPeriod");
    let start = period
        .and_then(|p| p.get("start"))
        .and_then(Value::as_str)
        .and_then(parse_iso_ms);
    let end = period
        .and_then(|p| p.get("end"))
        .and_then(Value::as_str)
        .and_then(parse_iso_ms)
        .or_else(|| {
            config
                .get("billingPeriodEnd")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
        });
    let minutes = minutes_between(start, end).unwrap_or(10_080);
    Some(usage_window(used, minutes, end))
}

fn parse_grok_monthly(data: &Value) -> Option<UsageWindow> {
    let config = data.get("config")?;
    let limit = config
        .pointer("/monthlyLimit/val")
        .and_then(Value::as_f64)?;
    if limit <= 0.0 {
        return None;
    }
    let used = config.pointer("/used/val").and_then(Value::as_f64)?;
    let start = config
        .get("billingPeriodStart")
        .and_then(Value::as_str)
        .and_then(parse_iso_ms);
    let end = config
        .get("billingPeriodEnd")
        .and_then(Value::as_str)
        .and_then(parse_iso_ms);
    let minutes = minutes_between(start, end).unwrap_or(43_200);
    Some(usage_window(used / limit * 100.0, minutes, end))
}

fn minutes_between(start: Option<u64>, end: Option<u64>) -> Option<u32> {
    let start = start?;
    let end = end?;
    if end <= start {
        return None;
    }
    Some(((end - start) / 60_000).max(1) as u32)
}

fn parse_opencode_go(data: &Value) -> Vec<UsageWindow> {
    let usage = data.get("usage").unwrap_or(data);
    let mut windows = Vec::new();
    for (key, minutes) in [("rolling", 300), ("weekly", 10_080), ("monthly", 43_200)] {
        if let Some(entry) = usage.get(key) {
            if let Some(percent) = json_f64(entry.get("percent"))
                .or_else(|| json_f64(entry.get("usagePercent")))
                .or_else(|| json_f64(entry.get("usage_percent")))
            {
                windows.push(usage_window(
                    percent,
                    minutes,
                    json_time_ms(entry.get("resetsAt"))
                        .or_else(|| json_time_ms(entry.get("resets_at"))),
                ));
            }
        }
    }
    windows
}

fn claude_creds(home: &Path) -> Option<Creds> {
    // A token from the keychain has no file to renew it in, and no recorded expiry.
    Creds::from_file(renew::Cli::Claude, home).or_else(|| {
        Some(Creds {
            access: claude_keychain_token()?,
            refresh: None,
            expires_at: None,
            extra: HeaderMap::new(),
        })
    })
}

fn claude_keychain_token() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("security")
            .args([
                "find-generic-password",
                "-s",
                "Claude Code-credentials",
                "-w",
            ])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let raw = String::from_utf8(output.stdout).ok()?;
        let parsed: Value = serde_json::from_str(raw.trim()).ok()?;
        return parsed
            .pointer("/claudeAiOauth/accessToken")
            .and_then(Value::as_str)
            .map(str::to_string);
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Numbers Claude left on disk, dated by when the file was written — never by
/// when Keel happened to read it.
struct Saved {
    windows: Vec<UsageWindow>,
    at: u64,
}

fn claude_saved(home: &Path) -> Option<Saved> {
    let path = home.join("last_rate_limits.json");
    let at = std::fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .ok()
        .map(millis)?;
    let windows = parse_claude_usage(&read_json(&path)?);
    (!windows.is_empty()).then_some(Saved { windows, at })
}

fn claude_call(client: &Client, token: &str, query: &UsageAgentQuery) -> Call<AgentUsage> {
    let headers = header_map(&[
        ("Authorization", &format!("Bearer {token}")),
        ("anthropic-beta", "oauth-2025-04-20"),
        ("User-Agent", "claude-code/2.1.0"),
        ("Accept", "application/json"),
    ]);
    match send_json(
        client,
        reqwest::Method::GET,
        CLAUDE_USAGE_URL,
        &headers,
        None,
    ) {
        Ok((200, value)) => match ok(query, None, parse_claude_usage(&value)) {
            Some(usage) => Call::Done(usage),
            None => Call::Failed("Claude's answer had no usage windows in it.".into()),
        },
        Ok((status, _)) => denied(status),
        Err(_) => Call::Failed(UNREACHABLE.into()),
    }
}

fn fetch_claude(client: &Client, home: &Path, query: &UsageAgentQuery) -> Option<AgentUsage> {
    let cli = renew::Cli::Claude;
    let refresh = |token: &str| renew::request_refresh(cli, client, token);
    let failure = match claude_creds(home) {
        Some(creds) => {
            match with_sign_in(cli, home, &creds, query, &refresh, |token| {
                claude_call(client, token, query)
            }) {
                Ok(usage) => return Some(usage),
                Err(reason) => Some(reason),
            }
        }
        None => None,
    };
    match claude_saved(home) {
        // Older numbers, honestly dated, beat none; the reason says why they
        // are not live.
        Some(saved) => Some(AgentUsage {
            agent_id: query.id.clone(),
            account_id: query.account_id.clone(),
            short: query.short.clone(),
            name: query.name.clone(),
            accent: query.accent.clone(),
            plan: None,
            windows: saved.windows,
            status: "ok".into(),
            error: Some(failure.unwrap_or_else(|| "Not signed in.".into())),
            updated_at: saved.at,
            saved: true,
        }),
        None => failure.map(|reason| failed(query, reason)),
    }
}

fn codex_creds(home: &Path) -> Option<Creds> {
    let mut creds = Creds::from_file(renew::Cli::Codex, home)?;
    let auth = read_json(&renew::Cli::Codex.file(home))?;
    let tokens = auth.get("tokens").unwrap_or(&auth);
    if let Some(account) = tokens.get("account_id").and_then(Value::as_str) {
        if let Ok(value) = HeaderValue::from_str(account) {
            creds.extra.insert("ChatGPT-Account-Id", value);
        }
    }
    Some(creds)
}

fn codex_call(
    client: &Client,
    token: &str,
    extra: &HeaderMap,
    query: &UsageAgentQuery,
) -> Call<Option<AgentUsage>> {
    let mut headers = header_map(&[
        ("Authorization", &format!("Bearer {token}")),
        ("User-Agent", "codex-cli"),
        ("OpenAI-Beta", "codex-1"),
        ("originator", "Codex Desktop"),
        ("Accept", "application/json"),
    ]);
    headers.extend(extra.clone());
    match send_json(
        client,
        reqwest::Method::GET,
        CODEX_USAGE_URL,
        &headers,
        None,
    ) {
        // An answer with no windows is a plan with nothing to meter.
        Ok((200, value)) => {
            let (plan, windows) = parse_codex_usage(&value);
            Call::Done(ok(query, plan, windows))
        }
        Ok((status, _)) => denied(status),
        Err(_) => Call::Failed(UNREACHABLE.into()),
    }
}

fn fetch_codex(client: &Client, home: &Path, query: &UsageAgentQuery) -> Option<AgentUsage> {
    let creds = codex_creds(home)?;
    let cli = renew::Cli::Codex;
    let refresh = |token: &str| renew::request_refresh(cli, client, token);
    match with_sign_in(cli, home, &creds, query, &refresh, |token| {
        codex_call(client, token, &creds.extra, query)
    }) {
        Ok(usage) => usage,
        Err(reason) => Some(failed(query, reason)),
    }
}

struct GeminiCreds {
    access: Option<String>,
    refresh: Option<String>,
    expires_at: Option<u64>,
}

fn gemini_creds(home: &Path) -> Option<GeminiCreds> {
    let auth = read_json(&home.join("oauth_creds.json"))?;
    let text = |key: &str| {
        auth.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(str::to_string)
    };
    let creds = GeminiCreds {
        access: text("access_token"),
        refresh: text("refresh_token"),
        expires_at: json_time_ms(auth.get("expiry_date")),
    };
    (creds.access.is_some() || creds.refresh.is_some()).then_some(creds)
}

/// Access tokens Keel got for itself from a Gemini refresh token, by refresh
/// token, with when each stops working. Memory only: the CLI's file is never
/// written, and Google does not rotate the refresh token, so the CLI's own
/// sign-in is untouched.
static GEMINI_TOKENS: LazyLock<Mutex<HashMap<String, (String, u64)>>> =
    LazyLock::new(Default::default);

fn gemini_tokens() -> std::sync::MutexGuard<'static, HashMap<String, (String, u64)>> {
    GEMINI_TOKENS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn gemini_token(client: &Client, refresh: &str) -> Option<String> {
    let now = now_ms();
    if let Some((access, until)) = gemini_tokens().get(refresh) {
        if *until > now {
            return Some(access.clone());
        }
    }
    let value = post_form(
        client,
        GEMINI_TOKEN_URL,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", GEMINI_CLIENT_ID),
            ("client_secret", GEMINI_CLIENT_SECRET),
            ("refresh_token", refresh),
        ],
    )
    .ok()?;
    let access = json_access_token(&value)?;
    let lifetime = json_f64(value.get("expires_in"))
        .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
        .unwrap_or(3_600.0);
    let until = now + ((lifetime * 1000.0) as u64).saturating_sub(EXPIRY_GRACE_MS);
    gemini_tokens().insert(refresh.to_string(), (access.clone(), until));
    Some(access)
}

enum Denied {
    /// The token was turned down.
    Auth,
    Other(String),
}

fn gemini_quota(
    client: &Client,
    token: &str,
    query: &UsageAgentQuery,
) -> Result<Option<AgentUsage>, Denied> {
    let headers = header_map(&[
        ("Authorization", &format!("Bearer {token}")),
        ("Content-Type", "application/json"),
        ("Accept", "application/json"),
    ]);
    let load_body = json!({
        "metadata": { "ideType": "GEMINI_CLI", "pluginType": "GEMINI" }
    });
    let loaded = match send_json(
        client,
        reqwest::Method::POST,
        GEMINI_LOAD_URL,
        &headers,
        Some(&load_body),
    ) {
        Ok((200, value)) => value,
        Ok((401, _)) => return Err(Denied::Auth),
        Ok((status, _)) => return Err(Denied::Other(http_message(status))),
        Err(_) => return Err(Denied::Other(UNREACHABLE.into())),
    };
    let project = loaded
        .get("cloudaicompanionProject")
        .or_else(|| loaded.get("cloudAiCompanionProject"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let plan = loaded
        .pointer("/currentTier/id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let quota_body = if project.is_empty() {
        json!({})
    } else {
        json!({ "project": project })
    };
    match send_json(
        client,
        reqwest::Method::POST,
        GEMINI_QUOTA_URL,
        &headers,
        Some(&quota_body),
    ) {
        // No quota buckets is nothing to meter. A 403 is not the token (see
        // `denied`).
        Ok((200, quota)) => Ok(ok(query, plan, parse_gemini_quota(&quota))),
        Ok((401, _)) => Err(Denied::Auth),
        Ok((status, _)) => Err(Denied::Other(http_message(status))),
        Err(_) => Err(Denied::Other(UNREACHABLE.into())),
    }
}

fn fetch_gemini(client: &Client, home: &Path, query: &UsageAgentQuery) -> Option<AgentUsage> {
    let creds = gemini_creds(home)?;
    let now = now_ms();
    let cli_token = creds.access.clone().filter(|_| {
        !creds
            .expires_at
            .is_some_and(|at| at.saturating_add(EXPIRY_GRACE_MS) <= now)
    });
    let Some(mut token) = cli_token.or_else(|| {
        creds
            .refresh
            .as_deref()
            .and_then(|refresh| gemini_token(client, refresh))
    }) else {
        return Some(failed(query, expired_message(&query.name)));
    };
    for _ in 0..2 {
        match gemini_quota(client, &token, query) {
            Ok(usage) => return usage,
            Err(Denied::Other(reason)) => return Some(failed(query, reason)),
            Err(Denied::Auth) => {
                // Whichever token that was, it is no good: get a new one once.
                let Some(refresh) = creds.refresh.as_deref() else {
                    break;
                };
                gemini_tokens().remove(refresh);
                match gemini_token(client, refresh) {
                    Some(next) => token = next,
                    None => break,
                }
            }
        }
    }
    Some(failed(query, expired_message(&query.name)))
}

fn grok_creds(home: &Path) -> Option<Creds> {
    Creds::from_file(renew::Cli::Grok, home)
}

fn grok_headers(token: &str) -> HeaderMap {
    header_map(&[
        ("Authorization", &format!("Bearer {token}")),
        ("X-XAI-Token-Auth", "xai-grok-cli"),
        ("x-grok-client-identifier", "grok-cli"),
        ("x-grok-client-version", "0.2.93"),
        ("Accept", "application/json"),
        ("User-Agent", "xai-grok-cli"),
    ])
}

fn grok_call(client: &Client, token: &str, query: &UsageAgentQuery) -> Call<Option<AgentUsage>> {
    let headers = grok_headers(token);
    match send_json(
        client,
        reqwest::Method::GET,
        GROK_CREDITS_URL,
        &headers,
        None,
    ) {
        Ok((200, value)) => {
            let mut windows = Vec::new();
            if let Some(window) = parse_grok_credits(&value) {
                windows.push(window);
            }
            if let Ok((200, monthly)) = send_json(
                client,
                reqwest::Method::GET,
                GROK_MONTHLY_URL,
                &headers,
                None,
            ) {
                if let Some(window) = parse_grok_monthly(&monthly) {
                    windows.push(window);
                }
            }
            let plan = value
                .pointer("/config/subscriptionTier")
                .and_then(Value::as_str)
                .map(str::to_string);
            // No billing windows is nothing to meter.
            Call::Done(ok(query, plan, windows))
        }
        // Grok's billing call answers 403 for an account without billing
        // access, and bot protection can too; neither is the token.
        Ok((status, _)) => denied(status),
        Err(_) => Call::Failed(UNREACHABLE.into()),
    }
}

fn fetch_grok(client: &Client, home: &Path, query: &UsageAgentQuery) -> Option<AgentUsage> {
    let creds = grok_creds(home)?;
    let cli = renew::Cli::Grok;
    let refresh = |token: &str| renew::request_refresh(cli, client, token);
    match with_sign_in(cli, home, &creds, query, &refresh, |token| {
        grok_call(client, token, query)
    }) {
        Ok(usage) => usage,
        Err(reason) => Some(failed(query, reason)),
    }
}

fn opencode_key(home: &Path) -> Option<String> {
    let mut candidates = vec![home.join("auth.json")];
    if let Some(root) = data_home() {
        candidates.push(root.join("opencode").join("auth.json"));
    }
    if let Some(user) = home_dir() {
        candidates.push(
            user.join(".local")
                .join("share")
                .join("opencode")
                .join("auth.json"),
        );
        candidates.push(user.join(".opencode").join("auth.json"));
    }
    for path in candidates {
        let Some(auth) = read_json(&path) else {
            continue;
        };
        for key in ["opencode-go", "opencode", "zen"] {
            if let Some(entry) = auth.get(key) {
                let token = entry
                    .get("key")
                    .or_else(|| entry.get("apiKey"))
                    .or_else(|| entry.get("api_key"))
                    .or_else(|| entry.get("token"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|token| !token.is_empty());
                if let Some(token) = token {
                    return Some(token.to_string());
                }
            }
        }
    }
    None
}

fn fetch_opencode(client: &Client, home: &Path, query: &UsageAgentQuery) -> Option<AgentUsage> {
    let key = opencode_key(home)?;
    let headers = header_map(&[
        ("Authorization", &format!("Bearer {key}")),
        ("Accept", "application/json"),
    ]);
    match send_json(
        client,
        reqwest::Method::GET,
        OPENCODE_GO_USAGE_URL,
        &headers,
        None,
    ) {
        // No windows, or no Go subscription, is nothing to meter.
        Ok((200, value)) => ok(query, Some("Go".into()), parse_opencode_go(&value)),
        Ok((403, _)) => None,
        Ok((status, _)) => Some(failed(query, http_message(status))),
        Err(_) => Some(failed(query, UNREACHABLE)),
    }
}

fn fetch_one(client: &Client, app: &AppHandle, query: &UsageAgentQuery) -> Option<AgentUsage> {
    let home = config_home(app, &query.id, query.account_id.as_deref());
    let home = home?;
    match query.id.as_str() {
        "claude" => fetch_claude(client, &home, query),
        "codex" => fetch_codex(client, &home, query),
        "gemini" => fetch_gemini(client, &home, query),
        "grok" => fetch_grok(client, &home, query),
        "opencode" => fetch_opencode(client, &home, query),
        _ => None,
    }
}

fn usage_fetch_blocking(app: AppHandle, mut agents: Vec<UsageAgentQuery>) -> UsageSnapshot {
    let fetched_at = now_ms();
    // A login running in this Keel — whoever is asking, the Telegram agent's
    // usage check included — or in another Keel using the same config folder
    // is waited for, never renewed.
    let config = app.path().app_config_dir().ok();
    let running = busy::running(config.as_deref(), fetched_at);
    for query in &mut agents {
        if running.contains(&busy::key(&query.id, query.account_id.as_deref())) {
            query.running = true;
        }
    }
    let proxy = app
        .try_state::<crate::vpn::VpnManager>()
        .and_then(|vpn| vpn.http_proxy_url());
    let Ok(client) = http_client(proxy.as_deref()) else {
        return UsageSnapshot {
            agents: Vec::new(),
            fetched_at,
        };
    };

    let mut snapshot = Vec::new();
    std::thread::scope(|scope| {
        let mut joins = Vec::new();
        for query in &agents {
            if !matches!(
                query.id.as_str(),
                "claude" | "codex" | "gemini" | "grok" | "opencode"
            ) {
                continue;
            }
            let app = app.clone();
            let client = client.clone();
            joins.push(scope.spawn(move || fetch_one(&client, &app, query)));
        }
        for join in joins {
            if let Ok(Some(usage)) = join.join() {
                snapshot.push(usage);
            }
        }
    });

    UsageSnapshot {
        agents: snapshot,
        fetched_at,
    }
}

#[tauri::command]
pub async fn usage_fetch(
    app: AppHandle,
    agents: Vec<UsageAgentQuery>,
) -> Result<UsageSnapshot, String> {
    let app = app.clone();
    crate::blocking::run(move || Ok(usage_fetch_blocking(app, agents))).await
}

/// The logins this Keel's panes and Telegram agent are running, as `usageKey`s:
/// sent by the main window whenever they change and every minute (see `busy`).
#[tauri::command]
pub async fn usage_busy(app: AppHandle, logins: Vec<String>) -> Result<(), String> {
    crate::blocking::run(move || {
        let config = app.path().app_config_dir().map_err(|err| err.to_string())?;
        busy::publish(&config, logins, now_ms())
    })
    .await
}

/// Remove this Keel's heartbeat, on exit.
pub(crate) fn forget_busy(app: &AppHandle) {
    if let Ok(config) = app.path().app_config_dir() {
        busy::forget(&config);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn claude_oauth_windows() {
        let data = json!({
            "five_hour": { "utilization": 6.0, "resets_at": "2025-11-04T04:59:59Z" },
            "seven_day": { "used_percentage": 35.0, "resets_at": 1762230000 },
            "seven_day_opus": { "utilization": 0.0, "resets_at": null }
        });
        let windows = parse_claude_usage(&data);
        assert_eq!(windows[0].used_percent, 6.0);
        assert_eq!(windows[0].label, "5h");
        assert_eq!(windows[1].used_percent, 35.0);
        assert_eq!(windows[1].label, "wk");
        assert_eq!(windows[2].label, "Opus");
    }

    #[test]
    fn claude_fable_from_limits_array() {
        let data = json!({
            "five_hour": { "utilization": 32.0 },
            "seven_day": { "utilization": 15.0 },
            "limits": [{
                "kind": "weekly_scoped",
                "percent": 3.0,
                "resets_at": "2026-09-16T00:00:00Z",
                "scope": { "model": { "display_name": "Fable" } }
            }]
        });
        let windows = parse_claude_usage(&data);
        assert!(windows
            .iter()
            .any(|window| window.label == "Fable" && window.used_percent == 3.0));
    }

    #[test]
    fn codex_classifies_by_duration_not_position() {
        let data = json!({
            "plan_type": "plus",
            "rate_limit": {
                "primary_window": {
                    "used_percent": 37.0,
                    "limit_window_seconds": 604800,
                    "reset_at": 1780840800
                },
                "secondary_window": null
            }
        });
        let (plan, windows) = parse_codex_usage(&data);
        assert_eq!(plan.as_deref(), Some("plus"));
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].label, "wk");
        assert_eq!(windows[0].used_percent, 37.0);
    }

    #[test]
    fn gemini_buckets_group_by_family() {
        let data = json!({
            "buckets": [
                { "modelId": "gemini-3-flash", "tokenType": "REQUESTS", "remainingFraction": 0.93, "resetTime": "2026-09-15T00:00:00Z" },
                { "modelId": "gemini-3-pro", "tokenType": "REQUESTS", "remainingFraction": 0.90, "resetTime": "2026-09-15T00:00:00Z" },
                { "modelId": "gemini-3-flash-lite", "tokenType": "REQUESTS", "remainingFraction": 0.50, "resetTime": "2026-09-15T00:00:00Z" }
            ]
        });
        let windows = parse_gemini_quota(&data);
        let flash = windows
            .iter()
            .find(|window| window.label == "Flash")
            .unwrap();
        assert!((flash.used_percent - 50.0).abs() < 0.01);
        let pro = windows.iter().find(|window| window.label == "Pro").unwrap();
        assert!((pro.used_percent - 10.0).abs() < 0.01);
    }

    #[test]
    fn grok_credits_and_monthly() {
        let weekly = json!({
            "config": {
                "currentPeriod": {
                    "start": "2026-07-09T09:46:16Z",
                    "end": "2026-07-16T09:46:16Z"
                },
                "creditUsagePercent": 42.5
            }
        });
        let monthly = json!({
            "config": {
                "monthlyLimit": { "val": 16500 },
                "used": { "val": 5092 },
                "billingPeriodStart": "2026-07-01T00:00:00Z",
                "billingPeriodEnd": "2026-08-01T00:00:00Z"
            }
        });
        let week = parse_grok_credits(&weekly).unwrap();
        assert!((week.used_percent - 42.5).abs() < 0.01);
        assert_eq!(week.label, "wk");
        let month = parse_grok_monthly(&monthly).unwrap();
        assert!((month.used_percent - (5092.0 / 16500.0 * 100.0)).abs() < 0.01);
        assert_eq!(month.label, "mo");
    }

    #[test]
    fn opencode_go_three_windows() {
        let data = json!({
            "usage": {
                "rolling": { "percent": 12.0, "resetsAt": "2026-09-14T18:00:00Z" },
                "weekly": { "percent": 40.0, "resetsAt": "2026-09-20T00:00:00Z" },
                "monthly": { "percent": 8.0, "resetsAt": "2026-10-01T00:00:00Z" }
            }
        });
        let windows = parse_opencode_go(&data);
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0].label, "5h");
        assert_eq!(windows[1].label, "wk");
        assert_eq!(windows[2].label, "mo");
    }

    #[test]
    fn iso_timestamp_parses() {
        let ms = parse_iso_ms("2026-07-16T09:46:16Z").unwrap();
        assert!(ms > 1_700_000_000_000);
        assert_eq!(ms % 1000, 0);
    }

    fn sample_query(id: &str) -> UsageAgentQuery {
        UsageAgentQuery {
            id: id.into(),
            short: id.chars().take(2).collect::<String>().to_uppercase(),
            name: id.into(),
            accent: String::new(),
            account_id: None,
            running: false,
        }
    }

    fn scratch_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "keel-usage-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_json(path: &Path, value: &Value) {
        fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
    }

    /// A file's bytes and modified time, to prove a fetch left it alone.
    fn fingerprint(path: &Path) -> (Vec<u8>, SystemTime) {
        (
            fs::read(path).unwrap(),
            fs::metadata(path).unwrap().modified().unwrap(),
        )
    }

    /// Every request goes through a local proxy that hangs up at once, so a
    /// test that reaches for the network fails fast instead of calling a vendor.
    pub(crate) fn offline_client() -> Client {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                drop(stream);
            }
        });
        http_client(Some(&format!("http://127.0.0.1:{port}"))).unwrap()
    }

    fn jwt(claims: &Value) -> String {
        let engine = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        format!(
            "{}.{}.sig",
            engine.encode(b"{\"alg\":\"none\"}"),
            engine.encode(claims.to_string())
        )
    }

    const LONG_AGO_MS: u64 = 1_700_000_000_000;

    #[test]
    fn expiry_is_read_from_each_cli_file() {
        let claude = scratch_dir("expiry-claude");
        write_json(
            &claude.join(".credentials.json"),
            &json!({ "claudeAiOauth": { "accessToken": "a", "expiresAt": LONG_AGO_MS } }),
        );
        assert_eq!(claude_creds(&claude).unwrap().expires_at, Some(LONG_AGO_MS));

        let grok = scratch_dir("expiry-grok");
        write_json(
            &grok.join("auth.json"),
            &json!({ "https://auth.x.ai::client": {
                "key": "k",
                "refresh_token": "r",
                "expires_at": "2026-10-24T04:03:54.521139500Z"
            } }),
        );
        assert_eq!(
            grok_creds(&grok).unwrap().expires_at,
            parse_iso_ms("2026-10-24T04:03:54.521Z")
        );

        let codex = scratch_dir("expiry-codex");
        let token = jwt(&json!({ "exp": 1_700_000_000u64 }));
        write_json(
            &codex.join("auth.json"),
            &json!({ "tokens": { "access_token": token, "account_id": "acct" } }),
        );
        assert_eq!(codex_creds(&codex).unwrap().expires_at, Some(LONG_AGO_MS));

        let gemini = scratch_dir("expiry-gemini");
        write_json(
            &gemini.join("oauth_creds.json"),
            &json!({ "access_token": "a", "expiry_date": LONG_AGO_MS }),
        );
        assert_eq!(gemini_creds(&gemini).unwrap().expires_at, Some(LONG_AGO_MS));

        for dir in [claude, grok, codex, gemini] {
            fs::remove_dir_all(&dir).ok();
        }
    }

    /// Expired sign-ins for Claude, Grok and Codex, with or without a refresh token.
    fn expired_logins(label: &str, with_refresh: bool) -> Vec<(PathBuf, PathBuf, &'static str)> {
        let refresh = |value: Value| {
            let mut value = value;
            if !with_refresh {
                strip_refresh(&mut value);
            }
            value
        };
        let claude = scratch_dir(&format!("{label}-claude"));
        let claude_file = claude.join(".credentials.json");
        write_json(
            &claude_file,
            &refresh(json!({ "claudeAiOauth": {
                "accessToken": "old",
                "refreshToken": "r",
                "expiresAt": LONG_AGO_MS,
                "scopes": ["user:inference"]
            } })),
        );
        let grok = scratch_dir(&format!("{label}-grok"));
        let grok_file = grok.join("auth.json");
        write_json(
            &grok_file,
            &refresh(
                json!({ "default": { "key": "k", "refresh_token": "r", "expires_at": "2023-01-01T00:00:00Z" } }),
            ),
        );
        let codex = scratch_dir(&format!("{label}-codex"));
        let codex_file = codex.join("auth.json");
        write_json(
            &codex_file,
            &refresh(json!({ "tokens": {
                "access_token": jwt(&json!({ "exp": 1_700_000_000u64 })),
                "refresh_token": "r"
            } })),
        );
        vec![
            (claude, claude_file, "Claude"),
            (grok, grok_file, "Grok"),
            (codex, codex_file, "Codex"),
        ]
    }

    fn strip_refresh(value: &mut Value) {
        if let Some(map) = value.as_object_mut() {
            map.remove("refreshToken");
            map.remove("refresh_token");
            for child in map.values_mut() {
                strip_refresh(child);
            }
        }
    }

    fn fetch_named(client: &Client, home: &Path, name: &str, running: bool) -> AgentUsage {
        let mut query = sample_query(name);
        query.running = running;
        match name {
            "Claude" => fetch_claude(client, home, &query),
            "Grok" => fetch_grok(client, home, &query),
            _ => fetch_codex(client, home, &query),
        }
        .expect("a failing login is reported")
    }

    #[test]
    fn an_expired_sign_in_waits_for_its_running_cli_and_is_left_alone() {
        let client = offline_client();
        for (dir, file, name) in expired_logins("waiting", true) {
            let before = fingerprint(&file);
            let usage = fetch_named(&client, &dir, name, true);
            assert_eq!(usage.status, "error");
            assert_eq!(
                usage.error.as_deref(),
                Some(format!("Waiting for {name} to renew its sign-in.").as_str())
            );
            assert_eq!(fingerprint(&file), before, "{name}");
            fs::remove_dir_all(&dir).ok();
        }
    }

    #[test]
    fn an_expired_sign_in_with_nothing_to_renew_it_is_expired() {
        let client = offline_client();
        for (dir, file, name) in expired_logins("no-refresh", false) {
            let before = fingerprint(&file);
            let usage = fetch_named(&client, &dir, name, false);
            assert_eq!(
                usage.error.as_deref(),
                Some(format!("Sign-in expired. Run {name} to renew it.").as_str())
            );
            assert_eq!(fingerprint(&file), before, "{name}");
            fs::remove_dir_all(&dir).ok();
        }
    }

    #[test]
    fn an_idle_expired_sign_in_is_renewed_and_a_failed_renewal_writes_nothing() {
        // The renewal is attempted; the offline client turns the token request
        // away, so no vendor is reached and nothing may change on disk.
        let client = offline_client();
        for (dir, file, name) in expired_logins("idle", true) {
            let before = fingerprint(&file);
            let usage = fetch_named(&client, &dir, name, false);
            assert_eq!(usage.error.as_deref(), Some(UNREACHABLE), "{name}");
            assert_eq!(fingerprint(&file), before, "{name}");
            fs::remove_dir_all(&dir).ok();
        }
    }

    /// A stand-in for a vendor's token endpoint that counts what it is asked.
    struct Vendor {
        asked: std::cell::Cell<u32>,
        answer: Box<dyn Fn(u32) -> Result<Value, renew::Refusal>>,
    }

    impl Vendor {
        fn new(answer: impl Fn(u32) -> Result<Value, renew::Refusal> + 'static) -> Self {
            Self {
                asked: std::cell::Cell::new(0),
                answer: Box::new(answer),
            }
        }

        fn refresh(&self, _token: &str) -> Result<Value, renew::Refusal> {
            let n = self.asked.get() + 1;
            self.asked.set(n);
            (self.answer)(n)
        }
    }

    fn poll<T>(
        cli: renew::Cli,
        home: &Path,
        vendor: &Vendor,
        call: impl FnMut(&str) -> Call<T>,
    ) -> Result<T, String> {
        let creds = Creds::from_file(cli, home).expect("creds");
        let query = sample_query(match cli {
            renew::Cli::Claude => "Claude",
            renew::Cli::Codex => "Codex",
            renew::Cli::Grok => "Grok",
        });
        with_sign_in(
            cli,
            home,
            &creds,
            &query,
            &|token| vendor.refresh(token),
            call,
        )
    }

    const LATER_MS: u64 = 4_000_000_000_000;

    #[test]
    fn a_refusal_that_is_not_about_the_token_never_spends_it() {
        // Grok's billing call refused the account (or bot protection did):
        // not a reason to renew, and not an expired sign-in either.
        let dir = scratch_dir("forbidden");
        let file = dir.join("auth.json");
        write_json(
            &file,
            &json!({ "default": { "key": "good", "refresh_token": "r", "expires_at": rfc3339_ms(LATER_MS) } }),
        );
        let before = fingerprint(&file);
        let vendor = Vendor::new(|_| panic!("the refresh token was spent"));
        for _ in 0..3 {
            let result = poll(renew::Cli::Grok, &dir, &vendor, |_| denied::<()>(403));
            assert_eq!(
                result.unwrap_err(),
                "Couldn't read usage for this login (HTTP 403)."
            );
        }
        assert_eq!(vendor.asked.get(), 0);
        assert_eq!(fingerprint(&file), before);
        assert!(matches!(denied::<()>(401), Call::Unauthorized));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_token_turned_down_after_renewing_is_renewed_once_until_the_file_changes() {
        let dir = scratch_dir("turned-down");
        let file = dir.join(".credentials.json");
        // Good for another half hour by its own record.
        let signed_in = |access: &str, refresh: &str| json!({ "claudeAiOauth": { "accessToken": access, "refreshToken": refresh, "expiresAt": now_ms() + 1_800_000 } });
        write_json(&file, &signed_in("a1", "r1"));
        let vendor = Vendor::new(|n| {
            Ok(
                json!({ "access_token": format!("fresh-{n}"), "refresh_token": format!("rot-{n}"), "expires_in": 3600 }),
            )
        });
        // The service turns every token down.
        let refused = |_: &str| Call::<()>::Unauthorized;
        let expired = "Sign-in expired. Run Claude to renew it.";
        assert_eq!(
            poll(renew::Cli::Claude, &dir, &vendor, refused).unwrap_err(),
            expired
        );
        assert_eq!(vendor.asked.get(), 1);
        let after_first = fingerprint(&file);
        for _ in 0..3 {
            assert_eq!(
                poll(renew::Cli::Claude, &dir, &vendor, refused).unwrap_err(),
                expired
            );
        }
        assert_eq!(vendor.asked.get(), 1, "renewed again with nothing changed");
        assert_eq!(fingerprint(&file), after_first);
        // The CLI signs in again: that new state gets its one try.
        write_json(&file, &signed_in("a2", "r2"));
        assert_eq!(
            poll(renew::Cli::Claude, &dir, &vendor, refused).unwrap_err(),
            expired
        );
        assert_eq!(vendor.asked.get(), 2);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_refresh_the_vendor_refused_is_not_tried_again_with_the_same_token() {
        for (dir, file, name) in expired_logins("refused", true) {
            let cli = match name {
                "Claude" => renew::Cli::Claude,
                "Grok" => renew::Cli::Grok,
                _ => renew::Cli::Codex,
            };
            let vendor = Vendor::new(|_| Err(renew::Refusal::Refused));
            let before = fingerprint(&file);
            for _ in 0..3 {
                let result = poll(cli, &dir, &vendor, |_| -> Call<()> {
                    panic!("an expired token was used")
                });
                assert_eq!(
                    result.unwrap_err(),
                    format!("Sign-in expired. Run {name} to renew it.")
                );
            }
            assert_eq!(vendor.asked.get(), 1, "{name}");
            assert_eq!(fingerprint(&file), before, "{name}");
            fs::remove_dir_all(&dir).ok();
        }
    }

    fn rfc3339_ms(ms: u64) -> String {
        renew::rfc3339(ms)
    }

    #[test]
    fn gemini_never_touches_its_file() {
        let client = offline_client();
        let dir = scratch_dir("expired-gemini");
        let file = dir.join("oauth_creds.json");
        write_json(
            &file,
            &json!({ "access_token": "a", "expiry_date": LONG_AGO_MS }),
        );
        let before = fingerprint(&file);
        let usage = fetch_gemini(&client, &dir, &sample_query("Gemini")).unwrap();
        assert_eq!(
            usage.error.as_deref(),
            Some("Sign-in expired. Run Gemini to renew it.")
        );
        assert_eq!(fingerprint(&file), before);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn claude_saved_numbers_carry_their_own_time() {
        let client = offline_client();
        let dir = scratch_dir("claude-saved");
        write_json(
            &dir.join(".credentials.json"),
            &json!({ "claudeAiOauth": { "accessToken": "old", "expiresAt": LONG_AGO_MS } }),
        );
        let saved = dir.join("last_rate_limits.json");
        write_json(
            &saved,
            &json!({ "five_hour": { "utilization": 64.0, "resets_at": "2023-11-14T22:13:20Z" } }),
        );
        let written = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        fs::File::options()
            .write(true)
            .open(&saved)
            .unwrap()
            .set_modified(written)
            .unwrap();
        let usage = fetch_claude(&client, &dir, &sample_query("Claude")).unwrap();
        assert_eq!(usage.status, "ok");
        assert!(usage.saved);
        assert_eq!(usage.updated_at, LONG_AGO_MS);
        assert_eq!(usage.windows[0].used_percent, 64.0);
        assert!(usage.error.unwrap().starts_with("Sign-in expired"));

        fs::remove_file(dir.join(".credentials.json")).unwrap();
        let usage = fetch_claude(&client, &dir, &sample_query("Claude")).unwrap();
        assert_eq!(usage.updated_at, LONG_AGO_MS);
        assert_eq!(usage.error.as_deref(), Some("Not signed in."));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_unreachable_service_is_a_short_reason_and_writes_nothing() {
        let client = offline_client();
        let dir = scratch_dir("codex-offline");
        let file = dir.join("auth.json");
        write_json(
            &file,
            &json!({ "tokens": {
                "access_token": jwt(&json!({ "exp": 4_000_000_000u64 })),
                "refresh_token": "r"
            } }),
        );
        let before = fingerprint(&file);
        let usage = fetch_codex(&client, &dir, &sample_query("Codex")).unwrap();
        assert_eq!(usage.error.as_deref(), Some(UNREACHABLE));
        assert_eq!(fingerprint(&file), before);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn http_failures_read_plainly() {
        assert_eq!(
            http_message(429),
            "Too many usage checks. Trying again shortly."
        );
        assert_eq!(
            http_message(503),
            "The usage service is having trouble (HTTP 503)."
        );
        assert_eq!(http_message(404), "Usage check failed (HTTP 404).");
    }

    #[test]
    #[ignore]
    fn live_provider_smoke() {
        let proxy = std::env::var("KEEL_USAGE_SMOKE_PROXY").ok();
        live_usage_through_proxy(proxy.as_deref());
    }

    pub(crate) fn live_usage_through_proxy(proxy: Option<&str>) {
        let client = http_client(proxy).expect("http client");
        let home = home_dir().expect("home");
        let providers = [
            (
                "claude",
                fetch_claude(&client, &home.join(".claude"), &sample_query("claude")),
            ),
            (
                "codex",
                fetch_codex(&client, &home.join(".codex"), &sample_query("codex")),
            ),
            (
                "gemini",
                fetch_gemini(&client, &home.join(".gemini"), &sample_query("gemini")),
            ),
            (
                "grok",
                fetch_grok(&client, &home.join(".grok"), &sample_query("grok")),
            ),
        ];
        for (id, result) in providers {
            match result {
                Some(usage) => {
                    eprintln!(
                        "{id}: status={} windows={} plan={:?} error={:?}",
                        usage.status,
                        usage.windows.len(),
                        usage.plan,
                        usage.error
                    );
                    for window in &usage.windows {
                        eprintln!("  {} {}%", window.label, window.used_percent as i32);
                    }
                }
                None => eprintln!("{id}: skipped (no credentials)"),
            }
        }
    }
}
