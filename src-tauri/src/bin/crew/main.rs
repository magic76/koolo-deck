//! `crew` — the read-only coordination CLI agents use from their shells
//! (`crew threads`, `crew archive`, `crew output`, …).
//!
//! It was a TypeScript wrapper over the WS protocol until the Electron
//! retirement deleted `mcp-bridge/crew-cli.ts` — from then on the app prepended
//! `~/.koolo-deck/bin` to every pane's PATH (pty.rs) expecting a `crew` that
//! nothing in this repo produced. What people were actually running was the
//! stale compiled .cjs next to a hand-written node wrapper, which is how a
//! CLI to a Rust app ended up pinned to node 18.
//!
//! So: same protocol, same commands, same JSON — as a Rust binary that ships
//! with the app and needs no node at all.

mod args;
mod cost;
mod format;
mod rpc;

use args::Args;
use serde_json::{json, Map, Value};

/// Help order is the TS object's insertion order, and the padding is its
/// `padEnd(maxLen + 2)` — agents have read this output for months.
const COMMANDS: &[(&str, &str)] = &[
    ("peers", "Online agents + presence (idleSeconds, ctx%, memory snippet)."),
    ("roles", "Role name list (no metadata)."),
    ("terminals", "Full terminal roster (role, cwd, model, sessionId)."),
    ("tasks", "Active dispatches (includeCompleted=false by default)."),
    ("dispatches", "Alias of `tasks`."),
    ("thread", "Recent messages involving given participants."),
    ("archive", "Substring-search session jsonl archives."),
    ("recall", "Read this role's long-term memory (5 scopes, concatenated)."),
    ("output", "Recent terminal output for a role (hot buffer)."),
    ("cost", "Token spend estimate (per-project, not per-role)."),
    ("retro", "Generate a self-retrospective markdown report (dispatches, msgs)."),
    ("audit", "Memory health audit — never-hit files, duplicates, age, per-project stats."),
];

fn print_help() {
    println!("crew — CLI for Koolo Deck (read-only ops). Default JSON; --bare for plain text.");
    println!();
    println!("Usage: crew <command> [args] [--bare]");
    println!();
    println!("Commands:");
    let max_len = COMMANDS.iter().map(|(n, _)| n.len()).max().unwrap_or(0);
    for (name, desc) in COMMANDS {
        println!("  {name:<width$}{desc}", width = max_len + 2);
    }
    println!();
    println!("Environment:");
    println!("  CREW_DECK_SESSION_ID  set by pty-server when spawning a role shell");
    println!("  CREW_DECK_WS_URL      override ws://localhost:18316");
    println!();
    println!("Examples:");
    println!("  crew peers --bare");
    println!("  crew tasks | jq '.dispatches[] | select(.workerStatus==\"running\")'");
    println!("  crew thread crew client --limit=20");
    println!("  crew cost week");
}

async fn run(a: &Args) -> Result<Value, String> {
    match a.command.as_str() {
        "peers" => rpc::request("get_peers", json!({})).await,

        // Straight off the roster — no dedicated hub call for this one.
        "roles" => {
            let data = rpc::request("list_terminals", json!({})).await?;
            let list = match data.get("terminals") {
                Some(Value::Array(items)) => items.clone(),
                _ => match data {
                    Value::Array(items) => items,
                    _ => Vec::new(),
                },
            };
            let mut roles: Vec<String> = Vec::new();
            for t in &list {
                if let Some(r) = t.get("role").and_then(Value::as_str) {
                    if !r.is_empty() && !roles.iter().any(|x| x == r) {
                        roles.push(r.to_string());
                    }
                }
            }
            roles.sort();
            Ok(json!({ "roles": roles }))
        }

        "terminals" => rpc::request("list_terminals", json!({})).await,

        "tasks" | "dispatches" => {
            rpc::request("get_dispatches", json!({ "includeCompleted": a.has("all") })).await
        }

        "thread" => {
            // Only keys the caller actually set: the TS let undefined drop out,
            // and an explicit null would read as "filter by nobody".
            let mut p = Map::new();
            if !a.positional.is_empty() {
                p.insert("participants".into(), json!(a.positional));
            }
            if let Some(n) = a.number("limit") {
                p.insert("limit".into(), n);
            }
            if let Some(n) = a.number("since") {
                p.insert("since".into(), n);
            }
            p.insert("includeRaw".into(), json!(a.has("raw")));
            rpc::request("read_thread", Value::Object(p)).await
        }

        "archive" => {
            let Some(query) = a.positional.first() else {
                return Err("query required".into());
            };
            let mut p = Map::new();
            p.insert("query".into(), json!(query));
            if let Some(v) = a.value("role") {
                p.insert("role".into(), json!(v));
            }
            if let Some(v) = a.value("since") {
                p.insert("sinceDate".into(), json!(v));
            }
            if let Some(v) = a.value("until") {
                p.insert("untilDate".into(), json!(v));
            }
            if let Some(n) = a.number("limit") {
                p.insert("limit".into(), n);
            }
            rpc::request("search_archive", Value::Object(p)).await
        }

        "recall" => {
            let mut p = Map::new();
            if let Some(v) = a.value("keyword") {
                p.insert("keyword".into(), json!(v));
            }
            rpc::request("recall", Value::Object(p)).await
        }

        "output" => {
            let Some(role) = a.positional.first() else {
                return Err("role required".into());
            };
            let mut p = Map::new();
            p.insert("role".into(), json!(role));
            if let Some(n) = a.number("lines") {
                p.insert("lines".into(), n);
            }
            rpc::request("read_terminal_output", Value::Object(p)).await
        }

        // Local: transcripts, not the hub.
        "cost" => {
            let span = a
                .positional
                .first()
                .map(|s| s.to_lowercase())
                .unwrap_or_else(|| "today".to_string());
            if span != "today" && span != "week" {
                return Err("span must be \"today\" or \"week\"".into());
            }
            Ok(cost::aggregate(&span))
        }

        "retro" => {
            let mut p = Map::new();
            if let Some(n) = a.number("days") {
                p.insert("days".into(), n);
            }
            let data = rpc::request("retro_generate", Value::Object(p)).await?;
            // --bare shows the human summary; the full markdown is at data.path.
            if a.has("bare") {
                return Ok(data.get("summary").cloned().unwrap_or(Value::Null));
            }
            Ok(data)
        }

        "audit" => rpc::request("memory_audit", json!({})).await,

        other => Err(format!("unknown command: {other}")),
    }
}

async fn post_agy_hook(session_id: &str, payload: Value) -> Option<String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let port = std::env::var("CREW_DECK_HOOK_PORT").unwrap_or_else(|_| "18317".into());
    let addr = format!("127.0.0.1:{port}");
    let body = json!({
        "sessionId": session_id,
        "hook": payload,
    })
    .to_string();
    let req = format!(
        "POST /agy-session HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let fut = async {
        let mut stream = tokio::net::TcpStream::connect(&addr).await.ok()?;
        stream.write_all(req.as_bytes()).await.ok()?;
        stream.flush().await.ok()?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.ok()?;
        let text = String::from_utf8_lossy(&raw);
        let (_, resp_body) = text.split_once("\r\n\r\n")?;
        let trimmed = resp_body.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    };
    tokio::time::timeout(std::time::Duration::from_millis(1500), fut)
        .await
        .ok()
        .flatten()
}

async fn run_agy_hook() {
    use std::io::Read;
    let session_id = std::env::var("CREW_DECK_SESSION_ID").unwrap_or_default();
    if session_id.trim().is_empty() {
        println!("{{}}");
        return;
    }
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let payload: Value = serde_json::from_str(input.trim()).unwrap_or(Value::Null);
    let resp = post_agy_hook(session_id.trim(), payload)
        .await
        .unwrap_or_else(|| "{}".to_string());
    println!("{resp}");
}

#[tokio::main]
async fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.first().map(String::as_str) == Some("agy-hook") {
        run_agy_hook().await;
        return;
    }
    if argv.is_empty() || matches!(argv[0].as_str(), "-h" | "--help" | "help") {
        print_help();
        return;
    }
    let a = args::parse(&argv);
    if !COMMANDS.iter().any(|(name, _)| *name == a.command) {
        eprintln!("unknown command: {}", a.command);
        print_help();
        std::process::exit(2);
    }
    let bare = a.has("bare");
    match run(&a).await {
        Ok(data) => format::write_out(&data, bare),
        Err(e) => {
            eprintln!("crew {}: {e}", a.command);
            std::process::exit(1);
        }
    }
}
