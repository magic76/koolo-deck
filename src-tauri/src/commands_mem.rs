use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryCreateArgs {
    scope: String,
    cwd: Option<String>,
    name: Option<String>,
    content: Option<String>,
    overwrite: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryMoveArgs {
    source_path: String,
    dest_scope: String,
    role_name: Option<String>,
    dry_run: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryAnalyzeArgs {
    cwds: Vec<String>,
    stale_days: Option<u64>,
    similarity_threshold: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryDeleteLineArgs {
    path: String,
    line_index: usize,
    expected_raw_line: String,
}

#[derive(Clone)]
struct MemoryFile {
    path: PathBuf,
    scope: &'static str,
    role: String,
}

#[derive(Clone)]
struct ParsedEntry {
    path: String,
    line_index: usize,
    raw_line: String,
    date: Option<String>,
    date_ms: Option<i64>,
    author: Option<String>,
    category: Option<String>,
    content: String,
    scope: &'static str,
    role: String,
}

#[derive(Deserialize)]
struct MemoryRoleViewArgs {
    role: String,
    cwd: String,
}

#[derive(Deserialize)]
struct WorkflowIdArg {
    id: String,
}

fn home_dir() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "no $HOME".to_string())
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn parse_args<T>(args: Value) -> Result<T, String>
where
    T: for<'de> Deserialize<'de>,
{
    serde_json::from_value(args).map_err(|error| format!("invalid args: {error}"))
}

fn mtime_ms(time: SystemTime) -> f64 {
    time.duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn now_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn normalize_path(path: &Path) -> PathBuf {
    let base = if path.is_absolute() {
        PathBuf::new()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"))
    };
    let mut out = base;
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(Path::new("/")),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn is_safe_memory_path(path: &Path) -> bool {
    let Ok(home) = home_dir() else {
        return false;
    };
    let norm = normalize_path(path);
    let user_claude_dir = normalize_path(&home.join(".claude"));
    let codex_memory_dir = normalize_path(&home.join(".codex/memories"));
    let Some(file_name) = norm.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let is_md = norm.extension().and_then(|ext| ext.to_str()) == Some("md");
    if norm.starts_with(&user_claude_dir) && is_md {
        return true;
    }
    if norm.starts_with(&codex_memory_dir) && is_md {
        return true;
    }
    let home_dir = normalize_path(&home);
    if (file_name == "AGENTS.md" || file_name == "CLAUDE.md") && norm.starts_with(&home_dir) {
        return true;
    }

    let mut previous = "";
    for component in norm.components() {
        let Component::Normal(part) = component else {
            continue;
        };
        let Some(current) = part.to_str() else {
            continue;
        };
        if previous == ".claude" && current == "memory" && is_md {
            return true;
        }
        previous = current;
    }
    false
}

fn expand_home(raw: &str) -> Result<PathBuf, String> {
    if raw == "~" {
        return home_dir();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return Ok(home_dir()?.join(rest));
    }
    Ok(PathBuf::from(raw))
}

fn safe_stem(raw: Option<&str>) -> String {
    let stem: String = raw
        .unwrap_or("memory")
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-')
        .collect();
    if stem.is_empty() {
        "memory".to_string()
    } else {
        stem
    }
}

fn safe_slug(raw: &str) -> String {
    let slug: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    if slug.is_empty() {
        "project".to_string()
    } else {
        slug
    }
}

fn role_stem(raw: Option<&str>) -> String {
    raw.unwrap_or("")
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-')
        .collect()
}

fn file_stem(path: &Path) -> String {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("")
        .to_string()
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_memory_date_ms(date: &str) -> Option<i64> {
    if date.len() != 16 {
        return None;
    }
    let year = date.get(0..4)?.parse::<i64>().ok()?;
    let month = date.get(5..7)?.parse::<i64>().ok()?;
    let day = date.get(8..10)?.parse::<i64>().ok()?;
    let hour = date.get(11..13)?.parse::<i64>().ok()?;
    let minute = date.get(14..16)?.parse::<i64>().ok()?;
    if date.get(4..5) != Some("-")
        || date.get(7..8) != Some("-")
        || date.get(10..11) != Some(" ")
        || date.get(13..14) != Some(":")
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some((days * 86_400 + hour * 3_600 + minute * 60) * 1_000)
}

fn parse_entry_line(
    path: &Path,
    line_index: usize,
    line: &str,
    scope: &'static str,
    role: &str,
) -> Option<ParsedEntry> {
    let trimmed = line.trim();
    let mut rest = trimmed.strip_prefix("- ")?.trim_start();
    let date = rest
        .get(0..16)
        .filter(|candidate| parse_memory_date_ms(candidate).is_some())
        .map(ToOwned::to_owned);
    if date.is_some() {
        rest = rest.get(16..)?.trim_start();
    }

    let author = rest
        .split_once(' ')
        .and_then(|(first, tail)| first.strip_prefix("by:").map(|value| (value, tail)))
        .map(|(value, tail)| {
            rest = tail.trim_start();
            value.to_string()
        });

    let category = if rest.starts_with('[') {
        rest.find(']').map(|end| {
            let value = rest[1..end].to_string();
            rest = rest[end + 1..].trim_start();
            value
        })
    } else {
        None
    };

    let content = rest.trim().to_string();
    if content.is_empty() {
        return None;
    }
    let date_ms = date.as_deref().and_then(parse_memory_date_ms);
    Some(ParsedEntry {
        path: path_string(path),
        line_index,
        raw_line: line.to_string(),
        date,
        date_ms,
        author,
        category,
        content,
        scope,
        role: role.to_string(),
    })
}

fn entry_json(entry: &ParsedEntry) -> Value {
    json!({
        "path": entry.path,
        "lineIndex": entry.line_index,
        "rawLine": entry.raw_line,
        "date": entry.date,
        "dateMs": entry.date_ms,
        "author": entry.author,
        "category": entry.category,
        "content": entry.content,
        "scope": entry.scope,
        "role": entry.role,
    })
}

fn shingle_text(content: &str) -> HashSet<String> {
    let normalized = content
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let chars: Vec<char> = normalized.chars().collect();
    if chars.len() < 3 {
        return HashSet::from([normalized]);
    }
    let mut out = HashSet::new();
    for window in chars.windows(3) {
        out.insert(window.iter().collect::<String>());
    }
    out
}

fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    let intersection = a.iter().filter(|item| b.contains(*item)).count();
    let union = a.len() + b.len() - intersection;
    if union == 0 {
        0.0
    } else {
        intersection as f64 / union as f64
    }
}

fn push_markdown_files(files: &mut Vec<MemoryFile>, dir: &Path, scope: &'static str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("md") {
            continue;
        }
        files.push(MemoryFile {
            role: file_stem(&path),
            path,
            scope,
        });
    }
}

fn collect_crew_memory_files(cwds: &[String]) -> Result<Vec<MemoryFile>, String> {
    let home = home_dir()?;
    let mut files = Vec::new();
    push_markdown_files(&mut files, &home.join(".claude/crew/shared"), "crew-shared");
    push_markdown_files(&mut files, &home.join(".claude/crew/roles"), "crew-role");

    let mut seen_cwds = HashSet::new();
    for raw in cwds {
        if raw.trim().is_empty() {
            continue;
        }
        let cwd = expand_home(raw)?;
        let cwd_key = path_string(&normalize_path(&cwd));
        if !seen_cwds.insert(cwd_key) {
            continue;
        }
        let agents = cwd.join("AGENTS.md");
        if agents.exists() {
            files.push(MemoryFile {
                path: agents,
                scope: "shared",
                role: "(shared)".to_string(),
            });
        }
        push_markdown_files(&mut files, &cwd.join(".claude/memory"), "role");
    }
    files.sort_by(|left, right| path_string(&left.path).cmp(&path_string(&right.path)));
    Ok(files)
}

fn memory_hits_value() -> Value {
    let Ok(home) = home_dir() else {
        return json!({});
    };
    let path = home.join(".koolo-deck/memory-hits.json");
    let Ok(raw) = fs::read_to_string(path) else {
        return json!({});
    };
    serde_json::from_str(&raw).unwrap_or_else(|_| json!({}))
}

fn update_source_memory_index(source: &Path) -> Result<(), String> {
    let Some(parent) = source.parent() else {
        return Ok(());
    };
    let index = parent.join("MEMORY.md");
    if !index.exists() {
        return Ok(());
    }
    let source_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if source_name.is_empty() {
        return Ok(());
    }
    let raw = fs::read_to_string(&index).map_err(|error| error.to_string())?;
    let kept = raw
        .lines()
        .filter(|line| !line.contains(source_name))
        .collect::<Vec<_>>()
        .join("\n");
    let next = if kept.is_empty() {
        String::new()
    } else {
        format!("{kept}\n")
    };
    fs::write(index, next).map_err(|error| error.to_string())
}

fn valid_workflow_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn memory_target_path(args: &MemoryCreateArgs) -> Result<PathBuf, String> {
    let home = home_dir()?;
    match args.scope.as_str() {
        "shared" => Ok(args
            .cwd
            .as_deref()
            .map(expand_home)
            .transpose()?
            .unwrap_or_else(|| home.join(".claude"))
            .join("AGENTS.md")),
        "role" => Ok(args
            .cwd
            .as_deref()
            .map(expand_home)
            .transpose()?
            .unwrap_or_else(|| home)
            .join(".claude/memory")
            .join(format!("{}.md", safe_stem(args.name.as_deref())))),
        "crew-shared" => {
            let parent_cwd = args
                .cwd
                .as_deref()
                .map(expand_home)
                .transpose()?
                .unwrap_or_else(|| home.clone());
            let slug = parent_cwd
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("project")
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        c
                    } else {
                        '-'
                    }
                })
                .collect::<String>();
            Ok(home.join(".claude/crew/shared").join(format!("{slug}.md")))
        }
        "crew-role" => Ok(home
            .join(".claude/crew/roles")
            .join(format!("{}.md", safe_stem(args.name.as_deref())))),
        _ => Err("scope must be shared, role, crew-shared, or crew-role".to_string()),
    }
}

fn default_workflows_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../app/claude-hooks/workflows")
}

#[tauri::command]
pub fn memory_create(args: Value) -> Result<Value, String> {
    let args: MemoryCreateArgs = parse_args(args)?;
    let path = memory_target_path(&args)?;
    if path.exists() && !args.overwrite.unwrap_or(true) {
        return Ok(json!({ "ok": false, "reason": "exists", "path": path_string(&path) }));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(&path, args.content.unwrap_or_default()).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path_string(&path) }))
}

#[tauri::command]
pub fn memory_analyze(args: Value) -> Result<Value, String> {
    let args: MemoryAnalyzeArgs = parse_args(args)?;
    let stale_days = args.stale_days.unwrap_or(90);
    let threshold = args.similarity_threshold.unwrap_or(0.7);
    let stale_cutoff = now_ms_i64().saturating_sub((stale_days as i64).saturating_mul(86_400_000));
    let files = collect_crew_memory_files(&args.cwds)?;

    let mut entries = Vec::new();
    for file in &files {
        let Ok(text) = fs::read_to_string(&file.path) else {
            continue;
        };
        for (line_index, line) in text.lines().enumerate() {
            if let Some(entry) =
                parse_entry_line(&file.path, line_index, line, file.scope, &file.role)
            {
                entries.push(entry);
            }
        }
    }

    let shingled = entries
        .iter()
        .map(|entry| (entry, shingle_text(&entry.content)))
        .collect::<Vec<_>>();
    let mut duplicates = Vec::new();
    for left_index in 0..shingled.len() {
        for right_index in (left_index + 1)..shingled.len() {
            let similarity = jaccard(&shingled[left_index].1, &shingled[right_index].1);
            if similarity >= threshold {
                duplicates.push(json!({
                    "a": entry_json(shingled[left_index].0),
                    "b": entry_json(shingled[right_index].0),
                    "similarity": similarity,
                }));
            }
        }
    }
    duplicates.sort_by(|left, right| {
        right["similarity"]
            .as_f64()
            .unwrap_or(0.0)
            .partial_cmp(&left["similarity"].as_f64().unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut stale = entries
        .iter()
        .filter_map(|entry| {
            let date_ms = entry.date_ms?;
            if date_ms >= stale_cutoff {
                return None;
            }
            let age_days = now_ms_i64().saturating_sub(date_ms) / 86_400_000;
            Some(json!({ "entry": entry_json(entry), "ageDays": age_days }))
        })
        .collect::<Vec<_>>();
    stale.sort_by(|left, right| {
        right["ageDays"]
            .as_i64()
            .unwrap_or(0)
            .cmp(&left["ageDays"].as_i64().unwrap_or(0))
    });

    let hits = memory_hits_value();
    let never_hit = files
        .iter()
        .filter(|file| {
            let path = path_string(&file.path);
            hits.get(&path)
                .and_then(|value| value.get("hits"))
                .and_then(Value::as_u64)
                .unwrap_or(0)
                == 0
        })
        .map(|file| json!({ "path": path_string(&file.path), "scope": file.scope, "role": file.role }))
        .collect::<Vec<_>>();
    let missing_author = entries
        .iter()
        .filter(|entry| entry.author.is_none())
        .count();

    Ok(json!({
        "ok": true,
        "scanned": entries.len(),
        "duplicates": duplicates,
        "stale": stale,
        "missingAuthor": missing_author,
        "neverHit": never_hit,
    }))
}

#[tauri::command]
pub fn memory_move_to_crew(args: Value) -> Result<Value, String> {
    let args: MemoryMoveArgs = parse_args(args)?;
    let source = expand_home(&args.source_path)?;
    if !is_safe_memory_path(&source) {
        return Ok(json!({ "ok": false, "error": "unsafe source path" }));
    }
    if !source.exists() {
        return Ok(json!({ "ok": false, "error": "source does not exist" }));
    }

    let home = home_dir()?;
    let dest_path = match args.dest_scope.as_str() {
        "crew-shared" => {
            let raw_slug = source
                .parent()
                .and_then(|parent| parent.file_name())
                .and_then(|name| name.to_str())
                .unwrap_or("project");
            home.join(".claude/crew/shared")
                .join(format!("{}.md", safe_slug(raw_slug)))
        }
        "crew-role" => {
            let role_name = role_stem(args.role_name.as_deref());
            if role_name.is_empty() {
                return Ok(json!({ "ok": false, "error": "roleName required for crew-role" }));
            }
            home.join(".claude/crew/roles")
                .join(format!("{role_name}.md"))
        }
        _ => {
            return Ok(json!({
                "ok": false,
                "error": "destScope must be crew-shared or crew-role"
            }))
        }
    };

    if !is_safe_memory_path(&dest_path) {
        return Ok(json!({ "ok": false, "error": "resolved destination failed safety check" }));
    }
    let dest = path_string(&dest_path);
    if args.dry_run.unwrap_or(false) {
        return Ok(json!({
            "ok": true,
            "sourcePath": args.source_path,
            "destPath": dest,
            "dryRun": true,
        }));
    }

    let body = fs::read_to_string(&source).map_err(|error| error.to_string())?;
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let next_body = if args.dest_scope == "crew-shared" {
        let promoted_at_ms = now_ms_i64();
        format!(
            "<!-- promoted from {} at {promoted_at_ms} -->\n\n{body}",
            path_string(&source)
        )
    } else {
        body
    };
    fs::write(&dest_path, next_body).map_err(|error| error.to_string())?;
    update_source_memory_index(&source)?;
    fs::remove_file(&source).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "sourcePath": args.source_path, "destPath": dest }))
}

#[tauri::command]
pub fn memory_delete_line(args: Value) -> Result<Value, String> {
    let args: MemoryDeleteLineArgs = parse_args(args)?;
    let path = expand_home(&args.path)?;
    if !is_safe_memory_path(&path) {
        return Ok(json!({ "ok": false, "error": "unsafe path" }));
    }
    let raw = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let mut lines: Vec<&str> = raw.lines().collect();
    let Some(actual) = lines.get(args.line_index) else {
        return Ok(json!({ "ok": false, "error": "line index out of range" }));
    };
    if *actual != args.expected_raw_line {
        return Ok(json!({ "ok": false, "error": "line mismatch", "actual": actual }));
    }
    lines.remove(args.line_index);
    let next = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    fs::write(path, next).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn memory_get_hits() -> Result<Value, String> {
    Ok(memory_hits_value())
}

#[tauri::command]
pub fn memory_role_view(args: Value) -> Result<Value, String> {
    log::info!(
        "[memory_role_view] raw args = {}",
        serde_json::to_string(&args).unwrap_or_default()
    );
    let parsed: MemoryRoleViewArgs = match parse_args(args.clone()) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("[memory_role_view] parse failed: {e}");
            return Ok(json!({ "ok": false, "error": format!("parse args: {e}"), "raw": args }));
        }
    };
    let role = parsed.role.trim().to_string();
    if role.is_empty() {
        return Ok(json!({ "ok": false, "error": "role is required" }));
    }
    let cwd = match expand_home(&parsed.cwd) {
        Ok(p) => p,
        Err(e) => return Ok(json!({ "ok": false, "error": format!("expand_home: {e}") })),
    };
    let cwd_str = cwd.display().to_string();
    if cwd_str.is_empty() {
        return Ok(json!({ "ok": false, "error": "cwd is required" }));
    }
    let home = home_dir()?;
    let crew_dir = home.join(".claude").join("crew");

    let read_file = |p: &Path| -> Value {
        if !p.exists() {
            return json!({ "exists": false, "content": "", "bytes": 0 });
        }
        match fs::read_to_string(p) {
            Ok(content) => json!({ "exists": true, "content": content, "bytes": content.len() }),
            Err(_) => json!({ "exists": false, "content": "", "bytes": 0 }),
        }
    };

    let project_shared = read_file(&cwd.join("AGENTS.md"));
    let role_private_path = cwd
        .join(".claude")
        .join("memory")
        .join(format!("{role}.md"));
    let role_private = read_file(&role_private_path);

    let crew_shared_dir = crew_dir.join("shared");
    let mut crew_shared_files: Vec<Value> = Vec::new();
    if crew_shared_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&crew_shared_dir) {
            let mut names: Vec<String> = entries
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|n| n.ends_with(".md"))
                .collect();
            names.sort();
            for name in names {
                let p = crew_shared_dir.join(&name);
                if let Ok(content) = fs::read_to_string(&p) {
                    crew_shared_files.push(json!({
                        "name": name,
                        "content": content,
                        "bytes": content.len(),
                    }));
                }
            }
        }
    }
    let crew_role_path = crew_dir.join("roles").join(format!("{role}.md"));
    let crew_role = read_file(&crew_role_path);

    let slug: String = cwd_str
        .chars()
        .map(|c| if c == '/' { '-' } else { c })
        .collect();
    let auto_mem_dir = home
        .join(".claude")
        .join("projects")
        .join(&slug)
        .join("memory");
    let auto_mem_index_path = auto_mem_dir.join("MEMORY.md");
    let auto_mem_index = read_file(&auto_mem_index_path);
    let mut auto_mem_files: Vec<Value> = Vec::new();
    if auto_mem_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&auto_mem_dir) {
            let mut names: Vec<String> = entries
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|n| n.ends_with(".md") && n != "MEMORY.md")
                .collect();
            names.sort();
            for name in names {
                let p = auto_mem_dir.join(&name);
                let bytes = match fs::metadata(&p) {
                    Ok(m) => m.len() as i64,
                    Err(_) => continue,
                };
                let mtime = match fs::metadata(&p).and_then(|m| m.modified()) {
                    Ok(t) => mtime_ms(t) as i64,
                    Err(_) => 0,
                };
                let head = fs::read_to_string(&p)
                    .unwrap_or_default()
                    .chars()
                    .take(2048)
                    .collect::<String>();
                let mut fm_name = String::new();
                let mut fm_desc = String::new();
                let mut fm_type = String::new();
                if head.starts_with("---\n") {
                    if let Some(end) = head.find("\n---") {
                        if end > 4 {
                            let fm = &head[4..end];
                            for line in fm.lines() {
                                if let Some(rest) = line.strip_prefix("name:") {
                                    fm_name = rest.trim().to_string();
                                } else if let Some(rest) = line.strip_prefix("description:") {
                                    fm_desc = rest.trim().to_string();
                                } else if let Some(rest) = line.strip_prefix("type:") {
                                    fm_type = rest.trim().to_string();
                                }
                            }
                        }
                    }
                }
                auto_mem_files.push(json!({
                    "name": name,
                    "bytes": bytes,
                    "mtime": mtime,
                    "fmName": fm_name,
                    "fmDescription": fm_desc,
                    "fmType": fm_type,
                }));
            }
        }
    }

    let global_claude_md = read_file(&home.join(".claude").join("CLAUDE.md"));
    let global_memory_md = read_file(&home.join(".claude").join("MEMORY.md"));
    let project_claude_md = read_file(&cwd.join("CLAUDE.md"));

    Ok(json!({
        "ok": true,
        "role": role,
        "cwd": cwd_str,
        "projectShared": { "path": path_string(&cwd.join("AGENTS.md")), "content": project_shared["content"], "exists": project_shared["exists"], "bytes": project_shared["bytes"] },
        "rolePrivate": { "path": path_string(&role_private_path), "content": role_private["content"], "exists": role_private["exists"], "bytes": role_private["bytes"] },
        "crewShared": { "dir": path_string(&crew_shared_dir), "files": crew_shared_files },
        "crewRole": { "path": path_string(&crew_role_path), "content": crew_role["content"], "exists": crew_role["exists"], "bytes": crew_role["bytes"] },
        "autoMemory": {
            "dir": path_string(&auto_mem_dir),
            "indexPath": path_string(&auto_mem_index_path),
            "indexContent": auto_mem_index["content"],
            "files": auto_mem_files,
        },
        "global": {
            "claudeMd": { "path": path_string(&home.join(".claude").join("CLAUDE.md")), "content": global_claude_md["content"], "exists": global_claude_md["exists"], "bytes": global_claude_md["bytes"] },
            "memoryMd": { "path": path_string(&home.join(".claude").join("MEMORY.md")), "content": global_memory_md["content"], "exists": global_memory_md["exists"], "bytes": global_memory_md["bytes"] },
        },
        "projectClaude": { "path": path_string(&cwd.join("CLAUDE.md")), "content": project_claude_md["content"], "exists": project_claude_md["exists"], "bytes": project_claude_md["bytes"] },
    }))
}

#[tauri::command]
pub fn workflows_load_default(args: Value) -> Result<Value, String> {
    let args: WorkflowIdArg = parse_args(args)?;
    if !valid_workflow_id(&args.id) {
        return Ok(json!({ "ok": false, "reason": "invalid id" }));
    }
    for extension in ["yml", "json"] {
        let path = default_workflows_dir().join(format!("{}.{}", args.id, extension));
        if path.exists() {
            return match fs::read_to_string(path) {
                Ok(content) => Ok(json!({ "ok": true, "content": content })),
                Err(error) => Ok(json!({ "ok": false, "reason": error.to_string() })),
            };
        }
    }
    Ok(json!({ "ok": false, "reason": "not found" }))
}

#[tauri::command]
pub fn workflows_load_all_defaults() -> Result<Value, String> {
    Ok(json!([]))
}
