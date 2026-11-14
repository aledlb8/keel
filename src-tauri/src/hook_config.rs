//! Install only Keel's observational hooks. Existing provider settings and hook
//! array positions are preserved (Codex trust keys contain those positions).
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const EVENTS: &[(&str, &str)] = &[
    ("SessionStart", "session_start"),
    ("UserPromptSubmit", "user_prompt_submit"),
    ("PreToolUse", "pre_tool_use"),
    ("PostToolUse", "post_tool_use"),
    ("PermissionRequest", "permission_request"),
    ("Stop", "stop"),
];

/// Marks the one handler in each group that is Keel's own.
const KEEL_STATUS: &str = "Keel activity";

/// Pane spawns and the http-hooks switch both rewrite the same files.
static INSTALL_LOCK: Mutex<()> = Mutex::new(());

pub fn supported(agent: &str) -> bool {
    matches!(agent, "claude" | "codex" | "grok" | "opencode" | "pi")
}

pub fn install(
    agent: &str,
    account: Option<&Path>,
    env: &HashMap<String, String>,
) -> Result<(), String> {
    let _guard = INSTALL_LOCK.lock().map_err(|e| e.to_string())?;
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let variable = |key: &str| {
        env.get(key)
            .filter(|value| !value.is_empty() && !value.contains('\0'))
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os(key).filter(|v| !v.is_empty()))
    };
    if agent == "opencode" {
        let config = variable("OPENCODE_CONFIG_DIR")
            .map(PathBuf::from)
            .or_else(|| {
                variable("XDG_CONFIG_HOME")
                    .map(PathBuf::from)
                    .map(|p| p.join("opencode"))
            })
            .or_else(|| crate::pty::home_dir().map(|p| p.join(".config/opencode")))
            .ok_or("no OpenCode config directory")?;
        return write_changed(
            &config.join("plugins/keel-status.js"),
            include_str!("opencode_hooks.mjs"),
        );
    }
    // Pi loads user extensions from its agent folder into its own process, so
    // nothing runs per event and no console opens. Plain JavaScript, which Pi
    // reads as TypeScript.
    if agent == "pi" {
        let dir = account
            .map(Path::to_path_buf)
            .or_else(|| variable("PI_CODING_AGENT_DIR").map(PathBuf::from))
            .or_else(|| crate::pty::home_dir().map(|p| p.join(".pi").join("agent")))
            .ok_or("no Pi agent directory")?;
        return write_changed(
            &dir.join("extensions").join("keel-status.ts"),
            include_str!("pi_hooks.mjs"),
        );
    }
    // Codex's managed daemon, and Grok's hook runner, have no console of their
    // own. On Windows every console child (pwsh, cmd) is given a new one, and
    // Windows Terminal shows it. A command hook therefore opens a window on
    // every tool call. OpenCode reports in-process. Claude's hook runs inside
    // the pane console, so it does not.
    #[cfg(windows)]
    if matches!(agent, "codex" | "grok") {
        return remove_command_hooks(agent, account, &variable);
    }
    let (home_variable, folder, filename) = match agent {
        "claude" => ("CLAUDE_CONFIG_DIR", ".claude", "settings.json"),
        "codex" => ("CODEX_HOME", ".codex", "hooks.json"),
        "grok" => ("GROK_HOME", ".grok", "hooks/keel-status.json"),
        _ => return Ok(()),
    };
    let home = account
        .map(Path::to_path_buf)
        .or_else(|| {
            variable(home_variable)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| crate::pty::home_dir().map(|p| p.join(folder)))
        .ok_or("no provider home")?;
    let path = home.join(filename);
    let command = hook_command(&executable, agent);
    let mut config = read_json(&path)?;
    let url = if agent == "claude" {
        match crate::claude_http::claude_mode(&config) {
            crate::claude_http::Mode::Leave => return Ok(()),
            crate::claude_http::Mode::Http(url) => Some(url),
            crate::claude_http::Mode::Command => None,
        }
    } else {
        None
    };
    let positions = merge_hooks(&mut config, agent, &command, url.as_deref())?;
    // Validate TOML before touching hooks.json. Malformed user config stays intact.
    let trust = if agent == "codex" {
        let config_path = home.join("config.toml");
        let content = read_optional(&config_path)?;
        std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
        let source = std::fs::canonicalize(&home)
            .map_err(|e| e.to_string())?
            .join(filename);
        let source = source
            .to_string_lossy()
            .replace(r"\\?\UNC\", r"\\")
            .replace(r"\\?\", "");
        Some((
            config_path,
            codex_trust(&content, &source, &positions, &command)?,
        ))
    } else {
        None
    };
    write_changed(
        &path,
        &serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?,
    )?;
    if agent == "claude" {
        crate::claude_http::note_written(&path, url.is_some());
    }
    if let Some((path, content)) = trust {
        write_changed(&path, &content)?;
    }
    Ok(())
}

/// Swap Keel's Claude groups in one settings file between command and http
/// hooks, as `claude_http` decides now (`to_commands` forces command hooks).
/// A file without Keel's groups is left alone; user groups keep their places.
pub fn refresh_claude(path: &Path, to_commands: bool) -> Result<(), String> {
    let _guard = INSTALL_LOCK.lock().map_err(|e| e.to_string())?;
    let mut config = read_json(path)?;
    if !has_keel_claude_groups(&config) {
        return Ok(());
    }
    let url = if to_commands {
        // Only take back hooks that point at this Keel; another may own them now.
        let served = crate::claude_http::served_port();
        if keel_http_port(&config).is_none_or(|port| Some(port) != served) {
            crate::claude_http::note_written(path, false);
            return Ok(());
        }
        None
    } else {
        match crate::claude_http::claude_mode(&config) {
            crate::claude_http::Mode::Leave => return Ok(()),
            crate::claude_http::Mode::Http(url) => Some(url),
            crate::claude_http::Mode::Command => None,
        }
    };
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    merge_hooks(
        &mut config,
        "claude",
        &hook_command(&executable, "claude"),
        url.as_deref(),
    )?;
    write_changed(
        path,
        &serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?,
    )?;
    crate::claude_http::note_written(path, url.is_some());
    Ok(())
}

fn keel_groups(config: &Value) -> impl Iterator<Item = &Value> {
    config
        .get("hooks")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|hooks| hooks.values())
        .filter_map(Value::as_array)
        .flatten()
        .filter_map(|group| group["hooks"].as_array())
        .filter(|handlers| handlers.len() == 1 && handlers[0]["statusMessage"] == KEEL_STATUS)
        .map(|handlers| &handlers[0])
}

/// The port Keel's http hooks in `config` post to, if they are http hooks.
pub fn keel_http_port(config: &Value) -> Option<u16> {
    keel_groups(config).find_map(keel_http_port_of)
}

fn has_keel_claude_groups(config: &Value) -> bool {
    keel_groups(config).any(|handler| {
        keel_http_port_of(handler).is_some()
            || handler["command"]
                .as_str()
                .is_some_and(|command| command.ends_with("--keel-agent-hook claude"))
    })
}

fn keel_http_port_of(handler: &Value) -> Option<u16> {
    (handler["type"] == "http")
        .then(|| crate::claude_http::url_port(handler["url"].as_str()?))
        .flatten()
}

/// Claude posts the event itself; the pane's capability rides in a header,
/// because only header values may name environment variables. The shortest
/// timeout: a Keel that does not answer at once must not hold up a tool call.
fn http_handler(url: &str) -> Value {
    json!({"hooks": [{
        "type": "http",
        "url": url,
        "timeout": 1,
        "headers": {
            "X-Keel-Token": "$KEEL_HOOK_TOKEN",
            "X-Keel-Port": "$KEEL_HOOK_PORT"
        },
        "allowedEnvVars": ["KEEL_HOOK_TOKEN", "KEEL_HOOK_PORT"],
        "statusMessage": KEEL_STATUS
    }]})
}

#[cfg(windows)]
fn remove_command_hooks(
    agent: &str,
    account: Option<&Path>,
    variable: &impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Result<(), String> {
    let (home_variable, folder, filename) = match agent {
        "codex" => ("CODEX_HOME", ".codex", "hooks.json"),
        "grok" => ("GROK_HOME", ".grok", "hooks/keel-status.json"),
        _ => return Ok(()),
    };
    let home = account
        .map(Path::to_path_buf)
        .or_else(|| {
            variable(home_variable)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| crate::pty::home_dir().map(|p| p.join(folder)))
        .ok_or("no provider home")?;
    let path = home.join(filename);
    let mut config = read_json(&path)?;
    if !strip_keel_hooks(&mut config) {
        return Ok(());
    }
    write_changed(
        &path,
        &serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?,
    )
}

fn strip_keel_hooks(config: &mut Value) -> bool {
    let Some(hooks) = config.get_mut("hooks").and_then(Value::as_object_mut) else {
        return false;
    };
    let mut changed = false;
    let events: Vec<String> = hooks.keys().cloned().collect();
    for event in events {
        let Some(groups) = hooks.get_mut(&event).and_then(Value::as_array_mut) else {
            continue;
        };
        let before = groups.len();
        groups.retain(|group| {
            !group["hooks"].as_array().is_some_and(|handlers| {
                handlers.len() == 1 && handlers[0]["statusMessage"] == KEEL_STATUS
            })
        });
        if groups.len() != before {
            changed = true;
        }
    }
    hooks.retain(|_, value| value.as_array().is_none_or(|groups| !groups.is_empty()));
    changed
}

fn hook_command(executable: &Path, agent: &str) -> String {
    // Claude on Windows runs hooks with Git Bash, or with PowerShell when Git
    // Bash is missing. Each one rejects the other's quoting (`& 'path'` is a
    // syntax error in bash). A forward-slash path with no spaces or shell
    // characters is a command in both. Installed under C:\Program Files it
    // has a space, so use its 8.3 short name, and quote for bash only if the
    // drive keeps no short names.
    #[cfg(windows)]
    let program = {
        let path = forward_slashes(executable);
        if bare_word(&path) {
            path
        } else {
            short_path(executable)
                .map(|short| forward_slashes(&short))
                .filter(|short| bare_word(short))
                .unwrap_or_else(|| sh_quote(&path))
        }
    };
    #[cfg(not(windows))]
    let program = sh_quote(&executable.to_string_lossy());
    format!("{program} --keel-agent-hook {agent}")
}

fn sh_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// Whether bash and PowerShell both read `path` as one plain word.
#[cfg(windows)]
fn bare_word(path: &str) -> bool {
    !path.is_empty()
        && path
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '/' | ':' | '.' | '_' | '-' | '~'))
}

#[cfg(windows)]
fn forward_slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// The 8.3 form of an existing path, e.g. C:\PROGRA~1\Keel\keel.exe.
#[cfg(windows)]
fn short_path(path: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use winapi::um::fileapi::GetShortPathNameW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buffer = vec![0u16; 260];
    for _ in 0..2 {
        // Returns the length without the terminator, or the size it needs.
        let length =
            unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
                as usize;
        if length == 0 {
            return None;
        }
        if length < buffer.len() {
            buffer.truncate(length);
            return Some(PathBuf::from(std::ffi::OsString::from_wide(&buffer)));
        }
        buffer.resize(length, 0);
    }
    None
}

/// Keel's groups for `agent`: command hooks, or for Claude with `url`, http
/// hooks wherever Claude takes them.
fn merge_hooks(
    config: &mut Value,
    agent: &str,
    command: &str,
    url: Option<&str>,
) -> Result<Vec<(String, usize)>, String> {
    let object = config
        .as_object_mut()
        .ok_or("hook settings must be an object")?;
    let hooks = object
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("hooks must be an object")?;
    let mut events: Vec<_> = EVENTS
        .iter()
        .copied()
        .filter(|(event, _)| agent != "grok" || *event != "PermissionRequest")
        .collect();
    if agent != "codex" {
        events.extend([
            ("StopFailure", "stop_failure"),
            ("SessionEnd", "session_end"),
        ]);
    }
    if agent == "codex" {
        events.push(("Interrupt", "interrupt"));
    }
    if agent == "grok" {
        events.push(("StopCancelled", "stop_cancelled"));
    }
    let mut positions = Vec::new();
    for (event, label) in events {
        let groups = hooks
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| format!("{event} hooks must be an array"))?;
        // A stable statusMessage marks only our own matcher group. Append new
        // groups, never splice user groups or invalidate their Codex approvals.
        let position = groups
            .iter()
            .position(|group| {
                group["hooks"].as_array().is_some_and(|handlers| {
                    handlers.len() == 1 && handlers[0]["statusMessage"] == KEEL_STATUS
                })
            })
            .unwrap_or(groups.len());
        // Claude takes only command hooks on SessionStart. It fires once per
        // session, so its helper costs little.
        let mut definition = match url.filter(|_| agent == "claude" && event != "SessionStart") {
            Some(url) => http_handler(url),
            None => json!({"hooks": [{"type": "command", "command": command,
                "timeout": 3, "statusMessage": KEEL_STATUS}]}),
        };
        // Claude waits for every hook, and each one starts a shell and Keel.
        // Before a tool, only a question to you changes a pane's state: the
        // turn is already working, and a permission prompt has its own event.
        if agent == "claude" && event == "PreToolUse" {
            definition["matcher"] = json!("AskUserQuestion");
        }
        if position == groups.len() {
            groups.push(definition);
        } else {
            groups[position] = definition;
        }
        positions.push((label.to_string(), position));
    }
    Ok(positions)
}

fn codex_trust(
    content: &str,
    source: &str,
    positions: &[(String, usize)],
    command: &str,
) -> Result<String, String> {
    let mut doc: toml_edit::DocumentMut = content
        .parse()
        .map_err(|e| format!("invalid Codex config: {e}"))?;
    if let Some(hooks) = doc.get("hooks") {
        let table = hooks.as_table_like().ok_or("Codex hooks must be a table")?;
        if table
            .get("state")
            .is_some_and(|state| state.as_table_like().is_none())
        {
            return Err("Codex hook state must be a table".into());
        }
    }
    for (event, position) in positions {
        let key = format!("{source}:{event}:{position}:0");
        if doc
            .get("hooks")
            .and_then(|hooks| hooks.get("state"))
            .and_then(|state| state.get(&key))
            .is_some_and(|entry| entry.as_table_like().is_none())
        {
            return Err(format!("Codex hook state entry {key} must be a table"));
        }
        // serde_json's default Map sorts keys, matching Codex's canonical hash.
        let identity = json!({"event_name": event, "hooks": [{"type": "command", "command": command,
            "timeout": 3, "async": false, "statusMessage": "Keel activity"}]});
        let hash = format!(
            "sha256:{:x}",
            Sha256::digest(identity.to_string().as_bytes())
        );
        // Respect a user disabling our hook in /hooks.
        doc["hooks"]["state"][&key]["trusted_hash"] = toml_edit::value(hash);
    }
    Ok(doc.to_string())
}

fn read_optional(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(content) => Ok(content),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = read_optional(path)?;
    if text.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&text).map_err(|e| format!("cannot read {}: {e}", path.display()))
}

fn write_changed(path: &Path, text: &str) -> Result<(), String> {
    if read_optional(path)? == text {
        return Ok(());
    }
    let parent = path.parent().ok_or("missing config parent")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    // Follow an existing symlink instead of replacing a user's dotfile link.
    let path = if path.exists() {
        std::fs::canonicalize(path).map_err(|e| e.to_string())?
    } else {
        path.to_path_buf()
    };
    crate::store::write_atomic(&path, text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pi_gets_its_extension_in_the_profiles_agent_folder() {
        let scratch =
            std::env::temp_dir().join(format!("keel-pi-extension-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&scratch);
        let profile = scratch.join("profile");
        install("pi", Some(&profile), &HashMap::new()).unwrap();
        let installed = profile.join("extensions").join("keel-status.ts");
        assert_eq!(
            std::fs::read_to_string(&installed).unwrap(),
            include_str!("pi_hooks.mjs")
        );
        // The default login: wherever PI_CODING_AGENT_DIR points.
        let own = scratch.join("own");
        let env = HashMap::from([(
            "PI_CODING_AGENT_DIR".to_string(),
            own.to_string_lossy().into_owned(),
        )]);
        install("pi", None, &env).unwrap();
        assert!(own.join("extensions").join("keel-status.ts").is_file());
        // A second install with nothing new leaves the file alone.
        install("pi", Some(&profile), &HashMap::new()).unwrap();
        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[test]
    fn preserves_user_hooks_and_updates_own_group_in_place() {
        let user = json!({"matcher":"Bash", "hooks":[{"type":"command", "command":"user-check"}]});
        let mut config = json!({"permissions":{"defaultMode":"plan"}, "hooks":{"UserPromptSubmit":[user.clone()]}});
        let first = merge_hooks(&mut config, "codex", "keel-v1", None).unwrap();
        assert_eq!(config["hooks"]["UserPromptSubmit"][0], user);
        assert_eq!(
            first
                .iter()
                .find(|(name, _)| name == "user_prompt_submit")
                .unwrap()
                .1,
            1
        );
        let second = merge_hooks(&mut config, "codex", "keel-v2", None).unwrap();
        assert_eq!(first, second);
        assert_eq!(
            config["hooks"]["UserPromptSubmit"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(config["permissions"]["defaultMode"], "plan");
        assert_eq!(
            config["hooks"]["UserPromptSubmit"][1]["hooks"][0]["command"],
            "keel-v2"
        );
    }

    #[test]
    fn scoped_codex_trust_preserves_unrelated_settings_and_disabled_hooks() {
        let source = "/home/test/.codex/hooks.json";
        let key = format!("{source}:stop:2:0");
        let content = format!("# user comment\nmodel = 'my-model'\n[hooks.state.'{key}']\nenabled = false\n[hooks.state.user]\ntrusted_hash = 'keep'\n");
        let updated = codex_trust(&content, source, &[("stop".into(), 2)], "observer").unwrap();
        assert!(updated.contains("# user comment"));
        let parsed: toml_edit::DocumentMut = updated.parse().unwrap();
        assert_eq!(parsed["model"].as_str(), Some("my-model"));
        assert_eq!(
            parsed["hooks"]["state"][&key]["enabled"].as_bool(),
            Some(false)
        );
        assert_eq!(
            parsed["hooks"]["state"]["user"]["trusted_hash"].as_str(),
            Some("keep")
        );
        assert!(codex_trust("[bad", source, &[], "observer").is_err());
        let malformed = format!("[hooks.state]\n'{key}' = false\n");
        assert!(codex_trust(&malformed, source, &[("stop".into(), 2)], "observer").is_err());
    }

    #[test]
    fn strips_keel_groups_and_keeps_user_hooks() {
        let mut config = json!({
            "hooks": {
                "PostToolUse": [
                    {"matcher": "Bash", "hooks": [{"type": "command", "command": "user-check"}]},
                    {"hooks": [{"type": "command", "command": "keel", "statusMessage": "Keel activity"}]}
                ],
                "Stop": [
                    {"hooks": [{"type": "command", "command": "keel", "statusMessage": "Keel activity"}]}
                ]
            }
        });
        assert!(strip_keel_hooks(&mut config));
        assert_eq!(config["hooks"]["PostToolUse"].as_array().unwrap().len(), 1);
        assert_eq!(
            config["hooks"]["PostToolUse"][0]["hooks"][0]["command"],
            "user-check"
        );
        assert!(config["hooks"].get("Stop").is_none());
        assert!(!strip_keel_hooks(&mut config));
    }

    #[test]
    fn claude_runs_its_pre_tool_hook_only_for_questions() {
        let mut config = json!({"hooks": {"PreToolUse": [
            {"hooks": [{"type": "command", "command": "keel-v1", "statusMessage": "Keel activity"}]}
        ]}});
        merge_hooks(&mut config, "claude", "keel-v2", None).unwrap();
        let groups = config["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["matcher"], "AskUserQuestion");
        assert_eq!(groups[0]["hooks"][0]["command"], "keel-v2");
        assert!(config["hooks"]["PostToolUse"][0].get("matcher").is_none());
        let mut codex = json!({});
        merge_hooks(&mut codex, "codex", "keel", None).unwrap();
        assert!(codex["hooks"]["PreToolUse"][0].get("matcher").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn windows_hook_command_survives_spaces_in_the_install_path() {
        let plain = Path::new(r"C:\Users\me\AppData\Local\Keel\keel.exe");
        assert_eq!(
            hook_command(plain, "claude"),
            "C:/Users/me/AppData/Local/Keel/keel.exe --keel-agent-hook claude"
        );
        // A path that does not exist has no short name: quote it for bash.
        let missing = Path::new(r"C:\Program Files\Keel missing\O'Neil\keel.exe");
        assert_eq!(
            hook_command(missing, "claude"),
            r"'C:/Program Files/Keel missing/O'\''Neil/keel.exe' --keel-agent-hook claude"
        );
        let folder = std::env::temp_dir().join(format!("keel hook test {}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let installed = folder.join("keel.exe");
        std::fs::write(&installed, b"").unwrap();
        let command = hook_command(&installed, "claude");
        std::fs::remove_dir_all(&folder).unwrap();
        let program = command.strip_suffix(" --keel-agent-hook claude").unwrap();
        assert!(
            bare_word(program) || program == sh_quote(&forward_slashes(&installed)),
            "{command}"
        );
    }

    #[test]
    fn refuses_invalid_hook_settings() {
        assert!(merge_hooks(&mut json!({"hooks": "custom"}), "claude", "observer", None).is_err());
        assert!(merge_hooks(
            &mut json!({"hooks": {"Stop": {}}}),
            "codex",
            "observer",
            None
        )
        .is_err());
    }

    const URL: &str = "http://127.0.0.1:51234/claude-hook";

    fn claude_settings() -> Value {
        json!({
            "model": "opus",
            "permissions": {"allow": ["Bash(ls)"]},
            "hooks": {
                "PostToolUse": [
                    {"matcher": "Edit|Write", "hooks": [{"type": "command", "command": "prettier"}]}
                ],
                "Stop": [
                    {"hooks": [{"type": "http", "url": "http://localhost:9000/mine", "timeout": 5}]}
                ],
                "SessionStart": [
                    {"matcher": "startup", "hooks": [{"type": "command", "command": "echo hi"}]}
                ]
            }
        })
    }

    #[test]
    fn claude_swaps_to_http_hooks_and_back_to_the_same_bytes() {
        let mut config = claude_settings();
        merge_hooks(&mut config, "claude", "keel --keel-agent-hook claude", None).unwrap();
        let commands = serde_json::to_string_pretty(&config).unwrap();
        let user = claude_settings();

        merge_hooks(
            &mut config,
            "claude",
            "keel --keel-agent-hook claude",
            Some(URL),
        )
        .unwrap();
        // The user's own groups are untouched and keep their places.
        assert_eq!(
            config["hooks"]["PostToolUse"][0],
            user["hooks"]["PostToolUse"][0]
        );
        assert_eq!(config["hooks"]["Stop"][0], user["hooks"]["Stop"][0]);
        assert_eq!(
            config["hooks"]["SessionStart"][0],
            user["hooks"]["SessionStart"][0]
        );
        assert_eq!(config["model"], "opus");
        assert_eq!(config["permissions"], user["permissions"]);
        for event in [
            "UserPromptSubmit",
            "PreToolUse",
            "PostToolUse",
            "PermissionRequest",
            "Stop",
            "StopFailure",
            "SessionEnd",
        ] {
            let groups = config["hooks"][event].as_array().unwrap();
            let keel = groups.last().unwrap();
            let handler = &keel["hooks"][0];
            assert_eq!(handler["type"], "http", "{event}");
            assert_eq!(handler["url"], URL);
            assert_eq!(handler["timeout"], 1);
            assert_eq!(handler["headers"]["X-Keel-Token"], "$KEEL_HOOK_TOKEN");
            assert_eq!(handler["headers"]["X-Keel-Port"], "$KEEL_HOOK_PORT");
            assert_eq!(
                handler["allowedEnvVars"],
                json!(["KEEL_HOOK_TOKEN", "KEEL_HOOK_PORT"])
            );
            assert!(handler.get("command").is_none());
            // Exactly one Keel group per event, http or not.
            assert_eq!(keel_groups_in(groups), 1, "{event}");
        }
        assert_eq!(
            config["hooks"]["PreToolUse"][0]["matcher"],
            "AskUserQuestion"
        );
        // SessionStart takes command hooks only.
        let start = config["hooks"]["SessionStart"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .clone();
        assert_eq!(start["hooks"][0]["type"], "command");
        assert_eq!(keel_http_port(&config), Some(51234));
        assert!(has_keel_claude_groups(&config));

        // Idempotent.
        let http = serde_json::to_string_pretty(&config).unwrap();
        merge_hooks(
            &mut config,
            "claude",
            "keel --keel-agent-hook claude",
            Some(URL),
        )
        .unwrap();
        assert_eq!(serde_json::to_string_pretty(&config).unwrap(), http);

        // And back: byte for byte what the command hooks were.
        merge_hooks(&mut config, "claude", "keel --keel-agent-hook claude", None).unwrap();
        assert_eq!(serde_json::to_string_pretty(&config).unwrap(), commands);
        assert_eq!(keel_http_port(&config), None);
        assert!(has_keel_claude_groups(&config));
    }

    fn keel_groups_in(groups: &[Value]) -> usize {
        groups
            .iter()
            .filter(|group| group["hooks"][0]["statusMessage"] == KEEL_STATUS)
            .count()
    }

    #[test]
    fn only_claude_gets_http_hooks() {
        for agent in ["codex", "grok"] {
            let mut config = json!({});
            merge_hooks(&mut config, agent, "keel", Some(URL)).unwrap();
            for groups in config["hooks"].as_object().unwrap().values() {
                assert_eq!(groups[0]["hooks"][0]["type"], "command", "{agent}");
            }
            assert_eq!(keel_http_port(&config), None);
        }
    }

    #[test]
    fn refreshing_claude_touches_only_files_with_keels_claude_hooks() {
        let scratch =
            std::env::temp_dir().join(format!("keel-claude-refresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&scratch);
        std::fs::create_dir_all(&scratch).unwrap();

        // No Keel groups: not a byte changes.
        let plain = scratch.join("plain.json");
        let text = "{\n  \"b\": 1,\n  \"a\": {\"hooks\": {}}\n}";
        std::fs::write(&plain, text).unwrap();
        refresh_claude(&plain, false).unwrap();
        assert_eq!(std::fs::read_to_string(&plain).unwrap(), text);

        // Codex's hooks are not Claude's.
        let codex = scratch.join("hooks.json");
        let mut config = json!({});
        merge_hooks(&mut config, "codex", "keel --keel-agent-hook codex", None).unwrap();
        let text = serde_json::to_string_pretty(&config).unwrap();
        std::fs::write(&codex, &text).unwrap();
        refresh_claude(&codex, false).unwrap();
        assert_eq!(std::fs::read_to_string(&codex).unwrap(), text);

        // http hooks left by a Keel that is not listening go back to commands
        // (no http preference in tests), and the user's groups stay.
        let settings = scratch.join("settings.json");
        let mut config = claude_settings();
        merge_hooks(
            &mut config,
            "claude",
            "keel --keel-agent-hook claude",
            Some(URL),
        )
        .unwrap();
        let http = serde_json::to_string_pretty(&config).unwrap();
        std::fs::write(&settings, &http).unwrap();
        // At exit, only hooks pointing at this Keel are taken back.
        refresh_claude(&settings, true).unwrap();
        assert_eq!(std::fs::read_to_string(&settings).unwrap(), http);
        refresh_claude(&settings, false).unwrap();
        let back: Value =
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(keel_http_port(&back), None);
        assert_eq!(
            back["hooks"]["PostToolUse"][0],
            claude_settings()["hooks"]["PostToolUse"][0]
        );
        assert_eq!(
            back["hooks"]["Stop"][0],
            claude_settings()["hooks"]["Stop"][0]
        );
        let stop = back["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop.len(), 2);
        assert_eq!(stop[1]["hooks"][0]["type"], "command");
        assert!(stop[1]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .ends_with("--keel-agent-hook claude"));
        let _ = std::fs::remove_dir_all(&scratch);
    }
}
