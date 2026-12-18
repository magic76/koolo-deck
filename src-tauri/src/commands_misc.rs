use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const PERSONA_FENCE_BEGIN: &str = "<!-- BEGIN koolo-deck persona -->";
const PERSONA_FENCE_END: &str = "<!-- END koolo-deck persona -->";

fn state_path() -> Result<PathBuf, String> {
    dirs::home_dir()
        .map(|home| home.join(".koolo-deck/state.json"))
        .ok_or_else(|| "no $HOME".to_string())
}

fn read_state() -> Result<Value, String> {
    let path = state_path()?;
    if !path.exists() {
        return Ok(json!({}));
    }
    let contents = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&contents).map_err(|e| format!("{} parse failed: {}", path.display(), e))
}

fn write_state(state: &Value) -> Result<(), String> {
    let path = state_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    fs::write(&path, serialized).map_err(|e| e.to_string())
}

fn state_object_mut(state: &mut Value) -> Result<&mut Map<String, Value>, String> {
    if !state.is_object() {
        *state = json!({});
    }
    state
        .as_object_mut()
        .ok_or_else(|| "state.json not an object".to_string())
}

fn merge_state_entries(entries: Map<String, Value>) -> Result<Value, String> {
    let mut state = read_state()?;
    let obj = state_object_mut(&mut state)?;
    for (key, value) in entries {
        // Same silent-wipe guard as lib.rs::save_state — this path writes
        // arbitrary keys, so without it settings_patch_state could nuke a
        // populated roles/teams/terminal array with an empty one.
        const GUARDED_ARRAYS: &[&str] =
            &["agentRoles", "terminalState", "teamGroups", "tagLeaders", "teamProjects"];
        if GUARDED_ARRAYS.contains(&key.as_str()) {
            let incoming_empty = value.as_array().is_some_and(|a| a.is_empty());
            let existing_nonempty = obj
                .get(&key)
                .and_then(|v| v.as_array())
                .is_some_and(|a| !a.is_empty());
            if incoming_empty && existing_nonempty {
                log::warn!("[settings_patch_state] refused to wipe non-empty '{key}' with empty array — keeping existing value");
                continue;
            }
        }
        obj.insert(key, value);
    }
    write_state(&state)?;
    Ok(json!({ "ok": true }))
}

fn string_arg(args: &Value, key: &str) -> Result<String, String> {
    command_payload(args)
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("{} missing", key))
}

fn command_payload(args: &Value) -> &Value {
    args.get("args").unwrap_or(args)
}

#[tauri::command]
pub fn settings_patch_state(args: Value) -> Result<Value, String> {
    let entries = args
        .as_object()
        .cloned()
        .ok_or_else(|| "patch must be an object".to_string())?;
    merge_state_entries(entries)
}

#[tauri::command]
pub fn settings_get_notify_sound_enabled() -> Result<bool, String> {
    let state = read_state().unwrap_or_else(|_| json!({}));
    Ok(state
        .get("notifySoundEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(false))
}

#[tauri::command]
pub fn settings_set_notify_sound_enabled(args: Value) -> Result<Value, String> {
    let enabled = args.as_bool().unwrap_or(false);
    let mut entries = Map::new();
    entries.insert("notifySoundEnabled".to_string(), json!(enabled));
    merge_state_entries(entries)
}

#[tauri::command]
pub fn settings_set_context_poller_enabled(args: Value) -> Result<Value, String> {
    let enabled = args.as_bool().unwrap_or(false);
    let mut entries = Map::new();
    entries.insert("contextPollerEnabled".to_string(), json!(enabled));
    merge_state_entries(entries)
}

#[tauri::command]
pub fn helper_bootstrap(args: Value) -> Result<Value, String> {
    let system_context = string_arg(&args, "systemContext")?;
    let mut entries = Map::new();
    entries.insert("helperSystemContext".to_string(), json!(system_context));
    merge_state_entries(entries)
}

#[tauri::command]
pub fn mirror_role_system_context(args: Value) -> Result<Value, String> {
    let role = string_arg(&args, "role")?;
    let system_context = string_arg(&args, "content")?;
    let cwd = args
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut state = read_state().unwrap_or_else(|_| json!({}));
    let obj = state_object_mut(&mut state)?;
    let roles = obj
        .entry("agentRoles".to_string())
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| "agentRoles not an array".to_string())?;

    let mut matched_cwd = cwd;
    for entry in roles {
        let Some(entry_obj) = entry.as_object_mut() else {
            continue;
        };
        let matches_role = entry_obj.get("role").and_then(Value::as_str) == Some(role.as_str());
        if matches_role {
            entry_obj.insert("systemContext".to_string(), json!(system_context));
            if matched_cwd.trim().is_empty() {
                matched_cwd = entry_obj
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
            }
            write_state(&state)?;
            let _ = sync_role_persona_files(&role, &matched_cwd, &system_context, &state);
            return Ok(json!({ "ok": true }));
        }
    }

    write_state(&state)?;
    let _ = sync_role_persona_files(&role, &matched_cwd, &system_context, &state);
    Ok(json!({ "ok": true }))
}

fn sanitize_role_filename(role: &str) -> String {
    let clean: String = role
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let clean = clean.trim_matches('.').to_string();
    if clean.is_empty() {
        "role".to_string()
    } else {
        clean
    }
}

fn expand_home_path(raw: &str, home: &Path) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        return home.join(rest);
    }
    PathBuf::from(trimmed)
}

fn normalize_cwd_for_compare(raw: &str, home: &Path) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = expand_home_path(trimmed, home);
    let canonical = fs::canonicalize(&expanded).unwrap_or(expanded);
    Some(canonical.to_string_lossy().trim_end_matches('/').to_string())
}

fn count_roles_sharing_cwd(state: &Value, role: &str, cwd: &str, home: &Path) -> bool {
    let Some(target) = normalize_cwd_for_compare(cwd, home) else {
        return false;
    };
    let Some(roles) = state.get("agentRoles").and_then(Value::as_array) else {
        return false;
    };
    for entry in roles {
        let Some(other_role) = entry.get("role").and_then(Value::as_str) else {
            continue;
        };
        if other_role == role {
            continue;
        }
        let Some(other_cwd) = entry.get("cwd").and_then(Value::as_str) else {
            continue;
        };
        if normalize_cwd_for_compare(other_cwd, home).as_deref() == Some(target.as_str()) {
            return true;
        }
    }
    false
}

fn format_persona_doc(role: &str, content: &str) -> String {
    let body = content.trim();
    if body.is_empty() {
        format!(
            "# Koolo Deck Role: {role}\n\n> Persistent memory & coordination: use crew MCP `recall` / `remember` when you need saved notes.\n"
        )
    } else {
        format!(
            "# Koolo Deck Role: {role}\n\n{body}\n\n> Persistent memory & coordination: use crew MCP `recall` / `remember` when you need saved notes.\n"
        )
    }
}

fn upsert_fenced_persona(existing: &str, fenced_block: Option<&str>) -> String {
    let stripped = if let (Some(bs), Some(be)) = (
        existing.find(PERSONA_FENCE_BEGIN),
        existing.find(PERSONA_FENCE_END),
    ) {
        if be >= bs {
            let before = existing[..bs].trim_end_matches(['\n', '\r']);
            let after = existing[be + PERSONA_FENCE_END.len()..].trim_start_matches(['\n', '\r']);
            match (before.is_empty(), after.is_empty()) {
                (true, true) => String::new(),
                (true, false) => format!("{after}\n"),
                (false, true) => format!("{before}\n"),
                (false, false) => format!("{before}\n\n{after}\n"),
            }
        } else {
            existing.to_string()
        }
    } else {
        existing.to_string()
    };

    let Some(block) = fenced_block else {
        return stripped;
    };
    let trimmed = stripped.trim_end_matches(['\n', '\r']);
    if trimmed.is_empty() {
        format!("{block}\n")
    } else {
        format!("{trimmed}\n\n{block}\n")
    }
}

fn sync_role_persona_files_at(
    home: &Path,
    role: &str,
    cwd: &str,
    content: &str,
    state: &Value,
) -> Result<Value, String> {
    let role_trimmed = role.trim();
    if role_trimmed.is_empty() {
        return Err("role missing".to_string());
    }
    let personas_dir = home.join(".koolo-deck/personas");
    fs::create_dir_all(&personas_dir).map_err(|e| e.to_string())?;
    let persona_path = personas_dir.join(format!("{}.md", sanitize_role_filename(role_trimmed)));
    let doc = format_persona_doc(role_trimmed, content);
    fs::write(&persona_path, &doc).map_err(|e| e.to_string())?;

    let shared_cwd = count_roles_sharing_cwd(state, role_trimmed, cwd, home);
    let mut agents_md_path: Option<String> = None;

    if !cwd.trim().is_empty() {
        let cwd_path = expand_home_path(cwd, home);
        if cwd_path.is_dir() {
            let agents_path = cwd_path.join("AGENTS.md");
            if shared_cwd {
                if agents_path.exists() {
                    if let Ok(existing) = fs::read_to_string(&agents_path) {
                        if existing.contains(PERSONA_FENCE_BEGIN) {
                            let updated = upsert_fenced_persona(&existing, None);
                            let _ = fs::write(&agents_path, updated);
                        }
                    }
                }
            } else {
                let block = format!(
                    "{PERSONA_FENCE_BEGIN}\n{doc}{PERSONA_FENCE_END}"
                );
                let existing = fs::read_to_string(&agents_path).unwrap_or_default();
                let updated = upsert_fenced_persona(&existing, Some(&block));
                fs::write(&agents_path, updated).map_err(|e| e.to_string())?;
                agents_md_path = Some(agents_path.to_string_lossy().to_string());
            }
        }
    }

    Ok(json!({
        "ok": true,
        "personaPath": persona_path.to_string_lossy().to_string(),
        "agentsMdPath": agents_md_path,
        "sharedCwd": shared_cwd,
    }))
}

fn sync_role_persona_files(role: &str, cwd: &str, content: &str, state: &Value) -> Result<Value, String> {
    let home = dirs::home_dir().ok_or_else(|| "no $HOME".to_string())?;
    sync_role_persona_files_at(&home, role, cwd, content, state)
}

// Agy discovers global custom agents but activates only the explicitly
// selected main agent. Unlike a global always-on rule, this does not
// inject another role's Persona into a shared workspace.
fn prepare_shared_agy_agent(home: &Path, role: &str, doc: &str) -> Result<String, String> {
    let name = format!("koolo-deck-{:x}", md5::compute(role.as_bytes()));
    let dir = home.join(".gemini/config/agents");
    fs::create_dir_all(&dir).map_err(|_| "Cannot create agy agent directory".to_string())?;
    let path = dir.join(format!("{name}.md"));
    let marker = "<!-- BEGIN koolo-deck persona -->";
    let header = format!("---\nname: {name}\ndescription: Koolo Deck managed role\nmainAgent: true\nsubagent: false\n---\n{marker}\n");
    let text = format!("{header}{doc}<!-- END koolo-deck persona -->\n");
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err("Agy agent path is not a regular file".into());
            }
            let existing = fs::read_to_string(&path).map_err(|_| "Cannot read agy agent".to_string())?;
            if !existing.starts_with(&header) || !existing.ends_with("<!-- END koolo-deck persona -->\n") {
                return Err("Agy agent name is already owned by the user".into());
            }
            if existing == text { return Ok(name); }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {},
        Err(_) => return Err("Cannot inspect agy agent".into()),
    }
    let tmp = dir.join(format!(".{name}-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)] {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, &path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
        return Err("Cannot write managed agy agent".into());
    }
    Ok(name)
}

fn prepare_role_persona_at(
    home: &Path, role: &str, cwd: &str, content: &str, state: &Value, agy: bool,
) -> Result<Value, String> {
    let mut result = sync_role_persona_files_at(home, role, cwd, content, state)?;
    if agy && result.get("sharedCwd").and_then(Value::as_bool) == Some(true) {
        let doc = format_persona_doc(role.trim(), content);
        match prepare_shared_agy_agent(home, role.trim(), &doc) {
            Ok(name) => result["agyAgent"] = json!(name),
            Err(warning) => result["warning"] = json!(warning),
        }
    }
    Ok(result)
}

#[tauri::command]
pub fn prepare_role_persona(args: Value) -> Result<Value, String> {
    let role = string_arg(&args, "role")?;
    let cwd = args
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let state = read_state().unwrap_or_else(|_| json!({}));
    let home = dirs::home_dir().ok_or_else(|| "no HOME".to_string())?;
    prepare_role_persona_at(&home, &role, &cwd, &content, &state,
        args.get("agy").and_then(Value::as_bool) == Some(true))
}

#[tauri::command]
pub fn telegram_whoami(args: Value) -> Result<Value, String> {
    let bot_token = string_arg(&args, "botToken")?;
    let output = Command::new("curl")
        .arg("-sS")
        .arg("--max-time")
        .arg("15")
        .arg(format!(
            "https://api.telegram.org/bot{}/getMe",
            bot_token.trim()
        ))
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("telegram response parse failed: {}", e))
}

#[tauri::command]
pub fn open_file() -> Result<Option<String>, String> {
    Ok(None)
}

#[tauri::command]
pub fn open_directory() -> Result<Option<String>, String> {
    let folder = rfd::FileDialog::new()
        .set_title("Select directory")
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string());
    Ok(folder)
}

#[tauri::command]
pub fn open_external(args: Value) -> Result<Value, String> {
    let payload = command_payload(&args);
    let url = payload
        .get("url")
        .and_then(Value::as_str)
        .or_else(|| payload.get("__arg").and_then(Value::as_str))
        .or_else(|| payload.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "url missing".to_string())?;
    // Absolute path, not a PATH lookup: a GUI-launched app gets the minimal
    // Launch Services environment, and a bare "open" that fails to resolve
    // there fails as a plain spawn error with nothing to show the user.
    Command::new("/usr/bin/open")
        .arg(url)
        .spawn()
        .map_err(|e| format!("open {url}: {e}"))?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn presence_activity() -> Result<Value, String> {
    let home = dirs::home_dir().ok_or("no $HOME")?;
    let state_path = home.join(".koolo-deck/state.json");
    let state = std::fs::read_to_string(&state_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}));
    let presence = state
        .get("presence")
        .and_then(|v| v.as_str())
        .unwrap_or("local");
    let last_activity = state
        .get("lastActivityAt")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    Ok(json!({ "presence": presence, "lastActivityAt": last_activity }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn syncs_isolated_agents_md_and_preserves_user_rules() {
        let tmp = std::env::temp_dir().join(format!("koolo-persona-test-{}", uuid::Uuid::new_v4()));
        let role_dir = tmp.join("crew-deck-role/researcher");
        fs::create_dir_all(&role_dir).unwrap();
        let agents_path = role_dir.join("AGENTS.md");
        fs::write(&agents_path, "# My Custom Rules\n- keep tests fast\n").unwrap();

        let state = json!({
            "agentRoles": [
                { "role": "researcher", "cwd": role_dir.to_string_lossy() },
                { "role": "planner", "cwd": tmp.join("crew-deck-role/planner").to_string_lossy() }
            ]
        });

        let res = sync_role_persona_files_at(
            &tmp,
            "researcher",
            &role_dir.to_string_lossy(),
            "You are researcher.",
            &state,
        )
        .unwrap();
        assert_eq!(res["sharedCwd"], json!(false));

        let persona_file = fs::read_to_string(tmp.join(".koolo-deck/personas/researcher.md")).unwrap();
        assert!(persona_file.contains("You are researcher."));

        let agents_content = fs::read_to_string(&agents_path).unwrap();
        assert!(agents_content.contains("# My Custom Rules\n- keep tests fast"));
        assert!(agents_content.contains(PERSONA_FENCE_BEGIN));
        assert!(agents_content.contains("You are researcher."));

        // Updating again replaces the fenced block cleanly without duplicating it.
        sync_role_persona_files_at(
            &tmp,
            "researcher",
            &role_dir.to_string_lossy(),
            "Updated researcher prompt.",
            &state,
        )
        .unwrap();
        let updated = fs::read_to_string(&agents_path).unwrap();
        assert_eq!(updated.matches(PERSONA_FENCE_BEGIN).count(), 1);
        assert!(updated.contains("Updated researcher prompt."));
        assert!(!updated.contains("You are researcher."));
        assert!(updated.contains("# My Custom Rules\n- keep tests fast"));

        // Shared cwd does not overwrite AGENTS.md and strips stale managed fence.
        let shared_state = json!({
            "agentRoles": [
                { "role": "researcher", "cwd": role_dir.to_string_lossy() },
                { "role": "reviewer", "cwd": role_dir.to_string_lossy() }
            ]
        });
        let shared_res = sync_role_persona_files_at(
            &tmp,
            "researcher",
            &role_dir.to_string_lossy(),
            "Updated researcher prompt.",
            &shared_state,
        )
        .unwrap();
        assert_eq!(shared_res["sharedCwd"], json!(true));
        let shared_agents = fs::read_to_string(&agents_path).unwrap();
        assert!(!shared_agents.contains(PERSONA_FENCE_BEGIN));
        assert!(shared_agents.contains("# My Custom Rules\n- keep tests fast"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn role_worktree_gets_its_own_agents_md_when_roles_share_the_main_cwd() {
        let tmp = std::env::temp_dir().join(format!(
            "koolo-worktree-persona-test-{}",
            uuid::Uuid::new_v4()
        ));
        let repo = tmp.join("project");
        let worktree = tmp.join(".koolo-worktrees/project/reviewer");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&worktree).unwrap();
        let state = json!({
            "agentRoles": [
                { "role": "reviewer", "cwd": repo.to_string_lossy() },
                { "role": "writer", "cwd": repo.to_string_lossy() }
            ]
        });

        let result = sync_role_persona_files_at(
            &tmp,
            "reviewer",
            worktree.to_str().unwrap(),
            "Review changes independently.",
            &state,
        )
        .unwrap();

        assert_eq!(result["sharedCwd"], json!(false));
        let agents = fs::read_to_string(worktree.join("AGENTS.md")).unwrap();
        assert!(agents.contains("Review changes independently."));
        assert!(!repo.join("AGENTS.md").exists());
        fs::remove_dir_all(tmp).unwrap();
    }
}

#[cfg(test)]
mod agy_agent_tests {
    use super::*;
    #[test]
    fn shared_agents_are_role_specific_and_never_overwrite_user_files() {
        let home = std::env::temp_dir().join(format!("deck-agy-agent-{}",uuid::Uuid::new_v4()));
        fs::create_dir_all(&home).unwrap();
        let a = prepare_shared_agy_agent(&home,"alpha","alpha persona\n").unwrap();
        let b = prepare_shared_agy_agent(&home,"beta","beta persona\n").unwrap();
        assert_ne!(a,b);
        let path = home.join(".gemini/config/agents").join(format!("{a}.md"));
        let raw = fs::read_to_string(&path).unwrap();
        assert!(raw.contains("mainAgent: true"));
        assert!(raw.contains("subagent: false"));
        assert!(raw.contains("alpha persona"));
        assert!(!raw.contains("beta persona"));
        assert_eq!(prepare_shared_agy_agent(&home,"alpha","alpha persona\n").unwrap(),a);
        fs::write(&path,"user-owned").unwrap();
        assert!(prepare_shared_agy_agent(&home,"alpha","replacement").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(),"user-owned");
        let _ = fs::remove_dir_all(home);
    }
    #[test]
    fn shared_agent_conflict_keeps_persona_sync_result_and_warns() {
        let home = std::env::temp_dir().join(format!("deck-agy-conflict-{}",uuid::Uuid::new_v4()));
        let cwd = home.join("project");
        fs::create_dir_all(&cwd).unwrap();
        let agents = home.join(".gemini/config/agents");
        fs::create_dir_all(&agents).unwrap();
        let user_file = agents.join(format!("koolo-deck-{:x}.md",md5::compute(b"alpha")));
        fs::write(&user_file,"user-owned").unwrap();
        let state = json!({"agentRoles":[{"role":"alpha","cwd":cwd},{"role":"beta","cwd":cwd}]});
        let result = prepare_role_persona_at(&home,"alpha",cwd.to_str().unwrap(),"alpha persona",&state,true).unwrap();
        assert_eq!(result["ok"],true);
        assert_eq!(result["sharedCwd"],true);
        assert!(result["agentsMdPath"].is_null());
        assert!(result.get("agyAgent").is_none());
        assert!(result["warning"].as_str().unwrap().contains("owned by the user"));
        assert!(fs::read_to_string(result["personaPath"].as_str().unwrap()).unwrap().contains("alpha persona"));
        assert_eq!(fs::read_to_string(&user_file).unwrap(),"user-owned");
        let _ = fs::remove_dir_all(home);
    }

}
