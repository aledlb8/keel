//! Renewing an idle login's sign-in without ever logging its CLI out.
//!
//! Claude, Codex and Grok hand out a new refresh token with every refresh, and
//! the old one may stop working the moment it is spent. A CLI keeps its pair in
//! memory while it runs and renews it on its own next request, so the rules are:
//!
//! - **The CLI is running in Keel:** never refresh. Its sign-in is waiting on
//!   that CLI, which will renew it; spending the same refresh token first would
//!   leave the running CLI holding a dead one.
//! - **Nobody is running it:** renew it, carefully. Read the file again right
//!   before spending the refresh token (a CLI may have just renewed it), and
//!   again right before writing. If the refresh token on disk is no longer the
//!   one spent, a CLI got there first: what it wrote wins and ours is dropped.
//!   Write back everything the CLI itself records — tokens and expiry — keep
//!   every other field, never put back a token older than the one there, and
//!   write a temporary file beside it and rename it into place.
//! - **The vendor refuses the refresh:** the sign-in really has expired.
//!
//! Each credential state gets one try. Keel remembers, per file and in memory
//! only, an access token the vendor turned down after a renewal was tried for
//! it — the refresh was refused, or the fresh token was turned down too — and
//! does not spend a refresh token for that file again until the token on disk
//! changes (the CLI signed in again, or renewed it). Without that, a login the
//! vendor keeps refusing would rotate its pair on every poll.
//!
//! One Keel at a time renews a given file (a dev build often runs beside the
//! installed one), through a lock file in the temp folder.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use reqwest::blocking::Client;
use serde_json::{json, Value};
use time::OffsetDateTime;

use super::{
    expired_message, form_body, http_message, json_access_token, json_f64, json_time_ms,
    jwt_expiry, now_ms, read_json, EXPIRY_GRACE_MS, UNREACHABLE,
};

const CLAUDE_REFRESH_URL: &str = "https://console.anthropic.com/v1/oauth/token";
const CLAUDE_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CODEX_REFRESH_URL: &str = "https://auth.openai.com/oauth/token";
const CODEX_CLIENT_ID: &str = "app_EMoamEEZ73f0CfXlEnXFCNko";
const GROK_REFRESH_URL: &str = "https://auth.x.ai/oauth2/token";
const GROK_CLIENT_ID: &str = "b1a00492-073a-47ea-816f-4c329264a828";

/// A renewal lock left behind by a crash stops counting after this long.
const LOCK_STALE: Duration = Duration::from_secs(60);
/// A temporary file of Keel's this old in a CLI's folder is a crash's
/// leftover, never a write in progress.
const TEMP_STALE: Duration = Duration::from_secs(60);

/// The CLIs whose rotating sign-ins Keel may renew for an idle login.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Cli {
    Claude,
    Codex,
    Grok,
}

impl Cli {
    pub(super) fn file(self, home: &Path) -> PathBuf {
        match self {
            Cli::Claude => home.join(".credentials.json"),
            Cli::Codex | Cli::Grok => home.join("auth.json"),
        }
    }
}

/// The tokens a CLI keeps in its file.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Stored {
    pub access: String,
    pub refresh: Option<String>,
    /// When the access token stops working, in ms.
    pub expires_at: Option<u64>,
}

impl Stored {
    pub(super) fn expired(&self, now: u64) -> bool {
        expired_at(self.expires_at, now)
    }
}

/// Past its recorded expiry, with a minute's grace for clocks that disagree.
pub(super) fn expired_at(expires_at: Option<u64>, now: u64) -> bool {
    expires_at.is_some_and(|at| at.saturating_add(EXPIRY_GRACE_MS) <= now)
}

fn text(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        value
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(str::to_string)
    })
}

fn first_present<'a>(object: &Value, keys: &[&'a str]) -> Option<&'a str> {
    keys.iter().copied().find(|key| object.get(*key).is_some())
}

const CLAUDE_ROOTS: &[&str] = &["claudeAiOauth", "claude_ai_oauth"];

/// The entry of Grok's file that holds the token: the file itself when it has
/// a top-level `access_token`, else the first entry with a `key`.
fn grok_entry(root: &Value) -> Option<Option<&str>> {
    if text(root, &["access_token"]).is_some() {
        return Some(None);
    }
    root.as_object()?
        .iter()
        .find(|(_, entry)| text(entry, &["key"]).is_some())
        .map(|(name, _)| Some(name.as_str()))
}

pub(super) fn stored(cli: Cli, root: &Value) -> Option<Stored> {
    match cli {
        Cli::Claude => {
            let oauth = CLAUDE_ROOTS.iter().find_map(|key| root.get(*key))?;
            Some(Stored {
                access: text(oauth, &["accessToken", "access_token"])?,
                refresh: text(oauth, &["refreshToken", "refresh_token"]),
                expires_at: json_time_ms(
                    oauth.get("expiresAt").or_else(|| oauth.get("expires_at")),
                ),
            })
        }
        Cli::Codex => {
            let tokens = root.get("tokens").unwrap_or(root);
            let access = text(tokens, &["access_token"])?;
            Some(Stored {
                expires_at: jwt_expiry(&access),
                refresh: text(tokens, &["refresh_token"]),
                access,
            })
        }
        Cli::Grok => {
            let entry = match grok_entry(root)? {
                None => root,
                Some(name) => root.get(name)?,
            };
            let access = text(entry, &["access_token", "key"])?;
            Some(Stored {
                expires_at: json_time_ms(entry.get("expires_at")).or_else(|| jwt_expiry(&access)),
                refresh: text(entry, &["refresh_token"]),
                access,
            })
        }
    }
}

/// What to do about a login's sign-in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SignIn {
    /// The token is good.
    Use,
    /// Expired, and its CLI is running in Keel: that CLI renews it itself.
    Wait,
    /// Expired, and nothing is running it: Keel renews it.
    Renew,
    /// Expired, with nothing to renew it with.
    Expired,
}

pub(super) fn sign_in(expired: bool, running: bool, can_renew: bool) -> SignIn {
    match (expired, running, can_renew) {
        (false, _, _) => SignIn::Use,
        (true, true, _) => SignIn::Wait,
        (true, false, true) => SignIn::Renew,
        (true, false, false) => SignIn::Expired,
    }
}

pub(super) fn waiting_message(name: &str) -> String {
    format!("Waiting for {name} to renew its sign-in.")
}

/// What a token endpoint gave back, with times made absolute.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Fresh {
    pub access: String,
    pub refresh: Option<String>,
    pub id_token: Option<String>,
    pub expires_at: Option<u64>,
    pub refresh_expires_at: Option<u64>,
    pub scope: Option<String>,
}

pub(super) fn fresh_from(value: &Value, now: u64) -> Option<Fresh> {
    let access = json_access_token(value)?;
    let after = |key: &str| {
        json_f64(value.get(key))
            .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
            .map(|seconds| now + (seconds * 1000.0) as u64)
    };
    Some(Fresh {
        expires_at: after("expires_in").or_else(|| jwt_expiry(&access)),
        refresh_expires_at: after("refresh_token_expires_in"),
        refresh: text(value, &["refresh_token"]),
        id_token: text(value, &["id_token"]),
        scope: text(value, &["scope"]),
        access,
    })
}

/// RFC 3339 in UTC with nanoseconds, the way Codex and Grok write their times.
pub(super) fn rfc3339(ms: u64) -> String {
    let Ok(stamp) = OffsetDateTime::from_unix_timestamp((ms / 1000) as i64) else {
        return String::new();
    };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:09}Z",
        stamp.year(),
        u8::from(stamp.month()),
        stamp.day(),
        stamp.hour(),
        stamp.minute(),
        stamp.second(),
        (ms % 1000) * 1_000_000
    )
}

/// An expiry written the way the field already holds it: a string, or a
/// number in seconds or milliseconds.
fn expiry_like(existing: Option<&Value>, ms: u64) -> Value {
    match existing {
        Some(Value::Number(n)) if n.as_f64().is_some_and(|v| v < 10_000_000_000.0) => {
            json!(ms / 1000)
        }
        Some(Value::Number(_)) => json!(ms),
        _ => Value::String(rfc3339(ms)),
    }
}

/// Put renewed tokens where the CLI keeps them, as it would write them itself.
/// Every field not named here is left as it was.
fn write_fresh(cli: Cli, root: &mut Value, fresh: &Fresh, now: u64) -> Option<()> {
    match cli {
        Cli::Claude => {
            let root_key = first_present(root, CLAUDE_ROOTS)?;
            let oauth = root.get_mut(root_key)?.as_object_mut()?;
            let snake = oauth.contains_key("access_token") && !oauth.contains_key("accessToken");
            let key =
                |camel: &str, snake_case: &str| if snake { snake_case } else { camel }.to_string();
            oauth.insert(key("accessToken", "access_token"), json!(fresh.access));
            if let Some(refresh) = &fresh.refresh {
                oauth.insert(key("refreshToken", "refresh_token"), json!(refresh));
            }
            if let Some(at) = fresh.expires_at {
                oauth.insert(key("expiresAt", "expires_at"), json!(at));
            }
            if let Some(at) = fresh.refresh_expires_at {
                oauth.insert(
                    key("refreshTokenExpiresAt", "refresh_token_expires_at"),
                    json!(at),
                );
            }
            if let Some(scope) = &fresh.scope {
                if oauth.get("scopes").is_some_and(Value::is_array) {
                    oauth.insert(
                        "scopes".into(),
                        json!(scope.split_whitespace().collect::<Vec<_>>()),
                    );
                }
            }
        }
        Cli::Codex => {
            let nested = root.get("tokens").is_some_and(Value::is_object);
            let tokens = if nested {
                root.get_mut("tokens")?
            } else {
                &mut *root
            }
            .as_object_mut()?;
            tokens.insert("access_token".into(), json!(fresh.access));
            if let Some(refresh) = &fresh.refresh {
                tokens.insert("refresh_token".into(), json!(refresh));
            }
            if let Some(id_token) = &fresh.id_token {
                tokens.insert("id_token".into(), json!(id_token));
            }
            // Codex dates each refresh it makes here.
            root.as_object_mut()?
                .insert("last_refresh".into(), json!(rfc3339(now)));
        }
        Cli::Grok => {
            let entry_name = grok_entry(root)?.map(str::to_string);
            let entry = match &entry_name {
                None => root.as_object_mut()?,
                Some(name) => root.get_mut(name)?.as_object_mut()?,
            };
            let token_key = if entry_name.is_some() {
                "key"
            } else {
                "access_token"
            };
            entry.insert(token_key.into(), json!(fresh.access));
            if let Some(refresh) = &fresh.refresh {
                entry.insert("refresh_token".into(), json!(refresh));
            }
            if let Some(at) = fresh.expires_at {
                let value = expiry_like(entry.get("expires_at"), at);
                entry.insert("expires_at".into(), value);
            }
            if entry.contains_key("create_time") {
                entry.insert("create_time".into(), json!(rfc3339(now)));
            }
        }
    }
    Some(())
}

/// What became of a renewal when it was time to write it.
#[derive(Debug, PartialEq)]
pub(super) enum Committed {
    /// Our tokens are in the file now.
    Wrote,
    /// The file changed under us — a CLI renewed it first — so ours were
    /// dropped. This is what it holds.
    Disk(Stored),
}

/// Write a renewal back into the CLI's file, unless the CLI got there first.
pub(super) fn commit_refresh(
    cli: Cli,
    path: &Path,
    spent: &str,
    fresh: &Fresh,
    now: u64,
) -> Result<Committed, String> {
    let original = fs::read_to_string(path).map_err(|err| err.to_string())?;
    let mut root: Value = serde_json::from_str(&original).map_err(|err| err.to_string())?;
    let on_disk = stored(cli, &root).ok_or("the sign-in file has no token")?;
    if on_disk.refresh.as_deref() != Some(spent) {
        return Ok(Committed::Disk(on_disk));
    }
    // The disk still holds the refresh token Keel just spent. If the vendor
    // rotated it, that pair is dead whatever expiry it records — and the two
    // expiries are not comparable anyway (Codex's is the JWT's, on the
    // server's clock; ours is this clock plus `expires_in`) — so ours goes in.
    // Only a vendor that kept the refresh token leaves the disk pair working,
    // and then a later recorded expiry means someone wrote a newer one.
    let rotated = fresh.refresh.as_deref().is_some_and(|next| next != spent);
    if !rotated {
        if let (Some(disk), Some(ours)) = (on_disk.expires_at, fresh.expires_at) {
            if disk >= ours {
                return Ok(Committed::Disk(on_disk));
            }
        }
    }
    write_fresh(cli, &mut root, fresh, now).ok_or("the sign-in file has an unexpected shape")?;
    if let Some(dir) = path.parent() {
        sweep_temps(dir);
    }
    // Keep the file's own style: indented stays indented, one line stays one line.
    let text = if original.contains('\n') {
        serde_json::to_string_pretty(&root)
    } else {
        serde_json::to_string(&root)
    }
    .map_err(|err| err.to_string())?;
    let mut last = Ok(());
    // A CLI reading the file at that instant can make one rename fail on Windows.
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(50));
        }
        last = crate::store::write_atomic(path, &text);
        if last.is_ok() {
            break;
        }
    }
    last.map(|()| Committed::Wrote)
}

/// Remove Keel's own temporary files (`store::write_atomic`) that a crash
/// between writing and renaming left in a CLI's folder: they hold tokens.
/// Only ones old enough that no write can still be using them; nothing of the
/// CLI's own is touched.
fn sweep_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        if !crate::store::is_temp_name(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|at| at.elapsed().ok())
            .is_some_and(|age| age > TEMP_STALE);
        if stale {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// One Keel at a time renews a given sign-in file. Released when dropped.
pub(super) struct RenewLock(PathBuf);

impl RenewLock {
    pub(super) fn take(credentials: &Path) -> Option<Self> {
        let mut hasher = DefaultHasher::new();
        credentials
            .to_string_lossy()
            .to_lowercase()
            .hash(&mut hasher);
        let lock = std::env::temp_dir().join(format!("keel-renew-{:016x}.lock", hasher.finish()));
        let open = || OpenOptions::new().write(true).create_new(true).open(&lock);
        if open().is_ok() {
            return Some(Self(lock));
        }
        let stale = fs::metadata(&lock)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|at| at.elapsed().ok())
            .is_some_and(|age| age > LOCK_STALE);
        if stale {
            let _ = fs::remove_file(&lock);
            if open().is_ok() {
                return Some(Self(lock));
            }
        }
        None
    }
}

impl Drop for RenewLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Access tokens a renewal could not get past, by sign-in file, as hashes.
static REFUSED: LazyLock<Mutex<HashMap<PathBuf, u64>>> = LazyLock::new(Default::default);

fn refused_map() -> std::sync::MutexGuard<'static, HashMap<PathBuf, u64>> {
    REFUSED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn token_hash(token: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    token.hash(&mut hasher);
    hasher.finish()
}

/// Renewing did not get `access` (the token in `path`) accepted: the refresh
/// was refused, or its fresh replacement was turned down as well. Keel will
/// not try again for this file until its token changes.
pub(super) fn remember_refused(path: &Path, access: &str) {
    refused_map().insert(path.to_path_buf(), token_hash(access));
}

/// Whether `access`, the token in `path` now, already had its one try. A
/// different token there means the file changed, and the memory is dropped.
pub(super) fn already_refused(path: &Path, access: &str) -> bool {
    let mut map = refused_map();
    match map.get(path) {
        Some(hash) if *hash == token_hash(access) => true,
        Some(_) => {
            map.remove(path);
            false
        }
        None => false,
    }
}

pub(super) enum Refusal {
    /// The vendor turned the refresh token down: the sign-in has expired.
    Refused,
    Failed(String),
}

/// Ask the vendor for a fresh pair. `renew` takes this as a parameter so the
/// rules around it can be tested without reaching any vendor.
pub(super) fn request_refresh(cli: Cli, client: &Client, refresh: &str) -> Result<Value, Refusal> {
    let request = match cli {
        Cli::Claude => client.post(CLAUDE_REFRESH_URL).json(&json!({
            "grant_type": "refresh_token",
            "refresh_token": refresh,
            "client_id": CLAUDE_CLIENT_ID,
        })),
        Cli::Codex | Cli::Grok => {
            let (url, client_id) = if cli == Cli::Codex {
                (CODEX_REFRESH_URL, CODEX_CLIENT_ID)
            } else {
                (GROK_REFRESH_URL, GROK_CLIENT_ID)
            };
            client
                .post(url)
                .header("Content-Type", "application/x-www-form-urlencoded")
                .body(form_body(&[
                    ("grant_type", "refresh_token"),
                    ("client_id", client_id),
                    ("refresh_token", refresh),
                ]))
        }
    };
    let response = request
        .header("Accept", "application/json")
        .send()
        .map_err(|_| Refusal::Failed(UNREACHABLE.into()))?;
    let status = response.status().as_u16();
    refresh_answer(status, response.json::<Value>().unwrap_or(Value::Null))
}

fn refresh_answer(status: u16, value: Value) -> Result<Value, Refusal> {
    match status {
        200..=299 => Ok(value),
        // How token endpoints say the refresh token is dead (invalid_grant)
        // or not theirs. A 403 is more often bot protection in front of
        // them — usage requests go through Keel's tunnel — and says nothing
        // about the sign-in.
        400 | 401 => Err(Refusal::Refused),
        _ => Err(Refusal::Failed(http_message(status))),
    }
}

/// Renew an idle login's sign-in and return a working access token.
///
/// `rejected` is a token the vendor just turned down although its recorded
/// expiry had not passed; without one, a token on disk that has not expired is
/// taken as good. `request` asks the vendor (`request_refresh`).
pub(super) fn renew(
    cli: Cli,
    path: &Path,
    name: &str,
    rejected: Option<&str>,
    request: &dyn Fn(&str) -> Result<Value, Refusal>,
) -> Result<String, String> {
    let Some(_lock) = RenewLock::take(path) else {
        return Err(format!(
            "Renewing the {name} sign-in. Trying again shortly."
        ));
    };
    // Right before spending the refresh token: a CLI may have just renewed it.
    let current = read_json(path)
        .and_then(|root| stored(cli, &root))
        .ok_or_else(|| expired_message(name))?;
    let now = now_ms();
    if !current.expired(now) && Some(current.access.as_str()) != rejected {
        return Ok(current.access);
    }
    // This very token already had its one try: wait for the file to change.
    if already_refused(path, &current.access) {
        return Err(expired_message(name));
    }
    let spent = current.refresh.ok_or_else(|| expired_message(name))?;
    let value = match request(&spent) {
        Ok(value) => value,
        Err(Refusal::Refused) => {
            remember_refused(path, &current.access);
            return Err(expired_message(name));
        }
        Err(Refusal::Failed(reason)) => return Err(reason),
    };
    let now = now_ms();
    let fresh = fresh_from(&value, now).ok_or_else(|| expired_message(name))?;
    match commit_refresh(cli, path, &spent, &fresh, now) {
        Ok(Committed::Wrote) => Ok(fresh.access),
        Ok(Committed::Disk(disk)) if !disk.expired(now) => Ok(disk.access),
        Ok(Committed::Disk(_)) => Err(expired_message(name)),
        Err(_) => Err(format!(
            "Couldn't save the renewed sign-in. Run {name} to sign in again."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    const HOUR: u64 = 3_600_000;
    const NOW: u64 = 1_794_700_800_000; // 2026-11-15T00:00:00Z

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "keel-renew-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(path: &Path, value: &Value) {
        fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
    }

    fn read(path: &Path) -> Value {
        serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
    }

    fn fingerprint(path: &Path) -> (Vec<u8>, SystemTime) {
        (
            fs::read(path).unwrap(),
            fs::metadata(path).unwrap().modified().unwrap(),
        )
    }

    fn fresh(refresh: Option<&str>) -> Fresh {
        Fresh {
            access: "new-access".into(),
            refresh: refresh.map(str::to_string),
            id_token: Some("new-id".into()),
            expires_at: Some(NOW + 8 * HOUR),
            refresh_expires_at: None,
            scope: None,
        }
    }

    fn no_tmp(dir: &Path) {
        let leftovers: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    #[test]
    fn decides_between_using_waiting_and_renewing() {
        assert_eq!(sign_in(false, true, true), SignIn::Use);
        assert_eq!(sign_in(false, false, false), SignIn::Use);
        // A running CLI renews its own sign-in; Keel must not race it.
        assert_eq!(sign_in(true, true, true), SignIn::Wait);
        assert_eq!(sign_in(true, true, false), SignIn::Wait);
        assert_eq!(sign_in(true, false, true), SignIn::Renew);
        assert_eq!(sign_in(true, false, false), SignIn::Expired);
    }

    #[test]
    fn reads_what_each_cli_keeps() {
        let claude = json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": NOW } });
        assert_eq!(
            stored(Cli::Claude, &claude),
            Some(Stored {
                access: "a".into(),
                refresh: Some("r".into()),
                expires_at: Some(NOW)
            })
        );
        let grok = json!({ "https://auth.x.ai::client": {
            "key": "k", "refresh_token": "r", "expires_at": "2026-11-15T00:00:00.000000000Z"
        } });
        assert_eq!(stored(Cli::Grok, &grok).unwrap().expires_at, Some(NOW));
        let codex = json!({ "tokens": { "access_token": "not-a-jwt", "refresh_token": "r" } });
        assert_eq!(
            stored(Cli::Codex, &codex).unwrap().refresh.as_deref(),
            Some("r")
        );
    }

    #[test]
    fn times_round_trip_through_rfc3339() {
        assert_eq!(rfc3339(NOW + 1_234), "2026-11-15T00:00:01.234000000Z");
        assert_eq!(
            super::super::parse_iso_ms(&rfc3339(NOW + 1_234)),
            Some(NOW + 1_234)
        );
    }

    #[test]
    fn a_renewed_claude_sign_in_keeps_every_other_field_and_updates_the_expiry() {
        let dir = scratch("claude");
        let path = dir.join(".credentials.json");
        write(
            &path,
            &json!({
                "claudeAiOauth": {
                    "accessToken": "old-access",
                    "refreshToken": "old-refresh",
                    "expiresAt": NOW - HOUR,
                    "refreshTokenExpiresAt": NOW + 30 * 24 * HOUR,
                    "scopes": ["user:inference", "user:profile"],
                    "subscriptionType": "max",
                    "rateLimitTier": "default_claude_max_20x"
                },
                "mcpOAuth": { "server|1": { "accessToken": "mcp" } }
            }),
        );
        let mut renewed = fresh(Some("new-refresh"));
        renewed.refresh_expires_at = Some(NOW + 60 * 24 * HOUR);
        renewed.scope = Some("user:inference user:profile user:sessions".into());
        assert_eq!(
            commit_refresh(Cli::Claude, &path, "old-refresh", &renewed, NOW).unwrap(),
            Committed::Wrote
        );
        let saved = read(&path);
        let oauth = &saved["claudeAiOauth"];
        assert_eq!(oauth["accessToken"], "new-access");
        assert_eq!(oauth["refreshToken"], "new-refresh");
        assert_eq!(oauth["expiresAt"], NOW + 8 * HOUR);
        assert_eq!(oauth["refreshTokenExpiresAt"], NOW + 60 * 24 * HOUR);
        assert_eq!(oauth["scopes"][2], "user:sessions");
        assert_eq!(oauth["subscriptionType"], "max");
        assert_eq!(oauth["rateLimitTier"], "default_claude_max_20x");
        assert_eq!(saved["mcpOAuth"]["server|1"]["accessToken"], "mcp");
        assert!(fs::read_to_string(&path).unwrap().contains('\n'));
        no_tmp(&dir);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_renewed_codex_sign_in_dates_itself_and_keeps_its_account() {
        let dir = scratch("codex");
        let path = dir.join("auth.json");
        write(
            &path,
            &json!({
                "auth_mode": "chatgpt",
                "OPENAI_API_KEY": null,
                "tokens": {
                    "id_token": "old-id",
                    "access_token": "old-access",
                    "refresh_token": "old-refresh",
                    "account_id": "acct_1"
                },
                "last_refresh": "2026-11-01T00:00:00.000000000Z"
            }),
        );
        let result = commit_refresh(
            Cli::Codex,
            &path,
            "old-refresh",
            &fresh(Some("new-refresh")),
            NOW,
        );
        assert_eq!(result.unwrap(), Committed::Wrote);
        let saved = read(&path);
        assert_eq!(saved["tokens"]["access_token"], "new-access");
        assert_eq!(saved["tokens"]["refresh_token"], "new-refresh");
        assert_eq!(saved["tokens"]["id_token"], "new-id");
        assert_eq!(saved["tokens"]["account_id"], "acct_1");
        assert_eq!(saved["last_refresh"], rfc3339(NOW));
        assert_eq!(saved["auth_mode"], "chatgpt");
        assert!(saved["OPENAI_API_KEY"].is_null());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_renewed_grok_sign_in_writes_its_expiry_the_way_grok_does() {
        let dir = scratch("grok");
        let path = dir.join("auth.json");
        write(
            &path,
            &json!({ "https://auth.x.ai::client": {
                "key": "old-access",
                "refresh_token": "old-refresh",
                "expires_at": "2026-10-24T04:03:54.521139500Z",
                "create_time": "2026-10-23T22:03:54.521139500Z",
                "email": "someone@example.com",
                "oidc_issuer": "https://auth.x.ai"
            } }),
        );
        // A vendor that does not rotate the refresh token keeps the old one.
        let result = commit_refresh(Cli::Grok, &path, "old-refresh", &fresh(None), NOW);
        assert_eq!(result.unwrap(), Committed::Wrote);
        let saved = read(&path);
        let entry = &saved["https://auth.x.ai::client"];
        assert_eq!(entry["key"], "new-access");
        assert_eq!(entry["refresh_token"], "old-refresh");
        assert_eq!(entry["expires_at"], rfc3339(NOW + 8 * HOUR));
        assert_eq!(entry["create_time"], rfc3339(NOW));
        assert_eq!(entry["email"], "someone@example.com");
        assert_eq!(entry["oidc_issuer"], "https://auth.x.ai");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_cli_that_renewed_first_wins_and_its_file_is_left_alone() {
        let dir = scratch("race");
        let path = dir.join(".credentials.json");
        // While Keel was asking, Claude spent the same refresh token and wrote its own pair.
        write(
            &path,
            &json!({ "claudeAiOauth": {
                "accessToken": "cli-access",
                "refreshToken": "cli-refresh",
                "expiresAt": NOW + 8 * HOUR
            } }),
        );
        let before = fingerprint(&path);
        let result = commit_refresh(
            Cli::Claude,
            &path,
            "old-refresh",
            &fresh(Some("keel-refresh")),
            NOW,
        );
        assert_eq!(
            result.unwrap(),
            Committed::Disk(Stored {
                access: "cli-access".into(),
                refresh: Some("cli-refresh".into()),
                expires_at: Some(NOW + 8 * HOUR),
            })
        );
        assert_eq!(fingerprint(&path), before);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn without_rotation_never_writes_a_token_older_than_the_one_on_disk() {
        let dir = scratch("older");
        let path = dir.join("auth.json");
        // A vendor that keeps the refresh token: a later expiry on disk is a
        // newer access token someone else wrote, and it still works.
        write(
            &path,
            &json!({ "default": {
                "key": "disk-access",
                "refresh_token": "same-refresh",
                "expires_at": rfc3339(NOW + 10 * HOUR)
            } }),
        );
        let before = fingerprint(&path);
        let result = commit_refresh(Cli::Grok, &path, "same-refresh", &fresh(None), NOW);
        assert!(matches!(result.unwrap(), Committed::Disk(_)));
        assert_eq!(fingerprint(&path), before);
        let same = fresh(Some("same-refresh"));
        let result = commit_refresh(Cli::Grok, &path, "same-refresh", &same, NOW);
        assert!(matches!(result.unwrap(), Committed::Disk(_)));
        assert_eq!(fingerprint(&path), before);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_rotated_pair_is_written_whatever_expiry_the_spent_one_records() {
        let dir = scratch("skew");
        let path = dir.join("auth.json");
        // Codex's recorded expiry is its JWT's `exp`, on the server's clock,
        // and can read later than ours. The refresh token on disk is the one
        // Keel spent, so keeping the disk would leave Codex a dead pair.
        write(
            &path,
            &json!({ "tokens": {
                "access_token": jwt_with_exp((NOW + 10 * HOUR) / 1000),
                "refresh_token": "spent-refresh"
            } }),
        );
        let result = commit_refresh(
            Cli::Codex,
            &path,
            "spent-refresh",
            &fresh(Some("rotated-refresh")),
            NOW,
        );
        assert_eq!(result.unwrap(), Committed::Wrote);
        let saved = read(&path);
        assert_eq!(saved["tokens"]["access_token"], "new-access");
        assert_eq!(saved["tokens"]["refresh_token"], "rotated-refresh");
        fs::remove_dir_all(&dir).ok();
    }

    fn jwt_with_exp(exp: u64) -> String {
        use base64::Engine;
        let engine = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        format!(
            "{}.{}.sig",
            engine.encode(b"{\"alg\":\"none\"}"),
            engine.encode(json!({ "exp": exp }).to_string())
        )
    }

    #[test]
    fn renewing_clears_temporary_files_a_crash_left_holding_tokens() {
        let dir = scratch("leftovers");
        let path = dir.join("auth.json");
        write(
            &path,
            &json!({ "tokens": { "access_token": "a", "refresh_token": "r" } }),
        );
        let age = |file: &Path, secs: u64| {
            fs::File::options()
                .write(true)
                .open(file)
                .unwrap()
                .set_modified(SystemTime::now() - Duration::from_secs(secs))
                .unwrap();
        };
        let crashed = dir.join("keel.4242.1700000000000000000.json.tmp");
        fs::write(&crashed, "{\"tokens\":{\"refresh_token\":\"old\"}}").unwrap();
        age(&crashed, 3_600);
        // Another write may still be using a fresh one; the CLI's own are not ours.
        let writing = dir.join("keel.4243.1700000000000000001.json.tmp");
        fs::write(&writing, "{}").unwrap();
        let theirs = dir.join("auth.json.tmp");
        fs::write(&theirs, "{}").unwrap();
        age(&theirs, 3_600);
        commit_refresh(Cli::Codex, &path, "r", &fresh(Some("r2")), NOW).unwrap();
        assert!(!crashed.exists());
        assert!(writing.exists());
        assert!(theirs.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn keeps_a_one_line_file_on_one_line() {
        let dir = scratch("compact");
        let path = dir.join("auth.json");
        fs::write(
            &path,
            r#"{"tokens":{"access_token":"a","refresh_token":"r"},"last_refresh":"x"}"#,
        )
        .unwrap();
        commit_refresh(Cli::Codex, &path, "r", &fresh(Some("r2")), NOW).unwrap();
        assert!(!fs::read_to_string(&path).unwrap().contains('\n'));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reads_again_before_refreshing_and_uses_a_token_a_cli_just_renewed() {
        let dir = scratch("reread");
        let path = dir.join("auth.json");
        // The poll saw an expired token; by the time it renews, Grok has written a good one.
        write(
            &path,
            &json!({ "default": { "key": "renewed-by-grok", "refresh_token": "r", "expires_at": rfc3339(now_ms() + HOUR) } }),
        );
        let before = fingerprint(&path);
        // No request may be made.
        let token = renew(Cli::Grok, &path, "Grok", None, &|_| {
            panic!("the refresh token was spent")
        })
        .unwrap();
        assert_eq!(token, "renewed-by-grok");
        assert_eq!(fingerprint(&path), before);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn only_a_dead_refresh_token_counts_as_refused() {
        assert!(matches!(
            refresh_answer(400, json!({ "error": "invalid_grant" })),
            Err(Refusal::Refused)
        ));
        assert!(matches!(
            refresh_answer(401, Value::Null),
            Err(Refusal::Refused)
        ));
        // Bot protection in front of the endpoint is not the sign-in expiring.
        assert!(matches!(
            refresh_answer(403, Value::Null),
            Err(Refusal::Failed(reason)) if reason.contains("HTTP 403")
        ));
        assert!(matches!(refresh_answer(200, json!({})), Ok(_)));
    }

    #[test]
    fn a_refused_token_is_remembered_until_the_file_changes() {
        let path = scratch("refused").join("auth.json");
        assert!(!already_refused(&path, "a"));
        remember_refused(&path, "a");
        assert!(already_refused(&path, "a"));
        assert!(already_refused(&path, "a"));
        // Another token there: the CLI signed in again, so it gets its try.
        assert!(!already_refused(&path, "b"));
        assert!(!already_refused(&path, "a"));
        fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn only_one_keel_renews_a_file_at_a_time() {
        let dir = scratch("lock");
        let path = dir.join("auth.json");
        let first = RenewLock::take(&path).expect("free");
        assert!(RenewLock::take(&path).is_none());
        drop(first);
        assert!(RenewLock::take(&path).is_some());
        fs::remove_dir_all(&dir).ok();
    }
}
