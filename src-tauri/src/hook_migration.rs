//! A2: remove only Deck-owned legacy hook registrations. No hook is installed.
//! Explicit home argument makes migration and fixtures independent of real HOME.
use serde_json::{json, Value};
use std::{collections::BTreeSet, fs, io::{self, Write}, path::{Path, PathBuf}};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

const TARGETS: &[&str] = &[
    ".claude/settings.json", ".codex/config.toml", ".codex/hooks.json",
    ".gemini/config/hooks.json",
];
const PROJECT_TARGETS: &[&str] = &[
    ".claude/settings.json", ".claude/settings.local.json", ".codex/config.toml",
    ".codex/hooks.json", ".agents/hooks.json",
];
const SCRIPTS: &[&str] = &[
    "stop-track.js", "session-start-persona.js", "codex-permission-request.js",
    "crew-notch-codex-hook.py", "crew-notch-hook.py", "crew-notch-hook.sh",
];

fn words(command: &str) -> Option<Vec<String>> {
    let mut result = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    for c in command.chars() {
        match (quote, c) {
            (Some(q), c) if q == c => quote = None,
            (None, '\'' | '"') => quote = Some(c),
            (None, c) if c.is_whitespace() => {
                if !word.is_empty() { result.push(std::mem::take(&mut word)); }
            }
            // Do not attempt to interpret shell pipelines, substitutions,
            // escaped paths, or compound commands as Deck ownership.
            (_, '\n' | '\r' | '\0' | '\\' | '\x60') | (None, ';' | '|' | '&' | '<' | '>') => return None,
            _ => word.push(c),
        }
    }
    if quote.is_some() { return None; }
    if !word.is_empty() { result.push(word); }
    Some(result)
}

fn expand(raw: &str, home: &Path) -> PathBuf {
    for prefix in ["~/", "$HOME/", "${HOME}/"] {
        if let Some(rest) = raw.strip_prefix(prefix) { return home.join(rest); }
    }
    PathBuf::from(raw)
}

fn owned_command(command: &str, home: &Path, agy: bool) -> bool {
    let Some(w) = words(command) else { return false; };
    if w.len() < 2 { return false; }
    if agy {
        return w.len() == 2 && w[1] == "agy-hook"
            && expand(&w[0], home) == home.join(".koolo-deck/bin/crew");
    }
    let exe = Path::new(&w[0]).file_name().and_then(|s| s.to_str()).unwrap_or("");
    let path = expand(&w[1], home);
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else { return false; };
    if !SCRIPTS.contains(&name) { return false; }
    let managed = [".claude/hooks", ".codex/hooks", ".koolo-deck/hooks"]
        .iter().any(|dir| path == home.join(dir).join(name))
        || (name.starts_with("crew-notch-") &&
            [".claude", ".codex"].iter().any(|dir| path == home.join(dir).join(name)));
    if !managed { return false; }
    if name.ends_with(".js") { return exe == "node" && w.len() == 2; }
    if name.ends_with(".py") || name.ends_with(".sh") {
        return matches!(exe, "python" | "python3" | "sh" | "bash")
            && (w.len() == 2 || (w.len() == 3 &&
                matches!(w[2].as_str(), "Stop" | "SessionStart" | "UserPromptSubmit" |
                    "PreToolUse" | "PostToolUse" | "PermissionRequest" |
                    "stop" | "session_start" | "user_prompt_submit" | "pre_tool_use" | "post_tool_use")));
    }
    false
}

fn suspicious(command: &str) -> bool {
    SCRIPTS.iter().any(|name| command.contains(name)) || command.contains("agy-hook")
}

// Only remove commands from the event's hook array or an entry's nested
// hook array. Other event data and unrelated settings remain untouched.
fn clean_json_event(value: &mut Value, home: &Path, agy: bool) -> bool {
    match value {
        Value::Array(entries) => {
            let mut changed = false;
            entries.retain_mut(|entry| {
                if entry.get("command").and_then(Value::as_str)
                    .is_some_and(|s| owned_command(s, home, agy)) {
                    changed = true;
                    return false;
                }
                if let Some(hooks) = entry.get_mut("hooks") {
                    if clean_json_event(hooks, home, agy) {
                        changed = true;
                        if hooks.as_array().is_some_and(|a| a.is_empty()) { return false; }
                    }
                }
                true
            });
            changed
        }
        Value::Object(object) => object.get_mut("hooks")
            .is_some_and(|hooks| clean_json_event(hooks, home, agy)),
        _ => false,
    }
}

fn clean_json(raw: &str, home: &Path, agy: bool) -> Result<Option<String>, ()> {
    let mut value: Value = serde_json::from_str(raw).map_err(|_| ())?;
    let root = value.as_object_mut().ok_or(())?;
    let mut changed = false;
    if agy {
        // A similarly named user group must survive. Only remove confirmed
        // commands from the two events that Deck previously registered.
        if let Some(group) = root.get_mut("koolo-deck").and_then(Value::as_object_mut) {
            for event in ["SessionStart", "PreInvocation"] {
                if let Some(entries) = group.get_mut(event) {
                    if clean_json_event(entries, home, true) {
                        changed = true;
                        if entries.as_array().is_some_and(|a| a.is_empty()) { group.remove(event); }
                    }
                }
            }
            if changed && group.is_empty() { root.remove("koolo-deck"); }
        }
    } else if let Some(events) = root.get_mut("hooks").and_then(Value::as_object_mut) {
        events.retain(|_, event| {
            if !clean_json_event(event, home, false) { return true; }
            changed = true;
            !event.as_array().is_some_and(|a| a.is_empty())
        });
        if changed && events.is_empty() { root.remove("hooks"); }
    }
    if !changed { return Ok(None); }
    let out = serde_json::to_string_pretty(&value).map_err(|_| ())? + "\n";
    if serde_json::from_str::<Value>(&out).map_err(|_| ())? != value { return Err(()); }
    Ok(Some(out))
}

fn clean_toml_event(value: &mut toml::Value, home: &Path) -> bool {
    match value {
        toml::Value::Array(entries) => {
            let mut changed = false;
            entries.retain_mut(|entry| {
                if entry.get("command").and_then(toml::Value::as_str)
                    .is_some_and(|s| owned_command(s, home, false)) {
                    changed = true;
                    return false;
                }
                if clean_toml_event(entry, home) {
                    changed = true;
                    if entry.get("hooks").and_then(toml::Value::as_array)
                        .is_some_and(|a| a.is_empty()) { return false; }
                }
                true
            });
            changed
        }
        toml::Value::Table(table) => table.get_mut("hooks")
            .is_some_and(|hooks| clean_toml_event(hooks, home)),
        _ => false,
    }
}

// Only remove literal source ranges for the legacy table forms Deck wrote.
// Parse the complete original AND the proposed result and compare the latter
// with the existing semantic cleaner. Ambiguous or unsupported source
// layouts (e.g. inline hook arrays) are retained, never reserialized.
fn hook_table_header(line: &str) -> Option<(String, bool)> {
    let line = line.trim_start();
    let array = line.starts_with("[[");
    let (open, close) = if array { ("[[", "]]") } else { ("[", "]") };
    let rest = line.strip_prefix(open)?;
    let (body, tail) = rest.split_once(close)?;
    if !tail.trim_start().is_empty() && !tail.trim_start().starts_with('#') {
        return None;
    }
    let key = body.trim();
    if !key.split('.').all(|part| !part.is_empty() &&
        part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')) {
        return None;
    }
    Some((key.to_owned(), array))
}

struct TomlSection {
    key: String,
    array: bool,
    start: usize,
    end: usize,
    parent: Option<usize>,
    remove: bool,
}

fn strip_owned_toml_sections(raw: &str, home: &Path, expected: &toml::Value) -> Result<String, ()> {
    let mut sections = Vec::<TomlSection>::new();
    let mut offset = 0;
    // All table-like lines are boundaries, even ones we cannot interpret.
    // Semantic verification below prevents confusing a multiline string or
    // unsupported header with a real Deck table.
    let mut boundaries = Vec::new();
    for line in raw.split_inclusive('\n') {
        let text = line.trim_start();
        if text.starts_with('[') && text.contains(']') {
            boundaries.push((offset, hook_table_header(line)));
        }
        offset += line.len();
    }
    for (i, (start, header)) in boundaries.iter().enumerate() {
        let Some((key, array)) = header else { continue; };
        let parts: Vec<_> = key.split('.').collect();
        if parts.first() != Some(&"hooks") || parts.len() > 3 ||
            (parts.len() == 3 && parts[2] != "hooks") { continue; }
        let end = boundaries.get(i + 1).map(|(pos, _)| *pos).unwrap_or(raw.len());
        let chunk = &raw[*start..end];
        let mut last = *start;
        let mut cursor = *start;
        for line in chunk.split_inclusive('\n') {
            cursor += line.len();
            let trimmed = line.trim();
            // Preserve blank lines and comments following the entry, including
            // comments that introduce the next unrelated table.
            if !trimmed.is_empty() && !trimmed.starts_with('#') { last = cursor; }
        }
        let parsed: toml::Value = toml::from_str(chunk).map_err(|_| ())?;
        let mut item = &parsed;
        for part in &parts {
            if let Some(list) = item.as_array() { item = list.first().ok_or(())?; }
            item = item.get(*part).ok_or(())?;
        }
        if let Some(list) = item.as_array() { item = list.first().ok_or(())?; }
        let remove = *array && parts.len() >= 2 &&
            item.get("command").and_then(toml::Value::as_str)
                .is_some_and(|cmd| owned_command(cmd, home, false));
        let parent = if parts.len() == 3 {
            let parent_key = format!("hooks.{}", parts[1]);
            sections.iter().rposition(|section| section.key == parent_key)
        } else { None };
        sections.push(TomlSection {
            key: key.clone(), array: *array, start: *start, end: last, parent, remove,
        });
    }
    // A matcher parent with no surviving child hooks is itself removed by
    // the semantic cleaner. Keep it if even one user command survives.
    for i in 0..sections.len() {
        if sections[i].key.split('.').count() != 2 { continue; }
        let children: Vec<_> = sections.iter().filter(|s| s.parent == Some(i)).collect();
        if !children.is_empty() && children.iter().all(|s| s.remove) {
            sections[i].remove = true;
        }
    }
    if expected.get("hooks").is_none() {
        for section in &mut sections {
            if section.key == "hooks" && !section.array { section.remove = true; }
        }
    }
    let mut output = String::with_capacity(raw.len());
    let mut cursor = 0;
    for section in sections.iter().filter(|s| s.remove) {
        if section.start < cursor { return Err(()); }
        output.push_str(&raw[cursor..section.start]);
        cursor = section.end;
    }
    output.push_str(&raw[cursor..]);
    if toml::from_str::<toml::Value>(&output).map_err(|_| ())? != *expected {
        return Err(());
    }
    Ok(output)
}

fn clean_toml(raw: &str, home: &Path) -> Result<Option<String>, ()> {
    // Same TOML parser already linked by tauri-utils. Parse the entire file
    // before touching any bytes; retain typed values (including datetimes).
    let mut value: toml::Value = toml::from_str(raw).map_err(|_| ())?;
    let root = value.as_table_mut().ok_or(())?;
    let mut changed = false;
    if let Some(events) = root.get_mut("hooks").and_then(toml::Value::as_table_mut) {
        events.retain(|_, event| {
            if !clean_toml_event(event, home) { return true; }
            changed = true;
            !(event.as_array().is_some_and(|a| a.is_empty())
                || event.get("hooks").and_then(toml::Value::as_array).is_some_and(|a| a.is_empty()))
        });
        if changed && events.is_empty() { root.remove("hooks"); }
    }
    if !changed { return Ok(None); }
    Ok(Some(strip_owned_toml_sections(raw, home, &value)?))
}

fn clean(raw: &str, path: &Path, home: &Path) -> Result<Option<String>, ()> {
    if path.extension().and_then(|s| s.to_str()) == Some("toml") { clean_toml(raw, home) }
    else { clean_json(raw, home, path == home.join(".gemini/config/hooks.json")) }
}

// Refuse symlinks (including a parent directory) for any file we mutate.
fn safe_under(home: &Path, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(home) else { return false; };
    let mut cur = home.to_path_buf();
    for part in rel.components() {
        let std::path::Component::Normal(part) = part else { return false; };
        cur.push(part);
        match fs::symlink_metadata(&cur) {
            Ok(m) if m.file_type().is_symlink() => return false,
            Ok(_) => {},
            Err(e) if e.kind() == io::ErrorKind::NotFound => {},
            Err(_) => return false,
        }
    }
    true
}

fn private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

fn write_new(path: &Path, bytes: &[u8], permissions: fs::Permissions) -> io::Result<()> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut file = opts.open(path)?;
    file.write_all(bytes)?;
    file.set_permissions(permissions)?;
    file.sync_all()
}

fn atomic_replace(path: &Path, bytes: &[u8], old: Option<&[u8]>, perms: fs::Permissions) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| io::Error::other("no parent"))?;
    let tmp = parent.join(format!(".koolo-hook-migration-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        write_new(&tmp, bytes, perms)?;
        match old {
            Some(before) if fs::read(path)? != before => return Err(io::Error::other("concurrent change")),
            None if path.exists() => return Err(io::Error::other("concurrent creation")),
            _ => {}
        }
        fs::rename(&tmp, path)?;
        if fs::read(path)? != bytes { return Err(io::Error::other("verification failed")); }
        Ok(())
    })();
    if result.is_err() { let _ = fs::remove_file(&tmp); }
    result
}

fn backup(home: &Path, path: &Path, raw: &[u8], permissions: &fs::Permissions) -> io::Result<()> {
    let rel = path.strip_prefix(home).map_err(io::Error::other)?;
    let root = home.join(".koolo-deck/migrations/backup");
    let stamp = format!("{}-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default().as_millis(), uuid::Uuid::new_v4());
    let dest = root.join(stamp).join(rel);
    if !safe_under(home, &dest) { return Err(io::Error::other("unsafe backup path")); }
    private_dir(&root)?;
    let parent = dest.parent().ok_or_else(|| io::Error::other("no backup parent"))?;
    private_dir(parent)?;
    #[cfg(unix)]
    let permissions = fs::Permissions::from_mode(permissions.mode() & 0o700);
    #[cfg(not(unix))]
    let permissions = permissions.clone();
    write_new(&dest, raw, permissions)
}

fn migrate_file(home: &Path, path: &Path) -> Result<(), ()> {
    if !safe_under(home, path) { return Err(()); }
    let raw = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(()),
    };
    let text = std::str::from_utf8(&raw).map_err(|_| ())?;
    let Some(updated) = clean(text, path, home)? else { return Ok(()); };
    let perms = fs::metadata(path).map_err(|_| ())?.permissions();
    backup(home, path, &raw, &perms).map_err(|_| ())?;
    atomic_replace(path, updated.as_bytes(), Some(&raw), perms).map_err(|_| ())
}

fn project_paths(home: &Path) -> Result<(Vec<PathBuf>, Vec<PathBuf>), ()> {
    let state_path = home.join(".koolo-deck/state.json");
    let raw = match fs::read_to_string(state_path) {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((Vec::new(), Vec::new())),
        Err(_) => return Err(()),
    };
    let state: Value = serde_json::from_str(&raw).map_err(|_| ())?;
    if !state.is_object() { return Err(()); }
    let mut paths = BTreeSet::new();
    let mut skipped = BTreeSet::new();
    if let Some(roles) = state.get("agentRoles") {
        for role in roles.as_array().ok_or(())? {
            let Some(cwd) = role.get("cwd").and_then(Value::as_str) else { continue; };
            if cwd.trim().is_empty() { continue; }
            let cwd = expand(cwd, home);
            if !cwd.is_absolute() || !cwd.is_dir() {
                skipped.insert(cwd);
                continue;
            }
            for name in PROJECT_TARGETS { paths.insert(cwd.join(name)); }
        }
    }
    Ok((paths.into_iter().collect(), skipped.into_iter().collect()))
}

fn reference_names(value: &Value, path: &str, warnings: &mut BTreeSet<String>) {
    match value {
        Value::Object(obj) => {
            for (key, val) in obj {
                if key == "command" {
                    if val.as_str().is_some_and(suspicious) { warnings.insert(path.to_string()); }
                } else {
                    reference_names(val, &format!("{path}.{key}"), warnings);
                }
            }
        }
        Value::Array(list) => for item in list { reference_names(item, path, warnings); },
        _ => {},
    }
}

fn warnings_for(path: &Path, raw: &str) -> Result<Vec<String>, ()> {
    let value: Value = if path.extension().and_then(|s| s.to_str()) == Some("toml") {
        let t: toml::Value = toml::from_str(raw).map_err(|_| ())?;
        serde_json::to_value(t).map_err(|_| ())?
    } else { serde_json::from_str(raw).map_err(|_| ())? };
    let mut names = BTreeSet::new();
    if let Some(hooks) = value.get("hooks") { reference_names(hooks, "hooks", &mut names); }
    if let Some(hooks) = value.get("koolo-deck") { reference_names(hooks, "koolo-deck", &mut names); }
    // Only the file and event/entry names, never command/config contents.
    Ok(names.into_iter().map(|name| format!("{}: {name} (legacy hook reference; review manually)", path.display())).collect())
}

pub(crate) fn diagnostics(home: &Path) -> Vec<String> {
    let mut paths: Vec<_> = TARGETS.iter().map(|s| home.join(s)).collect();
    let mut result = Vec::new();
    match project_paths(home) {
        Ok((projects, skipped)) => {
            paths.extend(projects);
            result.extend(skipped.iter().map(|cwd| format!("{}: legacy hook check skipped (invalid cwd)", cwd.display())));
        }
        Err(()) => result.push("Legacy hook check: some role workspaces could not be inspected".into()),
    }
    for path in paths {
        match fs::read_to_string(&path) {
            Ok(raw) => match warnings_for(&path, &raw) {
                Ok(w) => result.extend(w),
                Err(()) => result.push(format!("{}: legacy hook check could not parse file", path.display())),
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => {},
            Err(_) => result.push(format!("{}: legacy hook check could not read file", path.display())),
        }
    }
    result
}

fn script_owned(name: &str, content: &str) -> bool {
    match name {
        "stop-track.js" => content.contains("CREW_DECK_SESSION_ID")
            && (content.contains("agent_stopped") || content.contains("18317")),
        "session-start-persona.js" => content.contains("Crew Deck")
            && content.contains("CREW_DECK_SESSION_ID") && content.contains("18317"),
        "codex-permission-request.js" => content.contains("Retired Deck-specific permission hook"),
        _ => content.contains("CrewNotch") && content.contains("18317"),
    }
}

fn cleanup_scripts(home: &Path) -> Result<(), ()> {
    let mut configs: Vec<_> = TARGETS.iter().map(|s| home.join(s)).collect();
    let (projects, _) = project_paths(home)?;
    configs.extend(projects);
    // Role-specific Claude settings are another possible source of references.
    let role_dir = home.join(".claude/role-configs");
    match fs::read_dir(role_dir) {
        Ok(entries) => for entry in entries {
            let path = entry.map_err(|_| ())?.path();
            if path.extension().and_then(|s| s.to_str()) == Some("json") { configs.push(path); }
        },
        Err(e) if e.kind() == io::ErrorKind::NotFound => {},
        Err(_) => return Err(()),
    }
    let mut referenced = BTreeSet::new();
    for path in configs {
        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Err(()),
        };
        // Refuse script deletion if a configuration cannot be parsed or
        // mentions its filename anywhere, even outside recognized hook shapes.
        clean(&raw, &path, home)?;
        for name in SCRIPTS { if raw.contains(name) { referenced.insert(*name); } }
    }
    let mut failed = false;
    for dir in [".claude/hooks", ".codex/hooks", ".claude", ".codex", ".koolo-deck/hooks"] {
        for name in SCRIPTS {
            if referenced.contains(name) || (matches!(dir, ".claude" | ".codex") && !name.starts_with("crew-notch-")) { continue; }
            let path = home.join(dir).join(name);
            if !safe_under(home, &path) { failed = true; continue; }
            let raw = match fs::read(&path) {
                Ok(b) => b,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => { failed = true; continue; },
            };
            if !std::str::from_utf8(&raw).is_ok_and(|s| script_owned(name, s)) {
                // Unknown file ownership: deliberately retain.
                log::warn!("[hook migration] retained unverified script {}", path.display());
                continue;
            }
            let result = (|| -> io::Result<()> {
                let perms = fs::metadata(&path)?.permissions();
                backup(home, &path, &raw, &perms)?;
                if fs::read(&path)? != raw { return Err(io::Error::other("concurrent change")); }
                fs::remove_file(&path)
            })();
            if result.is_err() { failed = true; }
        }
    }
    if failed { Err(()) } else { Ok(()) }
}

pub(crate) fn migrate(home: &Path) {
    let mut status = serde_json::Map::new();
    let mut all_ok = true;
    for name in TARGETS {
        let path = home.join(name);
        let ok = migrate_file(home, &path).is_ok();
        all_ok &= ok;
        status.insert((*name).into(), json!(if ok { "done" } else { "retry" }));
        if !ok { log::warn!("[hook migration] retained {name}; retry next startup"); }
    }
    let scripts_ok = all_ok && cleanup_scripts(home).is_ok();
    status.insert("scripts".into(), json!(if scripts_ok { "done" } else { "retry" }));
    for warning in diagnostics(home) { log::warn!("[hook migration] {warning}"); }
    let path = home.join(".koolo-deck/migrations/hook-removal.json");
    let skipped = project_paths(home).map(|(_, skipped)| skipped).unwrap_or_default();
    let updated = serde_json::to_vec_pretty(&json!({"version": 1, "files": status, "skippedCwds": skipped})).unwrap_or_default();
    let result = (|| -> io::Result<()> {
        if !safe_under(home, &path) { return Err(io::Error::other("unsafe journal path")); }
        private_dir(path.parent().unwrap())?;
        let old = match fs::read(&path) {
            Ok(b) => Some(b),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        if old.as_deref() == Some(updated.as_slice()) { return Ok(()); }
        #[cfg(unix)]
        let perms = fs::Permissions::from_mode(0o600);
        #[cfg(not(unix))]
        let perms = fs::metadata(path.parent().unwrap())?.permissions();
        atomic_replace(&path, &updated, old.as_deref(), perms)
    })();
    if result.is_err() { log::warn!("[hook migration] could not write migration status"); }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Home(PathBuf);
    impl Home {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("deck-a2-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn put(&self, rel: &str, raw: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, raw).unwrap();
            p
        }
    }
    impl Drop for Home { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
    fn command(cmd: &str) -> Value { json!({"type":"command","command":cmd}) }

    #[test]
    fn claude_mixed_entries_and_user_same_name() {
        let h = Home::new();
        let original = json!({"hooks":{
            "Stop":[{"hooks":[command("node ~/.claude/hooks/stop-track.js"),command("node /custom/stop-track.js")]}],
            "SessionStart":[{"hooks":[command("node '$HOME/.claude/hooks/session-start-persona.js'")]}],
            "PreToolUse":[{"hooks":[command("echo hi")]}]
        },"statusLine":{"command":"node my-status"},"model":"test","permissions":{"allow":["Read"]},"mcpServers":{"other":{}}});
        let raw = original.to_string();
        let cleaned: Value = serde_json::from_str(&clean_json(&raw,&h.0,false).unwrap().unwrap()).unwrap();
        assert_eq!(cleaned["hooks"]["Stop"][0]["hooks"],json!([command("node /custom/stop-track.js")]));
        assert!(cleaned["hooks"].get("SessionStart").is_none());
        for k in ["statusLine","model","permissions","mcpServers"] { assert_eq!(cleaned[k],original[k]); }
        assert_eq!(cleaned["hooks"]["PreToolUse"],original["hooks"]["PreToolUse"]);
        assert!(clean_json(&cleaned.to_string(),&h.0,false).unwrap().is_none());
    }

    #[test]
    fn codex_toml_and_json_keep_mixed_and_unrelated_settings() {
        let h = Home::new();
        let raw = r#"model = "test"
sandbox_mode = "read-only"
[mcp_servers.other]
command = "my-mcp"
[[hooks.Stop]]
matcher = "*"
[[hooks.Stop.hooks]]
command = "node ~/.codex/hooks/stop-track.js"
[[hooks.Stop.hooks]]
command = "node /user/stop-track.js"
[[hooks.SessionStart]]
command = "node ~/.codex/hooks/session-start-persona.js"
"#;
        let cleaned = clean_toml(raw,&h.0).unwrap().unwrap();
        let v: toml::Value = toml::from_str(&cleaned).unwrap();
        assert_eq!(v["model"].as_str(),Some("test"));
        assert_eq!(v["sandbox_mode"].as_str(),Some("read-only"));
        assert_eq!(v["mcp_servers"]["other"]["command"].as_str(),Some("my-mcp"));
        assert_eq!(v["hooks"]["Stop"][0]["hooks"].as_array().unwrap().len(),1);
        assert!(v["hooks"].get("SessionStart").is_none());
        assert!(clean_toml(&cleaned,&h.0).unwrap().is_none());
        let raw = json!({"hooks":{"Stop":[{"hooks":[command("node ~/.codex/hooks/stop-track.js"),command("node /other/stop-track.js")]}]}});
        let v: Value = serde_json::from_str(&clean_json(&raw.to_string(),&h.0,false).unwrap().unwrap()).unwrap();
        assert_eq!(v["hooks"]["Stop"][0]["hooks"],json!([command("node /other/stop-track.js")]));
    }

    #[test]
    fn gemini_only_confirmed_group() {
        let h = Home::new();
        let raw = json!({"koolo-deck":{"SessionStart":[command("\"~/.koolo-deck/bin/crew\" agy-hook")],
            "PreInvocation":[command("~/.koolo-deck/bin/crew agy-hook")]},
            "mine":{"SessionStart":[command("echo mine")]}});
        let v: Value = serde_json::from_str(&clean_json(&raw.to_string(),&h.0,true).unwrap().unwrap()).unwrap();
        assert!(v.get("koolo-deck").is_none());
        assert_eq!(v["mine"],raw["mine"]);
        let mine = json!({"koolo-deck":{"SessionStart":[command("/other/crew agy-hook")]}});
        assert!(clean_json(&mine.to_string(),&h.0,true).unwrap().is_none());
    }

    #[test]
    fn bad_config_no_overwrite_and_idempotent_backup_permissions() {
        let h = Home::new();
        let bad = h.put(".codex/config.toml","[broken");
        let bad_json = h.put(".codex/hooks.json","{broken");
        let good = h.put(".claude/settings.json",&json!({"hooks":{"Stop":[{"hooks":[command("node ~/.claude/hooks/stop-track.js")]}]},"model":"test"}).to_string());
        #[cfg(unix)] fs::set_permissions(&good,fs::Permissions::from_mode(0o640)).unwrap();
        let before = fs::read(&good).unwrap();
        migrate(&h.0);
        assert_eq!(fs::read_to_string(bad).unwrap(),"[broken");
        assert_eq!(fs::read_to_string(bad_json).unwrap(),"{broken");
        let backups = h.0.join(".koolo-deck/migrations/backup");
        let first: Vec<_> = fs::read_dir(&backups).unwrap().map(|e|e.unwrap().path()).collect();
        assert_eq!(first.len(),1);
        let saved = first[0].join(".claude/settings.json");
        assert_eq!(fs::read(&saved).unwrap(),before);
        #[cfg(unix)] {
            assert_eq!(fs::metadata(&saved).unwrap().permissions().mode() & 0o777,0o600);
            assert_eq!(fs::metadata(&good).unwrap().permissions().mode() & 0o777,0o640);
        }
        let cleaned = fs::read(&good).unwrap();
        migrate(&h.0);
        assert_eq!(fs::read(&good).unwrap(),cleaned);
        assert_eq!(fs::read_dir(&backups).unwrap().count(),1);
    }

    #[test]
    fn known_project_reference_retains_script_and_diagnostics_does_not_modify() {
        let h = Home::new();
        let script = h.put(".claude/hooks/session-start-persona.js","// Crew Deck CREW_DECK_SESSION_ID 18317");
        let project = h.0.join("project");
        let file = h.put("project/.claude/settings.local.json",&json!({"hooks":{"SessionStart":[{"hooks":[command("node ~/.claude/hooks/session-start-persona.js")]}]}}).to_string());
        h.put(".koolo-deck/state.json",&json!({"agentRoles":[{"role":"a","cwd":project}]}).to_string());
        let before = fs::read(&file).unwrap();
        migrate(&h.0);
        assert!(script.exists());
        assert_eq!(fs::read(&file).unwrap(),before);
        assert!(diagnostics(&h.0).iter().any(|s|s.contains("SessionStart")));
        fs::remove_file(&file).unwrap();
        migrate(&h.0);
        assert!(!script.exists());
    }
    #[test]
    fn toml_removes_only_owned_source_bytes_and_noop_never_backs_up() {
        let h = Home::new();
        let prefix = "# user heading\r\nmodel = 'test' # preserve quoting\r\n\r\n";
        let owned = "[[hooks.Stop]]\r\ncommand = \"node ~/.codex/hooks/stop-track.js\"\r\ntimeout = 5\r\n";
        let suffix = "\r\n# user hook comment\r\n[[hooks.Stop]]\r\ncommand = 'node /custom/stop-track.js'\r\n\r\n# MCP comment\r\n[mcp_servers.other]\r\ncommand = 'mine'\r\n";
        let raw = format!("{prefix}{owned}{suffix}");
        let expected = format!("{prefix}{suffix}");
        assert_eq!(clean_toml(&raw, &h.0).unwrap(), Some(expected.clone()));
        let file = h.put(".codex/config.toml", &expected);
        migrate(&h.0);
        assert_eq!(fs::read(&file).unwrap(), expected.as_bytes());
        assert!(!h.0.join(".koolo-deck/migrations/backup").exists());
        fs::write(&file, &raw).unwrap();
        migrate(&h.0);
        assert_eq!(fs::read(&file).unwrap(), expected.as_bytes());
        let backup = h.0.join(".koolo-deck/migrations/backup");
        assert_eq!(fs::read_dir(&backup).unwrap().count(), 1);
        migrate(&h.0);
        assert_eq!(fs::read_dir(&backup).unwrap().count(), 1);
    }

    #[test]
    fn nested_toml_keeps_user_command_and_comments_byte_identical() {
        let h = Home::new();
        let prefix = "# settings\nmodel = 'test'\n\n[[hooks.Stop]]\nmatcher = '*'\n\n";
        let owned = "[[hooks.Stop.hooks]]\ncommand = 'node ~/.codex/hooks/stop-track.js'\n";
        let suffix = "\n# keep this comment\n[[hooks.Stop.hooks]]\ncommand = 'echo user'\n\n";
        assert_eq!(clean_toml(&format!("{prefix}{owned}{suffix}"), &h.0).unwrap(),
            Some(format!("{prefix}{suffix}")));
    }

    #[test]
    fn invalid_role_cwds_are_skipped_without_hiding_valid_project_or_blocking_cleanup() {
        let h = Home::new();
        let project = h.0.join("valid");
        let missing = h.0.join("missing");
        let not_dir = h.put("not-dir", "file");
        let hook = h.put("valid/.claude/settings.json", &json!({"hooks":{"Stop":[{"hooks":[command("node ~/.claude/hooks/stop-track.js")]}]}}).to_string());
        let retained = h.put(".claude/hooks/stop-track.js","// CREW_DECK_SESSION_ID agent_stopped");
        let removable = h.put(".claude/hooks/session-start-persona.js","// Crew Deck CREW_DECK_SESSION_ID 18317");
        h.put(".koolo-deck/state.json", &json!({"agentRoles":[
            {"role":"missing","cwd":missing},{"role":"file","cwd":not_dir},{"role":"valid","cwd":project}
        ]}).to_string());
        let (paths, skipped) = project_paths(&h.0).unwrap();
        assert!(paths.contains(&hook));
        assert_eq!(skipped.len(), 2);
        migrate(&h.0);
        assert!(retained.exists());
        assert!(!removable.exists());
        let warnings = diagnostics(&h.0);
        assert!(warnings.iter().any(|w| w.contains("hooks.Stop")));
        assert_eq!(warnings.iter().filter(|w| w.contains("skipped (invalid cwd)")).count(), 2);
        let journal: Value = serde_json::from_str(&fs::read_to_string(h.0.join(".koolo-deck/migrations/hook-removal.json")).unwrap()).unwrap();
        assert_eq!(journal["files"]["scripts"], "done");
        assert_eq!(journal["skippedCwds"].as_array().unwrap().len(), 2);
    }

}
