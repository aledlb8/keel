//! AGY 1.5.22's quota command. No model request, terminal UI or token access.
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Manager};

use super::{
    failed, json_f64, json_time_ms, ok, usage_window, AgentUsage, UsageAgentQuery, UsageWindow,
};

const UNAVAILABLE: &str =
    "AGY usage is unavailable. Check your sign-in with `agy usage --json`, and update AGY if that command is unsupported.";

pub(super) fn fetch(app: &AppHandle, query: &UsageAgentQuery) -> Option<AgentUsage> {
    // No supported profile-isolation contract: never show the default login's
    // numbers under a named profile, even if a user adds accountEnv themselves.
    if query.account_id.is_some() {
        return None;
    }
    let (_, program) = crate::agents::executable(app, "agy")?;
    let env = app
        .try_state::<crate::vpn::VpnManager>()
        .map(|vpn| vpn.proxy_env())
        .unwrap_or_default();
    match read_usage(&program, &env) {
        Ok(windows) => ok(query, None, windows),
        Err(reason) => Some(failed(query, reason)),
    }
}

fn read_usage(program: &Path, env: &[(String, String)]) -> Result<Vec<UsageWindow>, &'static str> {
    // Older CLIs may treat an unknown positional word as a prompt. Confirm
    // that `usage` is a real subcommand before invoking it with quota flags.
    let help = run(program, &["usage", "--help"], env)?;
    if !supports_usage(&help.stdout, &help.stderr) {
        return Err(UNAVAILABLE);
    }
    let output = run(program, &["usage", "--json"], env)?;
    // Stderr may contain account details. Keep errors local and actionable.
    let data: Value = serde_json::from_slice(&output.stdout).map_err(|_| UNAVAILABLE)?;
    parse_usage(&data)
}

fn supports_usage(stdout: &[u8], stderr: &[u8]) -> bool {
    [stdout, stderr].iter().any(|bytes| {
        let help = String::from_utf8_lossy(bytes);
        help.contains(" usage [flags]") && help.contains("--json")
    })
}

fn run(program: &Path, args: &[&str], env: &[(String, String)]) -> Result<Output, &'static str> {
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(std::env::temp_dir())
        .envs(env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::git::hide_window(&mut command);
    let child = command.spawn().map_err(|_| UNAVAILABLE)?;
    let output = crate::git::wait_output_timeout(child, Duration::from_secs(20), "AGY usage")
        .map_err(|_| UNAVAILABLE)?;
    if !output.status.success() {
        return Err(UNAVAILABLE);
    }
    Ok(output)
}

fn parse_usage(data: &Value) -> Result<Vec<UsageWindow>, &'static str> {
    if data.get("status").and_then(Value::as_str) != Some("SUCCESS")
        || data.pointer("/command/name").and_then(Value::as_str) != Some("usage")
    {
        return Err(UNAVAILABLE);
    }
    let groups = data
        .pointer("/command/data/groups")
        .and_then(Value::as_array)
        .ok_or(UNAVAILABLE)?;
    let mut windows = Vec::new();
    for group in groups {
        let Some(name) = group.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let Some(remaining) = json_f64(bucket.get("remaining_fraction"))
                .filter(|fraction| fraction.is_finite() && (0.0..=1.0).contains(fraction))
            else {
                continue;
            };
            let (minutes, label) = match bucket.get("window").and_then(Value::as_str) {
                Some("weekly") => (10_080, "wk"),
                Some("five_hour" | "five-hour" | "5h") => (300, "5h"),
                // Unknown periods must not acquire a made-up burn rate.
                _ => continue,
            };
            let mut window = usage_window(
                (1.0 - remaining) * 100.0,
                minutes,
                json_time_ms(bucket.get("reset_time")),
            );
            window.label = format!("{name} {label}");
            windows.push(window);
        }
    }
    Ok(windows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Value {
        json!({
            "status": "SUCCESS",
            "usage": { "total_tokens": 0 },
            "command": { "name": "usage", "data": { "groups": [
                { "name": "Gemini Models", "buckets": [
                    { "window": "weekly", "remaining_fraction": 0.9932944178581238,
                      "reset_time": "2026-12-09T20:30:10Z" }
                ] },
                { "name": "Other Models", "buckets": [
                    { "window": "weekly", "remaining_fraction": 0.0 },
                    { "window": "five_hour", "remaining_fraction": 0.25 }
                ] }
            ] } }
        })
    }

    #[test]
    fn checks_for_a_real_quota_command_instead_of_treating_usage_as_a_prompt() {
        let help =
            b"Usage: agy.exe usage [flags]\nFlags:\n  --json  Shorthand for --output-format json";
        assert!(supports_usage(help, b""));
        assert!(supports_usage(b"", help));
        assert!(!supports_usage(
            b"Usage of agy:\n  --output-format  text, json\n  --help\n",
            b""
        ));
        assert!(!supports_usage(b"", b"unknown command: usage"));
    }

    #[test]
    fn official_output_converts_remaining_quota_to_used_and_keeps_groups() {
        let windows = parse_usage(&sample()).unwrap();
        assert_eq!(windows.len(), 3);
        assert!((windows[0].used_percent - 0.67055821418762).abs() < 0.0001);
        assert_eq!(windows[0].window_minutes, 10_080);
        assert_eq!(windows[0].label, "Gemini Models wk");
        assert_eq!(
            windows[0].resets_at,
            super::super::parse_iso_ms("2026-12-09T20:30:10Z")
        );
        assert_eq!(windows[1].label, "Other Models wk");
        assert_eq!(windows[1].used_percent, 100.0);
        assert_eq!(windows[2].used_percent, 75.0);
        assert_eq!(windows[2].window_minutes, 300);
    }

    #[test]
    fn rejects_errors_plain_responses_and_token_usage_as_quota() {
        for data in [
            json!({ "status": "ERROR", "response": "private account details" }),
            json!({ "status": "SUCCESS", "usage": { "total_tokens": 100 } }),
            json!({ "status": "SUCCESS", "command": { "name": "models", "data": { "groups": [] } } }),
        ] {
            assert_eq!(parse_usage(&data), Err(UNAVAILABLE));
        }
    }

    #[test]
    fn skips_invalid_fractions_and_unknown_windows_instead_of_inventing_usage() {
        let mut data = sample();
        data["command"]["data"]["groups"][0]["buckets"] = json!([
            { "window": "weekly", "remaining_fraction": -0.1 },
            { "window": "weekly", "remaining_fraction": 1.1 },
            { "window": "weekly", "remaining_fraction": "NaN" },
            { "window": "weekly" },
            { "window": "future", "remaining_fraction": 0.1 }
        ]);
        assert_eq!(parse_usage(&data).unwrap().len(), 2);
        data["command"]["data"]["groups"] = json!([]);
        assert!(parse_usage(&data).unwrap().is_empty());
    }

    #[test]
    #[ignore = "requires AGY 1.5.22+ and an authenticated account"]
    fn live_official_cli() {
        let path = crate::pty::which("agy.exe")
            .or_else(|| crate::pty::which("agy"))
            .expect("AGY");
        let windows = read_usage(Path::new(&path), &[]).expect("official quota response");
        assert!(!windows.is_empty());
    }
}
