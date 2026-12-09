//! Screen-only detection. No hooks, prompt injection, remote rules or new crates.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

const AGENTS: &[&str] = &["claude", "codex", "opencode", "agy", "shell"];

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Unknown,
    Idle,
    Working,
    Blocked,
    Done,
}

impl State {
    fn rank(self) -> u8 {
        match self {
            Self::Blocked => 3,
            Self::Working => 2,
            Self::Idle => 1,
            _ => 0,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    rules: Vec<Rule>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    id: String,
    state: State,
    priority: i32,
    region: String,
    description: String,
    #[serde(default)]
    contains: Option<String>,
    #[serde(default)]
    any: Vec<String>,
    #[serde(default)]
    all: Vec<String>,
    #[serde(default)]
    not: Vec<String>,
    // Additional line constraints keep old conversation text / typed prompts
    // from being mistaken for live modal chrome.
    #[serde(default)]
    line_any: Vec<String>,
    #[serde(default)]
    last_any: Vec<String>,
    #[serde(default)]
    ends_with: Vec<String>,
}

fn bottom_count(region: &str) -> Option<usize> {
    let n = region.strip_prefix("bottom_non_empty_lines(")?
        .strip_suffix(')')?.parse::<usize>().ok()?;
    (1..=200).contains(&n).then_some(n)
}

fn parse(raw: &str) -> Result<Manifest, ()> {
    let manifest: Manifest = toml::from_str(raw).map_err(|_| ())?;
    let mut ids = HashSet::new();
    if manifest.rules.is_empty() || manifest.rules.len() > 128 {
        return Err(());
    }
    for r in &manifest.rules {
        let terms = r.any.iter().chain(&r.all).chain(&r.not)
            .chain(&r.line_any).chain(&r.last_any).chain(&r.ends_with)
            .chain(r.contains.iter());
        if r.id.trim().is_empty() || !ids.insert(&r.id) ||
            r.description.trim().is_empty() ||
            r.state.rank() == 0 ||
            (r.region != "whole_screen" && r.region != "osc_title" && bottom_count(&r.region).is_none()) ||
            terms.clone().any(|s| s.trim().is_empty()) ||
            (r.contains.is_none() && r.any.is_empty() && r.all.is_empty() &&
             r.line_any.is_empty() && r.last_any.is_empty() && r.ends_with.is_empty()) {
            return Err(());
        }
    }
    Ok(manifest)
}

fn builtin(agent: &str) -> &'static str {
    match agent {
        "claude" => include_str!("agent_detection/claude.toml"),
        "codex" => include_str!("agent_detection/codex.toml"),
        "opencode" => include_str!("agent_detection/opencode.toml"),
        "agy" => include_str!("agent_detection/agy.toml"),
        _ => include_str!("agent_detection/shell.toml"),
    }
}

pub struct Rules {
    manifest: Manifest,
    source: &'static str,
    warning: Option<String>,
}

impl Rules {
    pub fn load(agent: &str, home: Option<&Path>) -> Self {
        let mut warning = None;
        if let Some(home) = home {
            let path = home.join(".koolo-deck/agent-detection").join(format!("{agent}.toml"));
            match std::fs::read_to_string(path) {
                Ok(raw) => {
                    if raw.len() <= 256 * 1024 {
                        if let Ok(manifest) = parse(&raw) {
                            return Self { manifest, source: "override", warning: None };
                        }
                    }
                    // Do not expose parser errors containing user rule contents.
                    warning = Some(format!("{agent}.toml: invalid manifest; using built-in rules"));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => warning = Some(format!("{agent}.toml: unreadable; using built-in rules")),
            }
        }
        Self {
            manifest: parse(builtin(agent)).expect("valid built-in detection manifest"),
            source: "builtin",
            warning,
        }
    }
}

pub fn diagnostics(home: &Path) -> Value {
    Value::Array(AGENTS.iter().map(|agent| {
        let rules = Rules::load(agent, Some(home));
        json!({"agent": agent, "source": rules.source, "warning": rules.warning})
    }).collect())
}

fn known_agent(command: &str) -> Option<&'static str> {
    let first = command.split_whitespace().next()?.trim_matches(|c| c == '"' || c == '\'');
    let name = Path::new(first).file_name()?.to_str()?.trim_start_matches('-');
    match name {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "opencode" => Some("opencode"),
        "agy" => Some("agy"),
        "sh" | "zsh" | "bash" | "fish" | "dash" | "csh" | "tcsh" | "ksh" | "login" => Some("shell"),
        _ => None,
    }
}

pub fn identify(foreground: Option<&str>, launch: &str) -> (&'static str, &'static str) {
    if let Some(agent) = foreground.and_then(known_agent) {
        return (agent, "foreground");
    }
    // Only unwrap the exact shell preludes generated by Deck's worker launchers.
    let launch = launch.trim_start();
    let launch = launch.strip_prefix("hash -r 2>/dev/null;").unwrap_or(launch).trim_start();
    let launch = if launch.starts_with("cd ") {
        launch.split_once(" || cd;").or_else(|| launch.split_once(" && "))
            .map(|(_, command)| command.trim_start()).unwrap_or(launch)
    } else { launch };
    if let Some(agent) = known_agent(launch) {
        return (agent, "launch_command");
    }
    ("shell", "fallback")
}

fn clean(s: &str) -> String {
    s.chars().filter(|c| !c.is_control() || *c == '\n').collect()
}

fn normalized_line(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || matches!(c, '│' | '┃' | '║'))
}

fn region_text(screen: &str, title: &str, region: &str) -> String {
    if region == "osc_title" {
        return clean(title);
    }
    let screen = clean(screen);
    if let Some(n) = bottom_count(region) {
        let lines: Vec<_> = screen.lines().map(normalized_line)
            .filter(|s| !s.is_empty()).collect();
        return lines[lines.len().saturating_sub(n)..].join("\n");
    }
    screen
}

fn matches_rule(rule: &Rule, text: &str) -> bool {
    let text_lower = text.to_lowercase();
    let has = |s: &str| text_lower.contains(&s.to_lowercase());
    let lines: Vec<_> = text.lines().map(normalized_line).filter(|s| !s.is_empty()).collect();
    let last = lines.last().copied().unwrap_or("");
    rule.contains.as_deref().map_or(true, has) &&
        (rule.any.is_empty() || rule.any.iter().any(|s| has(s))) &&
        rule.all.iter().all(|s| has(s)) &&
        !rule.not.iter().any(|s| has(s)) &&
        (rule.line_any.is_empty() || rule.line_any.iter().any(|s|
            lines.iter().any(|line| {
                // Match the start of a UI line, optionally preceded by a
                // known decorative/selection glyph, not arbitrary prompt text.
                let line = line.trim_start_matches(|c: char| matches!(c, '△' | '❯' | '▸' | '▾' | '◆' | '◇' | '●' | '○' | '⚠' | '\u{fe0f}') || c.is_whitespace());
                line.to_lowercase().starts_with(&s.to_lowercase())
            }))) &&
        (rule.last_any.is_empty() || rule.last_any.iter().any(|s|
            last.to_lowercase().contains(&s.to_lowercase()))) &&
        (rule.ends_with.is_empty() || rule.ends_with.iter().any(|s| last.ends_with(s.as_str())))
}

#[derive(Debug, Serialize)]
pub struct Explanation {
    pub role: String,
    pub agent: &'static str,
    pub agent_source: &'static str,
    pub state: State,
    pub done: bool,
    pub rule_id: Option<String>,
    pub rule_source: &'static str,
    pub region: Option<String>,
    pub snippet: Option<String>,
    pub description: Option<String>,
    pub evaluated: Vec<Value>,
    pub warning: Option<String>,
}

impl Explanation {
    pub fn blocked_error(&self) -> Option<String> {
        (self.state == State::Blocked).then(|| json!({
            "ok": false,
            "code": "agent_blocked",
            "role": self.role,
            "state": self.state,
            "rule_id": self.rule_id,
            "snippet": self.snippet,
            "message": "The agent is waiting for approval or input. Use explain_agent_state or ask the user to handle it. Telegram: /press or /cancel."
        }).to_string())
    }
}

fn evaluate(role: &str, agent: &'static str, agent_source: &'static str,
    rules: &Rules, screen: &str, title: &str) -> Explanation {
    let mut best: Option<(&Rule, String)> = None;
    let mut evaluated = Vec::new();
    for r in &rules.manifest.rules {
        let text = region_text(screen, title, &r.region);
        let hit = matches_rule(r, &text);
        evaluated.push(json!({"id": r.id, "matched": hit, "region": r.region, "state": r.state}));
        if hit && best.as_ref().map_or(true, |(b, _)|
            (r.priority, r.state.rank()) > (b.priority, b.state.rank())) {
            // Return only matching lines, not the entire terminal or history.
            let mut terms: Vec<&str> = r.any.iter().chain(&r.all).chain(&r.line_any)
                .chain(&r.last_any).chain(&r.ends_with).map(String::as_str).collect();
            terms.extend(r.contains.as_deref());
            let snippet: String = text.lines().filter(|line| terms.iter().any(|term|
                line.to_lowercase().contains(&term.to_lowercase())))
                .map(|line| line.chars().take(120).collect::<String>())
                .collect::<Vec<_>>().join("\n").chars().take(240).collect();
            best = Some((r, snippet));
        }
    }
    let (state, rule_id, region, snippet, description) = match best {
        Some((r, snippet)) => (r.state, Some(r.id.clone()), Some(r.region.clone()), Some(snippet), Some(r.description.clone())),
        None => (State::Unknown, None, None, None, None),
    };
    Explanation { role: role.into(), agent, agent_source, state, done: false, rule_id,
        rule_source: rules.source, region, snippet, description, evaluated, warning: rules.warning.clone() }
}

/// A paste succeeded but its subsequent submission did not. Do not erase
/// input with Ctrl+C/Esc: those keys may answer a modal. The user must inspect
/// the pane and clear or explicitly submit the residual text before retrying.
pub fn after_paste(error: String, enter_sent: bool) -> String {
    let mut detail = serde_json::from_str::<Value>(&error)
        .ok().filter(Value::is_object).unwrap_or_else(|| json!({}));
    let blocked = detail["code"] == "agent_blocked";
    detail["ok"] = json!(false);
    detail["code"] = json!(if blocked { "agent_blocked_after_paste" } else { "submission_failed_after_paste" });
    detail["pasted"] = json!(true);
    detail["enter_sent"] = json!(enter_sent);
    detail["message"] = json!(if enter_sent {
        "Text was pasted and an Enter was sent, but the remaining submission step failed. Delivery is uncertain. Inspect the pane before any retry; do not blindly press Enter."
    } else {
        "Text was pasted but Enter was not successfully sent. Residual text may remain in the input. Inspect and clear it or explicitly submit it before retrying; do not blindly press Enter or resend."
    });
    detail.to_string()
}

pub fn is_after_paste(error: &str) -> bool {
    serde_json::from_str::<Value>(error).ok().is_some_and(|v|
        matches!(v["code"].as_str(), Some("agent_blocked_after_paste" | "submission_failed_after_paste")))
}

/// The caller owns the PTY writer lock. Evaluate immediately before writing,
/// but do not hold the screen mutex during blocking OS I/O: the reader
/// must remain able to drain the child. No await between check and write.
pub fn guarded_write<W: std::io::Write + ?Sized>(
    screen: &std::sync::Mutex<Model>, role: &str, agent: &'static str,
    source: &'static str, rules: &Rules, writer: &mut W, bytes: &[u8],
) -> Result<(), String> {
    {
        let mut model = screen.lock().unwrap_or_else(|e| e.into_inner());
        let active = model.active();
        if let Some(error) = model.evaluate(role, agent, source, rules, active, None).blocked_error() {
            return Err(error);
        }
    }
    writer.write_all(bytes).and_then(|_| writer.flush()).map_err(|e| e.to_string())?;
    // Automated delivery is not evidence that the user saw the completed turn.
    Ok(())
}

/// A PTY owns exactly one screen for its entire lifetime, including orphan adoption.
/// Raw chunks are fed in the reader before being forwarded to the hub pump, so
/// the last-moment guard does not depend on the pump acquiring SessionStore locks.
pub struct Model {
    parser: vt100::Parser,
    last: State,
    done: bool,
    dirty: bool,
    active: bool,
}

impl Model {
    pub fn new(rows: u16, cols: u16) -> Self {
        Self { parser: vt100::Parser::new(rows.max(2), cols.max(4), 0),
            last: State::Unknown, done: false, dirty: false, active: false }
    }
    pub fn feed(&mut self, bytes: &[u8]) {
        let (rows, cols) = self.parser.screen().size();
        let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.parser.process(bytes);
        }));
        if ok.is_err() {
            log::warn!("[agent_detection] vt100 parser panicked on feed; resetting parser ({rows}x{cols})");
            self.parser = vt100::Parser::new(rows.max(2), cols.max(4), 0);
        }
        self.dirty = true;
    }
    pub fn resize(&mut self, rows: u16, cols: u16) {
        let r = rows.max(2);
        let c = cols.max(4);
        let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.parser.set_size(r, c);
        }));
        if ok.is_err() {
            log::warn!("[agent_detection] vt100 parser panicked on resize; resetting parser ({r}x{c})");
            self.parser = vt100::Parser::new(r, c, 0);
        }
        self.dirty = true;
    }
    #[allow(dead_code)]
    pub fn rebuild<'a>(&mut self, rows: u16, cols: u16, chunks: impl IntoIterator<Item = &'a str>) {
        self.parser = vt100::Parser::new(rows.max(2), cols.max(4), 0);
        for chunk in chunks { self.feed(chunk.as_bytes()); }
        self.dirty = true;
    }
    pub fn dirty(&self) -> bool { self.dirty }
    pub fn seen(&mut self) { self.done = false; }
    pub fn active(&self) -> bool { self.active }
    pub fn set_active(&mut self, active: bool) {
        self.active = active;
        if active { self.seen(); }
    }
    pub fn evaluate(&mut self, role: &str, agent: &'static str, source: &'static str,
        rules: &Rules, active: bool, sample: Option<&str>) -> Explanation {
        if let Some(sample) = sample {
            let mut parser = vt100::Parser::new(200, 240, 0);
            parser.process(sample.replace("\r\n", "\n").replace('\n', "\r\n").as_bytes());
            return evaluate(role, agent, source, rules, &parser.screen().contents(), parser.screen().title());
        }
        self.set_active(active);
        let mut result = evaluate(role, agent, source, rules, &self.parser.screen().contents(), self.parser.screen().title());
        if self.last == State::Working && result.state == State::Idle && !active {
            self.done = true;
        }
        if active || matches!(result.state, State::Working | State::Blocked) {
            self.done = false;
        }
        self.last = result.state;
        self.dirty = false;
        if result.state == State::Idle && self.done {
            result.state = State::Done;
            result.done = true;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(agent: &'static str, text: &str) -> Explanation {
        let rules = Rules::load(agent, None);
        evaluate("fixture", agent, "fixture", &rules, text, "")
    }

    #[test]
    fn reconstructed_cli_screens_need_mac_validation() {
        let cases = [
            ("claude", "Do you want to proceed?\n❯ 1. Yes\nEsc to cancel", "Which option do you prefer?\nEnter to select", "esc to interrupt", "? for shortcuts"),
            ("codex", "Would you like to run the following command?\n1. Yes\nPress enter to confirm", "Question\nEnter to submit", "esc to interrupt", "? for shortcuts"),
            ("opencode", "Permission required\nAllow once\nReject", "Question\nSubmit answers", "esc interrupt", "tab agents"),
            ("agy", "Allow this action?\nAllow\n↑/↓ Navigate · tab Amend", "Choose an option\n↑/↓ Navigate · tab Amend", "esc to interrupt", "Type your message"),
        ];
        for (agent, approval, question, working, idle) in cases {
            let result = sample(agent, approval);
            assert_eq!(result.state, State::Blocked, "{agent}");
            assert!(result.rule_id.is_some() && result.snippet.is_some());
            assert_eq!(result.rule_source, "builtin");
            assert_eq!(sample(agent, question).state, State::Blocked);
            assert_eq!(sample(agent, working).state, State::Working);
            assert_eq!(sample(agent, idle).state, State::Idle);
            assert_eq!(sample(agent, "unrecognized text").state, State::Unknown);
            assert_eq!(sample(agent, &format!("{approval}\n{idle}")).state, State::Idle);
            assert_ne!(sample(agent, &format!("> {approval}")).state, State::Blocked);
        }
        assert_eq!(sample("shell", "user@host %").state, State::Idle);
        assert_eq!(sample("shell", "Permission required").state, State::Unknown);
    }

    #[test]
    fn reconstructed_review_modal_variants_need_mac_validation() {
        // Independently reconstructed from review feedback and reported CLI UI
        // wording; no third-party detection manifests or implementation copied.
        let blocked = [
            ("claude", "Do you want to make this edit to a.ts?\n❯ 1. Yes\n2. No\nEsc to cancel · Tab to amend", "claude-approval"),
            ("claude", "Would you like to proceed?\n❯ 1. Yes, execute the plan\n2. No\nctrl+g to edit in nano", "claude-plan-approval"),
            ("claude", "The plan is ready. Would you like to proceed?\n1. Yes\n2. No\nEnter to continue · Esc to cancel", "claude-plan-approval"),
            ("claude", "WARNING: Claude Code running in Bypass Permissions mode\n❯ No, exit\nYes, I accept\nEnter to confirm · Esc to cancel", "claude-bypass-warning"),
            ("claude", "Quick safety check: Is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder\n2. No, exit\nEnter to confirm · Esc to cancel", "claude-folder-trust"),
            ("codex", "Do you trust the contents of this directory?\n› 1. Yes, continue\n2. No, quit\nPress enter to continue", "codex-directory-trust"),
            ("opencode", "△ Permission required\nAllow once\nAlways allow\nReject", "opencode-approval"),
            ("opencode", "△ Permission required\nAllow once\nAlways allow\nReject\nenter confirm · esc cancel", "opencode-permission-controls"),
            ("agy", "Requesting permission for: echo test\n1. Yes\n2. No\n↑/↓ Navigate · tab Amend", "agy-permission-request"),
            ("agy", "Requesting permission for:\necho test\n1. Yes\n2. No\n↑/↓ Navigate · tab Amend\nesc to cancel", "agy-permission-request"),
            ("agy", "Trust this workspace?\n> Yes, I trust this folder\nNo, exit\n↑/↓ Navigate · enter Confirm", "agy-folder-trust"),
        ];
        for (agent, screen, id) in blocked {
            let result = sample(agent, screen);
            assert_eq!(result.state, State::Blocked, "{agent}: {screen}");
            assert_eq!(result.rule_id.as_deref(), Some(id));
            let footer = match agent {
                "opencode" => "tab agents",
                _ => "? for shortcuts",
            };
            // Historic modal text above a normal prompt must not block.
            assert_eq!(sample(agent, &format!("{screen}\n> normal draft\n{footer}")).state,
                State::Idle, "stale modal: {screen}");
        }
        assert_eq!(sample("agy", "Generating...\nesc to cancel").state, State::Working);
        assert_eq!(sample("agy", ">\n? for shortcuts").state, State::Idle);
        assert_ne!(sample("claude", "> Do you want to make this edit to a.ts?\n? for shortcuts").state, State::Blocked);
        assert_ne!(sample("opencode", "> Permission required\n tab agents").state, State::Blocked);
        assert_ne!(sample("agy", "> Requesting permission for: test\n? for shortcuts").state, State::Blocked);
    }

    #[test]
    fn override_priority_title_and_bad_fallback() {
        let home = std::env::temp_dir().join(format!("deck-detection-{}", uuid::Uuid::new_v4()));
        let dir = home.join(".koolo-deck/agent-detection");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("claude.toml");
        let raw = r#"
[[rules]]
id = "working"
state = "working"
priority = 5
region = "osc_title"
contains = "approval"
description = "working"
[[rules]]
id = "blocked"
state = "blocked"
priority = 5
region = "osc_title"
contains = "approval"
description = "blocked"
"#;
        std::fs::write(&path, raw).unwrap();
        let rules = Rules::load("claude", Some(&home));
        assert_eq!(rules.source, "override");
        let result = evaluate("fixture", "claude", "fixture", &rules, "", "approval");
        assert_eq!(result.state, State::Blocked);
        assert_eq!(result.rule_id.as_deref(), Some("blocked"));
        assert_eq!(result.region.as_deref(), Some("osc_title"));
        assert_eq!(result.snippet.as_deref(), Some("approval"));
        assert_eq!(evaluate("fixture", "claude", "fixture", &rules, "? for shortcuts", "").state, State::Unknown);
        std::fs::write(&path, "invalid = [").unwrap();
        let rules = Rules::load("claude", Some(&home));
        assert_eq!(rules.source, "builtin");
        assert!(rules.warning.is_some());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn agent_identity_prefers_foreground_and_unwraps_deck_prelude() {
        assert_eq!(identify(Some("claude"), "codex"), ("claude", "foreground"));
        assert_eq!(identify(Some("node"), "hash -r 2>/dev/null; cd /tmp || cd; codex --foo"), ("codex", "launch_command"));
        assert_eq!(identify(None, "cd /tmp && agy"), ("agy", "launch_command"));
        assert_eq!(identify(None, "echo codex"), ("shell", "fallback"));
    }

    #[test]
    fn guarded_write_zero_bytes_then_retry_and_user_input() {
        use std::io::Write;
        let rules = Rules::load("claude", None);
        let model = std::sync::Mutex::new(Model::new(24, 100));
        model.lock().unwrap().feed("Do you want to proceed?\r\n1. Yes\r\nEsc to cancel".as_bytes());
        let mut writer = Vec::new();
        let error = guarded_write(&model, "fixture", "claude", "fixture", &rules, &mut writer, b"payload\r").unwrap_err();
        assert!(error.contains("agent_blocked"));
        assert!(writer.is_empty());
        // Explicit user keys intentionally bypass the guard.
        writer.write_all(b"\r\x1b").unwrap();
        assert_eq!(&writer, b"\r\x1b");
        writer.clear();
        for screen in ["? for shortcuts", "esc to interrupt", "unrecognized text"] {
            model.lock().unwrap().feed(b"\x1b[2J\x1b[H");
            model.lock().unwrap().feed(screen.as_bytes());
            guarded_write(&model, "fixture", "claude", "fixture", &rules, &mut writer, b"payload\r").unwrap();
        }
        assert_eq!(&writer, b"payload\rpayload\rpayload\r");
    }

    #[test]
    fn blocked_after_paste_reports_residual_input_without_enter() {
        let rules = Rules::load("claude", None);
        let model = std::sync::Mutex::new(Model::new(24, 100));
        model.lock().unwrap().feed(b"? for shortcuts");
        let mut writer = Vec::new();
        let paste = b"\x1b[200~draft text\x1b[201~";
        guarded_write(&model, "fixture", "claude", "fixture", &rules, &mut writer, paste).unwrap();
        // Simulate the terminal retaining the pasted draft while a modal appears.
        model.lock().unwrap().feed(b"\x1b[2J\x1b[H> draft text\r\nDo you want to proceed?\r\n1. Yes\r\nEsc to cancel");
        let error = guarded_write(&model, "fixture", "claude", "fixture", &rules, &mut writer, b"\r").map_err(|e| after_paste(e, false)).unwrap_err();
        let detail: Value = serde_json::from_str(&error).unwrap();
        assert_eq!(detail["code"], "agent_blocked_after_paste");
        assert_eq!(detail["pasted"], true);
        assert_eq!(detail["enter_sent"], false);
        assert_eq!(detail["role"], "fixture");
        assert_eq!(writer.as_slice(), paste);
        assert!(model.lock().unwrap().parser.screen().contents().contains("draft text"));
        assert!(is_after_paste(&error));
        let second = after_paste(json!({"code":"agent_blocked"}).to_string(), true);
        assert_eq!(serde_json::from_str::<Value>(&second).unwrap()["enter_sent"], true);
    }

    #[test]
    fn automated_write_does_not_mark_done_seen() {
        let rules = Rules::load("claude", None);
        let model = std::sync::Mutex::new(Model::new(24, 80));
        {
            let mut m = model.lock().unwrap();
            m.feed(b"esc to interrupt");
            assert_eq!(m.evaluate("fixture", "claude", "fixture", &rules, false, None).state, State::Working);
            m.feed(b"\x1b[2J\x1b[H? for shortcuts");
            assert_eq!(m.evaluate("fixture", "claude", "fixture", &rules, false, None).state, State::Done);
        }
        let mut writer = Vec::new();
        guarded_write(&model, "fixture", "claude", "fixture", &rules, &mut writer, b"automatic").unwrap();
        let mut m = model.lock().unwrap();
        assert_eq!(m.evaluate("fixture", "claude", "fixture", &rules, false, None).state, State::Done);
        m.seen();
        assert_eq!(m.evaluate("fixture", "claude", "fixture", &rules, false, None).state, State::Idle);
    }

    #[test]
    fn transition_done_seen_and_ansi_replay() {
        let rules = Rules::load("claude", None);
        let mut model = Model::new(24, 80);
        model.feed(b"esc to interrupt");
        assert_eq!(model.evaluate("fixture", "claude", "fixture", &rules, false, None).state, State::Working);
        model.feed(b"\x1b[2J\x1b[H? for shortcuts");
        assert_eq!(model.evaluate("fixture", "claude", "fixture", &rules, false, None).state, State::Done);
        model.seen();
        assert_eq!(model.evaluate("fixture", "claude", "fixture", &rules, false, None).state, State::Idle);
        model.rebuild(24, 80, ["\x1b]2;test\x07", "esc to interrupt"]);
        assert_eq!(model.parser.screen().title(), "test");
        assert_eq!(model.evaluate("fixture", "claude", "fixture", &rules, true, None).state, State::Working);
    }
}
