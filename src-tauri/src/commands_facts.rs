//! Per-pane facts for the terminal HUD card: what repo this pane sits in, what
//! branch it is on, whether there is a PR, and whether its dev server is up.
//!
//! Everything is derived live from the pane's working directory — there is no
//! state file and nothing for the agent in the pane to cooperate with, so a
//! plain shell, a vim session or a build tab resolves exactly like a Claude one.
//!
//! The renderer asks per visible pane, which would mean a `git`/`gh`/`lsof`
//! storm at grid sizes, so every external command is cached here at a different
//! rate: git is cheap and changes constantly, `gh pr view` is a network call, and
//! the port scan is one process-wide result shared by every pane.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const GIT_TTL: Duration = Duration::from_secs(4);
/// The commit-subject scan feeds one thing: the guess at which issue key this
/// pane is working on. That answer changes when someone commits, not between
/// two polls, so it has no business riding `GIT_TTL` and paying for a `git log`
/// every time the branch is re-read.
const SUBJECTS_TTL: Duration = Duration::from_secs(60);
const PR_TTL: Duration = Duration::from_secs(90);
const PORTS_TTL: Duration = Duration::from_secs(6);

/// Per-command deadlines. git is local and should answer instantly; `lsof` walks
/// every open file on the machine; `gh pr view` goes over the network and is the
/// one that actually needs a ceiling.
const GIT_TIMEOUT: Duration = Duration::from_secs(3);
const PORTS_TIMEOUT: Duration = Duration::from_secs(5);
const PR_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Clone, Default)]
struct GitFacts {
    root: String,
    branch: Option<String>,
    dirty: usize,
    subjects: Vec<String>,
}

#[derive(Clone, Default)]
struct PrFacts {
    number: Option<i64>,
    state: Option<String>,
    url: Option<String>,
}

#[derive(Default)]
struct Caches {
    git: HashMap<String, (Instant, Option<GitFacts>)>,
    subjects: HashMap<String, (Instant, Vec<String>)>,
    pr: HashMap<String, (Instant, PrFacts)>,
    ports: Option<(Instant, Vec<(String, u16)>)>,
}

static CACHES: Mutex<Option<Caches>> = Mutex::new(None);

/// Run a command and return trimmed stdout, or None if it is missing, fails,
/// times out, or writes nothing. stdin is closed and the prompt-suppressing vars
/// are set so a repo needing credentials can never park a background process on
/// a prompt nobody can see.
///
/// The deadline is not optional. `gh pr view` is a network call and a card
/// nobody is looking at is never worth stalling one of these threads for.
fn run(argv: &[&str], cwd: Option<&str>, timeout: Duration) -> Option<String> {
    let (exe, args) = argv.split_first()?;
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        // Polling `git status` every few seconds would otherwise contend with
        // the user's own git for index.lock.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = cmd.spawn().ok()?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }

    let mut buf = String::new();
    child.stdout.take()?.read_to_string(&mut buf).ok()?;
    let text = buf.trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Cache lookups take the lock, release it, and only then run anything.
///
/// Holding it across the commands — which is how this first shipped — serialized
/// every pane behind the slowest external call in the app, `gh pr view`. At
/// startup every visible pane asks at once, so the window sat through one
/// network round trip after another before it could finish drawing.
fn cached_git(cwd: &str) -> Option<Option<GitFacts>> {
    let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
    let caches = guard.get_or_insert_with(Caches::default);
    caches
        .git
        .get(cwd)
        .filter(|(at, _)| at.elapsed() < GIT_TTL)
        .map(|(_, value)| value.clone())
}

/// Recent commit subjects, on their own long-lived cache. Same lock discipline
/// as everything else here: look up, drop the lock, then shell out.
fn recent_subjects(cwd: &str) -> Vec<String> {
    {
        let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
        let caches = guard.get_or_insert_with(Caches::default);
        if let Some((at, value)) = caches.subjects.get(cwd) {
            if at.elapsed() < SUBJECTS_TTL {
                return value.clone();
            }
        }
    }
    let value: Vec<String> =
        run(&["git", "-C", cwd, "log", "-n", "15", "--pretty=%s"], None, GIT_TIMEOUT)
            .map(|s| s.lines().map(str::to_string).collect())
            .unwrap_or_default();
    let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .get_or_insert_with(Caches::default)
        .subjects
        .insert(cwd.to_string(), (Instant::now(), value.clone()));
    value
}

fn git_facts(cwd: &str) -> Option<GitFacts> {
    if let Some(hit) = cached_git(cwd) {
        return hit;
    }
    let value = run(&["git", "-C", cwd, "rev-parse", "--show-toplevel"], None, GIT_TIMEOUT).map(|root| {
        let branch = run(&["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], None, GIT_TIMEOUT)
            // Detached HEAD reports the literal string "HEAD", which is not a
            // branch and has no PR to look up.
            .filter(|b| b != "HEAD");
        let dirty = run(&["git", "-C", cwd, "status", "--porcelain"], None, GIT_TIMEOUT)
            .map(|s| s.lines().count())
            .unwrap_or(0);
        let subjects = recent_subjects(cwd);
        GitFacts { root, branch, dirty, subjects }
    });
    let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .get_or_insert_with(Caches::default)
        .git
        .insert(cwd.to_string(), (Instant::now(), value.clone()));
    value
}

fn pr_facts(root: &str, branch: &str) -> PrFacts {
    let key = format!("{root}#{branch}");
    {
        let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
        let caches = guard.get_or_insert_with(Caches::default);
        if let Some((at, value)) = caches.pr.get(&key) {
            if at.elapsed() < PR_TTL {
                return value.clone();
            }
        }
    }
    // `gh pr view` with no argument resolves the PR for the checked-out branch.
    let value = run(&["gh", "pr", "view", "--json", "number,state,url"], Some(root), PR_TIMEOUT)
        .and_then(|json| serde_json::from_str::<Value>(&json).ok())
        .map(|obj| PrFacts {
            number: obj.get("number").and_then(Value::as_i64),
            state: obj.get("state").and_then(Value::as_str).map(|s| s.to_lowercase()),
            url: obj.get("url").and_then(Value::as_str).map(str::to_string),
        })
        .unwrap_or_default();
    let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .get_or_insert_with(Caches::default)
        .pr
        .insert(key, (Instant::now(), value.clone()));
    value
}

/// (process working directory, listening port) for this user's processes.
///
/// Two passes: the first gets pid→ports, the second asks for just those pids'
/// working directories. Attribution is then a prefix match, which is what makes
/// "is this project's dev server up?" answerable without any privileged access.
fn scan_listeners() -> Vec<(String, u16)> {
    // Resolved once via `id -u` rather than pulling in libc for one call; the
    // uid cannot change for the life of the process.
    static UID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let uid = UID.get_or_init(|| run(&["id", "-u"], None, GIT_TIMEOUT).unwrap_or_default());
    if uid.is_empty() {
        return Vec::new();
    }
    // `-a` is load-bearing: lsof ORs its selection options, so without it `-u`
    // alone matches and we get every file this user has open.
    let Some(sockets) = run(
        &[
            "lsof", "-a", "-nP", "-u", uid, "-iTCP", "-sTCP:LISTEN", "-Fpn",
        ],
        None,
        PORTS_TIMEOUT,
    ) else {
        return Vec::new();
    };

    // -F output is one field per line: `p<pid>` opens a process, `n<addr>` a socket.
    let mut ports_by_pid: HashMap<String, Vec<u16>> = HashMap::new();
    let mut pid = String::new();
    for line in sockets.lines() {
        let (tag, body) = line.split_at(1.min(line.len()));
        match tag {
            "p" => pid = body.to_string(),
            "n" => {
                if !pid.is_empty() {
                    if let Some(port) = port_from_address(body) {
                        ports_by_pid.entry(pid.clone()).or_default().push(port);
                    }
                }
            }
            _ => {}
        }
    }
    if ports_by_pid.is_empty() {
        return Vec::new();
    }

    let pid_list = ports_by_pid.keys().cloned().collect::<Vec<_>>().join(",");
    let Some(cwds) = run(&["lsof", "-a", "-d", "cwd", "-Fn", "-p", &pid_list], None, PORTS_TIMEOUT) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    let mut pid = String::new();
    for line in cwds.lines() {
        let (tag, body) = line.split_at(1.min(line.len()));
        match tag {
            "p" => pid = body.to_string(),
            "n" => {
                for port in ports_by_pid.get(&pid).cloned().unwrap_or_default() {
                    out.push((body.to_string(), port));
                }
                pid.clear();
            }
            _ => {}
        }
    }
    out
}

/// `*:3000`, `127.0.0.1:5173`, `[::1]:8080` -> 3000 / 5173 / 8080.
/// Last colon, so an IPv6 address does not eat the port.
fn port_from_address(address: &str) -> Option<u16> {
    address.rsplit(':').next()?.parse().ok()
}

fn listening_ports(root: &str) -> Vec<u16> {
    let cached = {
        let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
        let caches = guard.get_or_insert_with(Caches::default);
        caches
            .ports
            .as_ref()
            .filter(|(at, _)| at.elapsed() < PORTS_TTL)
            .map(|(_, list)| list.clone())
    };
    // One scan serves every pane, but it must not run while the lock is held —
    // `lsof` walks the whole machine's open files.
    let list = match cached {
        Some(list) => list,
        None => {
            let fresh = scan_listeners();
            let mut guard = CACHES.lock().unwrap_or_else(|e| e.into_inner());
            guard.get_or_insert_with(Caches::default).ports = Some((Instant::now(), fresh.clone()));
            fresh
        }
    };

    let prefix = if root.ends_with('/') {
        root.to_string()
    } else {
        format!("{root}/")
    };
    let mut ports: Vec<u16> = list
        .iter()
        .filter(|(cwd, _)| cwd == root || cwd.starts_with(&prefix))
        .map(|(_, port)| *port)
        .collect();
    ports.sort_unstable();
    ports.dedup();
    ports
}

/// First `ABC-123`-shaped issue key in any of `haystacks`.
///
/// Searched in the caller's order — branch name first, then the pane title, then
/// recent commit subjects — so the most deliberate mention wins over an
/// incidental one in old history.
/// Standards and encodings that are shaped exactly like an issue key. Without
/// this a commit subject mentioning UTF-8 or SHA-256 puts a fake ticket number
/// on the card, which is worse than showing none — the card is meant to be
/// glanceable, so a wrong value costs more than a missing one.
const NOT_ISSUE_PREFIXES: &[&str] = &[
    "UTF", "ISO", "SHA", "AES", "RSA", "RFC", "HTTP", "IPV", "MD", "CVE", "ES", "EC",
];

fn find_issue_key(haystacks: &[String]) -> Option<String> {
    for text in haystacks {
        let bytes = text.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if !bytes[i].is_ascii_uppercase() || (i > 0 && is_key_char(bytes[i - 1])) {
                i += 1;
                continue;
            }
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_uppercase() || bytes[i].is_ascii_digit()) {
                i += 1;
            }
            let project_len = i - start;
            if project_len < 2 || i >= bytes.len() || bytes[i] != b'-' {
                continue;
            }
            let digits_start = i + 1;
            let mut j = digits_start;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            if j > digits_start
                && (j == bytes.len() || !is_key_char(bytes[j]))
                && !NOT_ISSUE_PREFIXES.contains(&&text[start..start + project_len])
            {
                return Some(text[start..j].to_string());
            }
        }
    }
    None
}

fn is_key_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Resolve one pane's working directory into everything its HUD card shows.
///
/// `title` is the pane's own title (Claude Code keeps it as a one-line summary
/// of the current task); it is only used here as a place to look for an issue
/// key. Returns an object with every field always present so the renderer never
/// has to distinguish "missing" from "not a repo".
/// Async, and the work goes to a blocking thread.
///
/// A non-async `#[tauri::command]` runs on the main thread, so every `git`,
/// `lsof` and `gh pr view` in here executed on the same thread the webview
/// paints from — one pane's card could stall the whole UI, and a screenful of
/// them froze it outright.
#[tauri::command]
pub async fn pane_facts(cwd: String, title: Option<String>) -> Value {
    tauri::async_runtime::spawn_blocking(move || resolve(cwd, title))
        .await
        .unwrap_or_else(|_| json!({}))
}

fn resolve(cwd: String, title: Option<String>) -> Value {
    let git = git_facts(&cwd);
    let root = git
        .as_ref()
        .map(|g| g.root.clone())
        .unwrap_or_else(|| cwd.clone());
    let project = root.rsplit('/').next().unwrap_or("").to_string();

    let mut lead: Vec<String> = Vec::new();
    if let Some(branch) = git.as_ref().and_then(|g| g.branch.clone()) {
        lead.push(branch);
    }
    if let Some(title) = title.clone() {
        lead.push(title);
    }
    let issue = find_issue_key(&lead)
        .or_else(|| find_issue_key(git.as_ref().map(|g| &g.subjects[..]).unwrap_or(&[])));

    let pr = match (git.as_ref(), git.as_ref().and_then(|g| g.branch.as_deref())) {
        (Some(g), Some(branch)) => pr_facts(&g.root, branch),
        _ => PrFacts::default(),
    };

    let ports = listening_ports(&root);

    json!({
        "project": project,
        "issue": issue,
        "branch": git.as_ref().and_then(|g| g.branch.clone()),
        "dirty": git.as_ref().map(|g| g.dirty).unwrap_or(0),
        "prNumber": pr.number,
        "prState": pr.state,
        "prURL": pr.url,
        "ports": ports,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(texts: &[&str]) -> Option<String> {
        find_issue_key(&texts.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn finds_a_key_anywhere_in_the_text() {
        assert_eq!(keys(&["feat/VIP-1234-tracking"]).as_deref(), Some("VIP-1234"));
        assert_eq!(keys(&["fix CD-7 retry"]).as_deref(), Some("CD-7"));
        assert_eq!(keys(&["PROJ2-88"]).as_deref(), Some("PROJ2-88"));
    }

    #[test]
    fn earlier_haystacks_win() {
        // Branch is passed before commit subjects, so a deliberate mention beats
        // an incidental one in old history.
        assert_eq!(keys(&["fix/AB-1", "chore: CD-2"]).as_deref(), Some("AB-1"));
    }

    #[test]
    fn rejects_things_that_only_look_like_keys() {
        assert_eq!(keys(&["UTF-8"]), None); // one-letter-ish project, but really: no digits after a real key
        assert_eq!(keys(&["A-1"]), None); // project part must be 2+ chars
        assert_eq!(keys(&["ABC-"]), None); // no number
        assert_eq!(keys(&["xVIP-12"]), None); // must start at a word boundary
        assert_eq!(keys(&["VIP-12x"]), None); // must end at a word boundary
        assert_eq!(keys(&["lowercase-12"]), None);
    }

    #[test]
    fn parses_the_port_off_every_address_shape() {
        assert_eq!(port_from_address("*:3000"), Some(3000));
        assert_eq!(port_from_address("127.0.0.1:5173"), Some(5173));
        // Last colon, or the IPv6 address itself would be parsed as the port.
        assert_eq!(port_from_address("[::1]:8080"), Some(8080));
        assert_eq!(port_from_address("nonsense"), None);
    }
}
