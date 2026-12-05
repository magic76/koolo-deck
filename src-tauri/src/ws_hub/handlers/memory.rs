// Memory handlers — replaces pty-server/handlers/memory.ts.
//
// remember: append entry to scope-routed file (role/private, shared/AGENTS.md,
//   crew-shared, crew-role). Format: `- YYYY-MM-DD HH:MM by:<role> [category] content`
// recall: read AGENTS.md + private role .md + crew shared/roles + auto-memory
//   dir, apply keyword line filter, return joined sections.
//
// Scope routing (mirrors TS):
//   role       → <privateCwd>/.claude/memory/<role>.md
//   shared     → <sharedCwd>/AGENTS.md
//   crew-shared → ~/.claude/crew/shared/<projectSlug>.md
//   crew-role   → ~/.claude/crew/roles/<role>.md

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Value};

use crate::ws_hub::memory_search::{search_auto_memory, search_cross, ScoredEntry};
use crate::ws_hub::session::SessionStore;

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn expand_tilde(p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~/") {
        home().join(rest)
    } else if p == "~" {
        home()
    } else {
        PathBuf::from(p)
    }
}

fn project_slug(cwd: &str) -> String {
    let base = std::path::Path::new(cwd)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("project");
    base.to_string()
}

// Claude Code auto-memory slug: replace BOTH slashes AND dots with dashes.
fn auto_mem_slug(cwd: &str) -> String {
    cwd.replace(['/', '.'], "-")
}

fn read_or_empty(path: &PathBuf) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

fn now_date_time_minute() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let date = days_to_date_key((secs / 86400) as i64);
    let minutes_of_day = (secs / 60) % (24 * 60);
    format!(
        "{date} {:02}:{:02}",
        minutes_of_day / 60,
        minutes_of_day % 60
    )
}

fn days_to_date_key(days: i64) -> String {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn record_hit(path: &PathBuf, role: &str) {
    let hits_path = home().join(".koolo-deck/memory-hits.json");
    let mut root = fs::read_to_string(&hits_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    let key = path.display().to_string();
    let now = format!("{}:00.000Z", now_date_time_minute().replace(' ', "T"));
    let entry = root
        .entry(key)
        .or_insert_with(|| json!({ "hits": 0, "lastHit": now, "roles": [] }));
    let hits = entry.get("hits").and_then(Value::as_u64).unwrap_or(0) + 1;
    let mut roles = entry
        .get("roles")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !roles.iter().any(|value| value.as_str() == Some(role)) {
        roles.push(json!(role));
    }
    *entry = json!({ "hits": hits, "lastHit": now, "roles": roles });
    if let Some(parent) = hits_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(hits_path, Value::Object(root).to_string());
}

fn filter_keyword(text: &str, keyword: &str) -> String {
    if keyword.is_empty() {
        return text.to_string();
    }
    let kw = keyword.to_lowercase();
    text.lines()
        .filter(|line| line.to_lowercase().contains(&kw))
        .collect::<Vec<_>>()
        .join("\n")
}

fn header_for(scope: &str, role: &str, slug: &str) -> String {
    match scope {
        "shared" => "# Project memory (shared)\n\nAppended automatically via the `remember` MCP tool. Edit manually to curate.\n\n".into(),
        "role" => format!("# {role} memory\n\nAppended automatically via the `remember` MCP tool by the {role} agent. Survives across sessions.\n\n"),
        "crew-shared" => format!("# {slug} — cross-project shared memory\n\nDecisions, conventions, and gotchas from the {slug} project. Loaded by every agent's `recall()` so this knowledge carries across projects.\n\n"),
        _ => format!("# {role} — Crew cross-project role memory\n\nThis role's own accumulated know-how across every project it works on. Loaded whenever {role} calls `recall()`, regardless of cwd.\n\n"),
    }
}

pub async fn handle(
    type_: &str,
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    if type_ == "memory_audit" {
        return handle_memory_audit().await;
    }

    let caller_role = resolve_caller_role(caller_session, store).await?;
    if caller_role.is_empty() {
        // A blank terminal (no role) still sees the crew tools, and the
        // tool description tells every agent to load its persona first.
        // There is nothing to load, which is not a failure.
        if type_ == "recall" {
            return Ok(json!({
                "role": Value::Null,
                "content": "This terminal has no crew role, so there is no persona to load. Carry on as plain Claude Code. To get role memory, spawn a role from the sidebar instead of a blank terminal.",
            }));
        }
        return Err("caller has no role assigned — set a role first".into());
    }

    if type_ == "remember" {
        handle_remember(params, &caller_role, caller_session, store).await
    } else if type_ == "recall" {
        handle_recall(params, &caller_role, caller_session, store).await
    } else {
        Err(format!("memory: unknown type {type_}"))
    }
}

async fn resolve_caller_role(caller_session: &str, store: &SessionStore) -> Result<String, String> {
    if caller_session.is_empty() {
        return Ok(String::new());
    }
    let rec = store.find(caller_session).await;
    Ok(match rec {
        Some(r) => r.role.lock().await.clone(),
        None => String::new(),
    })
}

async fn handle_remember(
    params: &Value,
    caller_role: &str,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let content = params
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if content.is_empty() {
        return Err("content is required".into());
    }
    let category = params
        .get("category")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let raw_scope = params
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("role");
    let scope = match raw_scope {
        "shared" => "shared",
        "crew-shared" => "crew-shared",
        "crew-role" => "crew-role",
        _ => "role",
    };

    let (private_cwd, shared_cwd) = resolve_cwds(caller_session, store).await;
    let crew_shared_dir = home().join(".claude/crew/shared");
    let crew_roles_dir = home().join(".claude/crew/roles");
    let crew_shared_slug = project_slug(&shared_cwd.display().to_string());

    let file = match scope {
        "shared" => PathBuf::from(&shared_cwd).join("AGENTS.md"),
        "role" => PathBuf::from(&private_cwd)
            .join(".claude/memory")
            .join(format!("{caller_role}.md")),
        "crew-shared" => crew_shared_dir.join(format!("{crew_shared_slug}.md")),
        _ => crew_roles_dir.join(format!("{caller_role}.md")),
    };

    if let Some(parent) = file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if !file.exists() {
        let header = header_for(scope, caller_role, &crew_shared_slug);
        fs::write(&file, header).map_err(|e| format!("failed to write memory: {e}"))?;
    }

    let tag = if category.is_empty() {
        String::new()
    } else {
        format!("[{category}] ")
    };
    let ts = now_date_time_minute();
    let by_tag = format!("by:{caller_role} ");
    let entry = format!("- {ts} {by_tag}{tag}{content}\n");

    let mut f = fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .map_err(|e| format!("failed to open memory: {e}"))?;
    f.write_all(entry.as_bytes())
        .map_err(|e| format!("failed to write memory: {e}"))?;

    Ok(
        json!({ "ok": true, "file": file.display().to_string(), "scope": scope, "role": caller_role }),
    )
}

/// How much of one memory file a persona may carry, and how much in total.
///
/// One runaway file must not be able to blow up every session: this project's
/// own notes grew to 185KB, and `load_my_persona` (recall with no query) takes
/// the whole memory directory. Truncation names the file so the agent can ask
/// for it by name instead of silently losing it.
const MAX_SECTION_BYTES: usize = 32 * 1024;
const MAX_TOTAL_BYTES: usize = 64 * 1024;

/// Query hits in the caller's own project, measured 2026-10-15 on its ~84
/// entries: the right answer scored 8.5–24 for 5 of 5 real questions, while
/// unrelated files scored 2–7.5. Below the first a hit is dropped, between the
/// two it is an index line, above the second the top hit is returned whole.
const LOCAL_MIN_SCORE: f64 = 5.0;
const LOCAL_BODY_MIN_SCORE: f64 = 8.0;

/// A query's one full body. Every file in this project's memory fits except
/// the one 365KB project log, which would otherwise take a 32KB slice of
/// every query that touches it.
const QUERY_BODY_MAX_BYTES: usize = 12 * 1024;

fn clip_for_query(body: String, query: &str, path: &Path) -> String {
    if query.is_empty() || body.len() <= QUERY_BODY_MAX_BYTES {
        return body;
    }
    let mut cut = QUERY_BODY_MAX_BYTES;
    while cut > 0 && !body.is_char_boundary(cut) {
        cut -= 1;
    }
    let mut out = body[..cut].to_string();
    out.push_str(&format!(
        "\n\n[cut at {}KB of {}KB for a query — open {} for the rest]",
        QUERY_BODY_MAX_BYTES / 1024,
        body.len() / 1024,
        path.display()
    ));
    out
}

fn push_section(
    sections: &mut Vec<String>,
    used: &mut usize,
    omitted: &mut Vec<String>,
    header: String,
    body: String,
) {
    if *used >= MAX_TOTAL_BYTES {
        omitted.push(header);
        return;
    }
    let mut body = body;
    if body.len() > MAX_SECTION_BYTES {
        let mut cut = MAX_SECTION_BYTES;
        while cut > 0 && !body.is_char_boundary(cut) {
            cut -= 1;
        }
        body.truncate(cut);
        body.push_str(&format!(
            "\n\n[truncated at {}KB — read the rest with `crew recall --keyword=<term>`, or open the file]",
            MAX_SECTION_BYTES / 1024
        ));
    }
    *used += body.len();
    sections.push(format!("{header}\n{body}"));
}

async fn handle_recall(
    params: &Value,
    caller_role: &str,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let keyword = params
        .get("keyword")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let query = params
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let top_k = params
        .get("topK")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 20) as usize;
    let (private_cwd, shared_cwd) = resolve_cwds(caller_session, store).await;
    // A query is a lookup mid-task. The handover, AGENTS.md and role/crew
    // files were already loaded with the persona at boot; repeating them on
    // every query cost ~40KB each time. Their lines are searched instead.
    let boot = query.is_empty();

    let mut sections: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut omitted: Vec<String> = Vec::new();

    // Handover note
    let handover_path = home()
        .join(".koolo-deck/handover")
        .join(format!("{caller_role}.md"));
    let handover = read_or_empty(&handover_path);
    if boot && !handover.is_empty() {
        record_hit(&handover_path, caller_role);
        push_section(
            &mut sections,
            &mut used,
            &mut omitted,
            format!(
                "=== HANDOVER from previous session (read then delete {} when absorbed) ===",
                handover_path.display()
            ),
            filter_keyword(&handover, &keyword),
        );
    }

    // AGENTS.md (shared)
    let shared_path = PathBuf::from(&shared_cwd).join("AGENTS.md");
    let shared = read_or_empty(&shared_path);
    if boot && !shared.is_empty() {
        record_hit(&shared_path, caller_role);
        push_section(
            &mut sections,
            &mut used,
            &mut omitted,
            "=== AGENTS.md (shared) ===".to_string(),
            filter_keyword(&shared, &keyword),
        );
    }

    // Private role memory
    let priv_path = PathBuf::from(&private_cwd)
        .join(".claude/memory")
        .join(format!("{caller_role}.md"));
    let priv_mem = read_or_empty(&priv_path);
    if boot && !priv_mem.is_empty() {
        record_hit(&priv_path, caller_role);
        push_section(
            &mut sections,
            &mut used,
            &mut omitted,
            format!("=== .claude/memory/{caller_role}.md (private) ==="),
            filter_keyword(&priv_mem, &keyword),
        );
    }

    // Crew shared
    let crew_shared_dir = home().join(".claude/crew/shared");
    if boot && crew_shared_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&crew_shared_dir) {
            let mut names: Vec<_> = entries
                .filter_map(|e| e.ok())
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.ends_with(".md"))
                .collect();
            names.sort();
            for name in names {
                let fp = crew_shared_dir.join(&name);
                let body = read_or_empty(&fp);
                if !body.is_empty() {
                    record_hit(&fp, caller_role);
                    push_section(
                        &mut sections,
                        &mut used,
                        &mut omitted,
                        format!("=== ~/.claude/crew/shared/{name} (crew cross-project shared) ==="),
                        filter_keyword(&body, &keyword),
                    );
                }
            }
        }
    }

    // Crew role
    let crew_role_path = home()
        .join(".claude/crew/roles")
        .join(format!("{caller_role}.md"));
    let crew_role = read_or_empty(&crew_role_path);
    if boot && !crew_role.is_empty() {
        record_hit(&crew_role_path, caller_role);
        push_section(
            &mut sections,
            &mut used,
            &mut omitted,
            format!("=== ~/.claude/crew/roles/{caller_role}.md (crew cross-project role) ==="),
            filter_keyword(&crew_role, &keyword),
        );
    }

    // Auto-memory dir (Claude Code's own memory)
    let slug = auto_mem_slug(&private_cwd.display().to_string());
    let auto_mem_dir = home().join(".claude/projects").join(&slug).join("memory");
    let mut search_meta = Value::Null;

    // Other roles and projects: index lines only, so a wider search does not
    // mean a bigger context. Pushed before this project's file bodies so the
    // budget cannot squeeze it out.
    let mut cross_matched = 0usize;
    if !query.is_empty() {
        let hits = search_cross(&cross_auto_mem_dirs(&auto_mem_dir), &cross_line_files(), &query, top_k);
        cross_matched = hits.len();
        if !hits.is_empty() {
            push_section(
                &mut sections,
                &mut used,
                &mut omitted,
                "=== Other roles & projects (index only — open the path if it looks useful) ===".to_string(),
                hits.iter().map(format_cross_hit).collect::<Vec<_>>().join("\n"),
            );
        }
    }
    if auto_mem_dir.is_dir() {
        let chosen_names = if query.is_empty() {
            let mut names = fs::read_dir(&auto_mem_dir)
                .ok()
                .into_iter()
                .flat_map(|entries| entries.filter_map(|e| e.ok()))
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|name| name.ends_with(".md") && name != "MEMORY.md")
                .collect::<Vec<_>>();
            names.sort();
            search_meta = json!({ "query": "", "topK": top_k, "matchedCount": names.len(), "matchedFiles": [], "fallback": "no-query" });
            names
        } else {
            // Only a strong top hit earns its body; the other hits come back
            // as index lines like the cross-project ones, and weak ones not
            // at all. A body is up to 32KB, so returning every hit whole was
            // where a query's context went.
            let hits: Vec<ScoredEntry> = search_auto_memory(&auto_mem_dir, &query, top_k)
                .into_iter()
                .filter(|hit| hit.score >= LOCAL_MIN_SCORE)
                .collect();
            let full = hits
                .first()
                .filter(|hit| hit.score >= LOCAL_BODY_MIN_SCORE)
                .map(|hit| hit.entry.file.clone());
            let rest: Vec<String> = hits
                .iter()
                .filter(|hit| Some(&hit.entry.file) != full.as_ref())
                .map(format_cross_hit)
                .collect();
            if !rest.is_empty() {
                push_section(
                    &mut sections,
                    &mut used,
                    &mut omitted,
                    format!("=== More in {slug} (index only — open the path if it looks useful) ==="),
                    rest.join("\n"),
                );
            }
            let names: Vec<String> = full.into_iter().collect();
            search_meta = json!({
                "query": query,
                "topK": top_k,
                "matchedCount": hits.len(),
                "matchedFiles": hits.iter().map(|hit| json!({ "file": hit.entry.file, "score": (hit.score * 1000.0).round() / 1000.0 })).collect::<Vec<_>>(),
                "fallback": if hits.is_empty() { json!("no-matches") } else { Value::Null },
            });
            names
        };
        for name in chosen_names {
            let fp = auto_mem_dir.join(&name);
            let body = read_or_empty(&fp);
            if body.is_empty() {
                continue;
            }
            record_hit(&fp, caller_role);
            let is_own = name == format!("{caller_role}.md");
            let label = if is_own {
                format!("auto-memory {name} (private to {caller_role})")
            } else {
                format!("auto-memory {name} (project-shared in {slug})")
            };
            push_section(
                &mut sections,
                &mut used,
                &mut omitted,
                format!("=== {label} ==="),
                clip_for_query(filter_keyword(&body, &keyword), &query, &fp),
            );
        }
    }

    if !query.is_empty() {
        search_meta["crossMatched"] = json!(cross_matched);
    }

    // Say what did not fit rather than dropping it silently.
    if !omitted.is_empty() {
        sections.push(format!(
            "=== OMITTED: {} section(s) did not fit the {}KB recall budget — fetch them by name (crew recall --query=… / --keyword=…) ===\n{}",
            omitted.len(),
            MAX_TOTAL_BYTES / 1024,
            omitted.join("\n")
        ));
    }

    let body = if sections.is_empty() && !query.is_empty() {
        "(nothing matched this query — try other words, or recall() with no query for the full persona.)".into()
    } else if sections.is_empty() {
        "(no memory yet for this role.\n\nFirst-run tip: document your OWN expertise so peers can discover it via get_peers(). Example:\n  remember({ content: \"Specialty: <what I'm good at, key facts, current focus>\", category: \"fact\" })\nThen save decisions / gotchas / patterns as you work.)".into()
    } else {
        sections.join("\n\n")
    };

    Ok(json!({
        "role": caller_role,
        "cwd": private_cwd.display().to_string(),
        "keyword": if keyword.is_empty() { Value::Null } else { json!(keyword) },
        "query": if query.is_empty() { Value::Null } else { json!(query) },
        "content": body,
        "truncated": !omitted.is_empty(),
        "search": search_meta,
    }))
}

/// Every project's auto-memory except the caller's own, which is searched in
/// full above.
fn cross_auto_mem_dirs(own: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(home().join(".claude/projects")) else {
        return vec![];
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path().join("memory"))
        .filter(|d| d.is_dir() && d != own)
        .collect();
    dirs.sort();
    dirs
}

/// Every role's remember() file: `.claude/memory/` under each configured
/// role cwd (the caller's own included, now that a query no longer dumps it),
/// plus the crew-wide role and shared dirs.
fn cross_line_files() -> Vec<PathBuf> {
    let mut dirs = vec![home().join(".claude/crew/roles"), home().join(".claude/crew/shared")];
    let raw = fs::read_to_string(home().join(".koolo-deck/state.json")).unwrap_or_default();
    if let Ok(state) = serde_json::from_str::<Value>(&raw) {
        for role in state.get("agentRoles").and_then(Value::as_array).into_iter().flatten() {
            let cwd = role.get("cwd").and_then(Value::as_str).unwrap_or("").trim();
            let cwd = if cwd.is_empty() { home() } else { expand_tilde(cwd) };
            dirs.push(cwd.join(".claude/memory"));
        }
    }
    let mut files: Vec<PathBuf> = dirs
        .iter()
        .filter_map(|d| fs::read_dir(d).ok())
        .flatten()
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "md"))
        .collect();
    files.sort();
    files.dedup();
    files
}

/// `- [score] text → path[:line] (updated date)` — enough to judge whether
/// to open it. Line entries carry their own date in the text.
fn format_cross_hit(hit: &ScoredEntry) -> String {
    let e = &hit.entry;
    let text = match (e.title.is_empty(), e.description.is_empty()) {
        (true, _) => e.description.clone(),
        (false, true) => e.title.clone(),
        (false, false) => format!("{} — {}", e.title, e.description),
    };
    let mut clipped: String = text.chars().take(200).collect();
    if clipped.len() < text.len() {
        clipped.push('…');
    }
    let mut path = e.full_path.display().to_string();
    if let Some(h) = home().to_str() {
        path = path.replacen(h, "~", 1);
    }
    let at = match e.file.rsplit_once("#L") {
        Some((_, line)) => format!("{path}:{line}"),
        None => {
            let updated = fs::metadata(&e.full_path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| format!(" (updated {})", days_to_date_key((d.as_secs() / 86400) as i64)))
                .unwrap_or_default();
            format!("{path}{updated}")
        }
    };
    format!("- [{:.1}] {clipped} → {at}", hit.score)
}

async fn resolve_cwds(caller_session: &str, store: &SessionStore) -> (PathBuf, PathBuf) {
    let home_dir = home();
    let cwd = match store.find(caller_session).await {
        Some(rec) => {
            let raw = rec.cwd.lock().await.clone();
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                home_dir.clone()
            } else {
                expand_tilde(trimmed)
            }
        }
        None => home_dir.clone(),
    };
    (cwd.clone(), cwd)
}

#[derive(Clone)]
struct HitInfo {
    hits: u64,
    roles: Vec<String>,
}

#[derive(Clone)]
struct AuditEntry {
    path: String,
    project: String,
    size_bytes: u64,
    age_days: i64,
    hits: u64,
    hit_roles: Vec<String>,
    content_hash: String,
}

#[derive(Serialize)]
struct NeverHitEntry {
    path: String,
    project: String,
    #[serde(rename = "ageDays")]
    age_days: i64,
    size: u64,
}

#[derive(Serialize)]
struct DuplicateGroup {
    hash: String,
    files: Vec<String>,
}

#[derive(Serialize)]
struct TopHitEntry {
    path: String,
    hits: u64,
    roles: Vec<String>,
}

fn load_hits() -> std::collections::HashMap<String, HitInfo> {
    let path = home().join(".koolo-deck/memory-hits.json");
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return std::collections::HashMap::new(),
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return std::collections::HashMap::new(),
    };
    let mut hits = std::collections::HashMap::new();
    let Some(obj) = parsed.as_object() else {
        return hits;
    };
    for (path, value) in obj {
        if let Some(hit_count) = value.as_u64() {
            hits.insert(
                path.clone(),
                HitInfo {
                    hits: hit_count,
                    roles: Vec::new(),
                },
            );
            continue;
        }
        let Some(record) = value.as_object() else {
            continue;
        };
        let roles = record
            .get("roles")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|role| role.as_str().map(String::from))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        hits.insert(
            path.clone(),
            HitInfo {
                hits: record.get("hits").and_then(|v| v.as_u64()).unwrap_or(0),
                roles,
            },
        );
    }
    hits
}

fn scan_audit_file(
    entries: &mut Vec<AuditEntry>,
    fp: PathBuf,
    project: &str,
    _scope: &str,
    hits: &std::collections::HashMap<String, HitInfo>,
    now: std::time::SystemTime,
) {
    let metadata = match fs::metadata(&fp) {
        Ok(m) if m.is_file() => m,
        Ok(_) | Err(_) => return,
    };
    let content = match fs::read(&fp) {
        Ok(c) => c,
        Err(_) => return,
    };
    let modified = metadata.modified().unwrap_or(std::time::UNIX_EPOCH);
    let age_days = match now.duration_since(modified) {
        Ok(duration) => (duration.as_millis() / 86_400_000) as i64,
        Err(err) => -((err.duration().as_millis() / 86_400_000) as i64),
    };
    let digest = format!("{:x}", md5::compute(&content));
    let path = fp.display().to_string();
    let hit = hits.get(&path);
    entries.push(AuditEntry {
        path,
        project: project.to_string(),
        size_bytes: metadata.len(),
        age_days,
        hits: hit.map(|info| info.hits).unwrap_or(0),
        hit_roles: hit.map(|info| info.roles.clone()).unwrap_or_default(),
        content_hash: digest.chars().take(12).collect(),
    });
}

async fn handle_memory_audit() -> Result<Value, String> {
    let home_dir = home();
    let projects_dir = home_dir.join(".claude/projects");
    let crew_shared_dir = home_dir.join(".claude/crew/shared");
    let crew_roles_dir = home_dir.join(".claude/crew/roles");
    let hits = load_hits();
    let now = std::time::SystemTime::now();

    let mut entries: Vec<AuditEntry> = Vec::new();

    if let Ok(projects) = fs::read_dir(&projects_dir) {
        for project in projects.flatten() {
            let slug = project.file_name().to_string_lossy().to_string();
            let mem_dir = project.path().join("memory");
            let Ok(files) = fs::read_dir(mem_dir) else {
                continue;
            };
            for file in files.flatten() {
                let name = file.file_name().to_string_lossy().to_string();
                if !name.ends_with(".md") || name == "MEMORY.md" {
                    continue;
                }
                scan_audit_file(&mut entries, file.path(), &slug, "auto-memory", &hits, now);
            }
        }
    }

    if let Ok(files) = fs::read_dir(&crew_shared_dir) {
        for file in files.flatten() {
            let name = file.file_name().to_string_lossy().to_string();
            if name.ends_with(".md") {
                scan_audit_file(
                    &mut entries,
                    file.path(),
                    "crew-shared",
                    "crew-shared",
                    &hits,
                    now,
                );
            }
        }
    }

    if let Ok(files) = fs::read_dir(&crew_roles_dir) {
        for file in files.flatten() {
            let name = file.file_name().to_string_lossy().to_string();
            if name.ends_with(".md") {
                scan_audit_file(
                    &mut entries,
                    file.path(),
                    "crew-roles",
                    "crew-role",
                    &hits,
                    now,
                );
            }
        }
    }

    let total_files = entries.len();
    let total_bytes: u64 = entries.iter().map(|entry| entry.size_bytes).sum();
    let never_hit: Vec<NeverHitEntry> = entries
        .iter()
        .filter(|entry| entry.hits == 0)
        .map(|entry| NeverHitEntry {
            path: entry.path.clone(),
            project: entry.project.clone(),
            age_days: entry.age_days,
            size: entry.size_bytes,
        })
        .collect();
    let stale_count = entries.iter().filter(|entry| entry.age_days > 30).count();

    let mut hash_groups: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for entry in &entries {
        hash_groups
            .entry(entry.content_hash.clone())
            .or_default()
            .push(entry.path.clone());
    }
    let duplicates: Vec<DuplicateGroup> = hash_groups
        .into_iter()
        .filter(|(_, files)| files.len() > 1)
        .map(|(hash, files)| DuplicateGroup { hash, files })
        .collect();

    let mut by_project: serde_json::Map<String, Value> = serde_json::Map::new();
    for entry in &entries {
        let existing = by_project
            .get(&entry.project)
            .cloned()
            .unwrap_or_else(|| json!({ "count": 0, "bytes": 0 }));
        let count = existing.get("count").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
        let bytes = existing.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0) + entry.size_bytes;
        by_project.insert(
            entry.project.clone(),
            json!({ "count": count, "bytes": bytes }),
        );
    }

    let mut age_buckets = json!({ "<7d": 0, "7-30d": 0, "30-90d": 0, ">90d": 0 });
    for entry in &entries {
        let key = if entry.age_days < 7 {
            "<7d"
        } else if entry.age_days < 30 {
            "7-30d"
        } else if entry.age_days < 90 {
            "30-90d"
        } else {
            ">90d"
        };
        let current = age_buckets.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
        age_buckets[key] = json!(current + 1);
    }

    let mut top_entries: Vec<AuditEntry> = entries
        .iter()
        .filter(|entry| entry.hits > 0)
        .cloned()
        .collect();
    top_entries.sort_by(|left, right| right.hits.cmp(&left.hits));
    let top_hit: Vec<TopHitEntry> = top_entries
        .into_iter()
        .take(10)
        .map(|entry| TopHitEntry {
            path: entry.path,
            hits: entry.hits,
            roles: entry.hit_roles,
        })
        .collect();

    Ok(json!({
        "summary": {
            "totalFiles": total_files,
            "totalBytes": total_bytes,
            "totalKB": (total_bytes as f64 / 1024.0).round() as u64,
            "neverHitCount": never_hit.len(),
            "neverHitPct": if total_files == 0 { 0 } else { ((never_hit.len() as f64 / total_files as f64) * 100.0).round() as u64 },
            "staleCount": stale_count,
            "duplicateGroups": duplicates.len(),
        },
        "byProject": Value::Object(by_project),
        "ageBuckets": age_buckets,
        "neverHit": never_hit,
        "duplicates": duplicates,
        "topHit": top_hit,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_bodies_are_cut_on_a_char_boundary_and_name_the_file() {
        let path = Path::new("/m/big.md");
        let body = "記".repeat(QUERY_BODY_MAX_BYTES); // 3 bytes each, far over the cap
        let cut = clip_for_query(body.clone(), "q", path);
        assert!(cut.starts_with(&"記".repeat(QUERY_BODY_MAX_BYTES / 3)));
        assert!(cut.contains("open /m/big.md for the rest"));
        // No query (persona load) keeps the body whole.
        assert_eq!(clip_for_query(body.clone(), "", path), body);
    }
}
