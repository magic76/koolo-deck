//! `crew cost` — token spend estimate per project, read straight off the local
//! Claude transcripts. No hub round-trip (the TS version had `skipConnect` for
//! the same reason).
//!
//! The pricing table lives here rather than in the app because this is an
//! estimate from transcripts, not billing: it exists so an agent can see which
//! project is burning spend without opening the Token Usage page.

use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

struct Rates {
    input: f64,
    output: f64,
    cache_write: f64,
    cache_read: f64,
}

const RATES: &[(&str, Rates)] = &[
    ("claude-opus-4", Rates { input: 5.0, output: 25.0, cache_write: 6.25, cache_read: 0.5 }),
    ("claude-sonnet-4", Rates { input: 3.0, output: 15.0, cache_write: 3.75, cache_read: 0.3 }),
    ("claude-haiku-4", Rates { input: 1.0, output: 5.0, cache_write: 1.25, cache_read: 0.1 }),
    ("claude-", Rates { input: 3.0, output: 15.0, cache_write: 3.75, cache_read: 0.3 }),
    ("gpt-4o", Rates { input: 2.5, output: 10.0, cache_write: 2.5, cache_read: 1.25 }),
    ("codex", Rates { input: 3.0, output: 15.0, cache_write: 3.75, cache_read: 0.3 }),
];

fn rate_for(model: &str) -> &'static Rates {
    let m = model.to_lowercase();
    for (prefix, rates) in RATES {
        if m.starts_with(prefix) {
            return rates;
        }
    }
    // Same default the TS used.
    &RATES[3].1
}

/// Insertion-ordered counter: JS object iteration order decides which model
/// wins a tie, so a HashMap would not be faithful.
struct ModelCounts(Vec<(String, i64)>);

impl ModelCounts {
    fn new() -> Self {
        ModelCounts(Vec::new())
    }
    fn add(&mut self, model: &str, n: i64) {
        if model.is_empty() {
            return;
        }
        match self.0.iter_mut().find(|(m, _)| m == model) {
            Some((_, c)) => *c += n,
            None => self.0.push((model.to_string(), n)),
        }
    }
    fn top(&self) -> String {
        let mut best: Option<&(String, i64)> = None;
        for entry in &self.0 {
            if best.is_none_or(|b| entry.1 > b.1) {
                best = Some(entry);
            }
        }
        best.map(|(m, _)| m.clone()).unwrap_or_default()
    }
}

struct Tokens {
    input: i64,
    cache_create: i64,
    cache_read: i64,
    output: i64,
    messages: i64,
    model: String,
    cwd: String,
}

fn read_tokens(path: &Path, since_ms: i64) -> Option<Tokens> {
    let text = fs::read_to_string(path).ok()?;
    let mut t = Tokens {
        input: 0,
        cache_create: 0,
        cache_read: 0,
        output: 0,
        messages: 0,
        model: String::new(),
        cwd: String::new(),
    };
    let mut models = ModelCounts::new();
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if t.cwd.is_empty() {
            if let Some(cwd) = entry.get("cwd").and_then(Value::as_str) {
                t.cwd = cwd.to_string();
            }
        }
        let Some(usage) = entry.get("message").and_then(|m| m.get("usage")) else {
            continue;
        };
        // A message with no parseable timestamp is dropped when a window is
        // asked for, same as before (Date.parse → NaN is falsy).
        let ts_ms = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(iso_timestamp_ms)
            .unwrap_or(0);
        if since_ms > 0 && (ts_ms == 0 || ts_ms < since_ms) {
            continue;
        }
        let n = |k: &str| usage.get(k).and_then(Value::as_i64).unwrap_or(0);
        t.input += n("input_tokens");
        t.cache_create += n("cache_creation_input_tokens");
        t.cache_read += n("cache_read_input_tokens");
        t.output += n("output_tokens");
        t.messages += 1;
        if let Some(model) = entry.get("message").and_then(|m| m.get("model")).and_then(Value::as_str) {
            models.add(model, 1);
        }
    }
    if t.messages == 0 {
        return None;
    }
    t.model = models.top();
    Some(t)
}

pub fn aggregate(span: &str) -> Value {
    let now_ms = now_ms();
    let day_ms = 24 * 60 * 60 * 1000;
    let since_ms = if span == "week" {
        now_ms - 7 * day_ms
    } else {
        // UTC midnight, not local: the company's billing panel aggregates by UTC
        // day, and local midnight drifted 8h from it for TPE users.
        now_ms / day_ms * day_ms
    };

    let Some(projects_dir) = home_dir().map(|h| h.join(".claude").join("projects")) else {
        return empty(span, since_ms);
    };
    if !projects_dir.exists() {
        return empty(span, since_ms);
    }

    let mut rows: Vec<Value> = Vec::new();
    let mut total_usd = 0.0f64;
    let mut total_tokens = 0i64;

    let Ok(entries) = fs::read_dir(&projects_dir) else {
        return empty(span, since_ms);
    };
    let mut slugs: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    // readdirSync order is whatever the filesystem hands back; sorting keeps two
    // runs of this command comparable.
    slugs.sort();

    for folder in slugs {
        let mut input = 0i64;
        let mut cache_create = 0i64;
        let mut cache_read = 0i64;
        let mut output = 0i64;
        let mut cwd_display = String::new();
        let mut models = ModelCounts::new();

        let Ok(files) = fs::read_dir(&folder) else {
            continue;
        };
        for file in files.filter_map(Result::ok) {
            let path = file.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(t) = read_tokens(&path, since_ms) else {
                continue;
            };
            input += t.input;
            cache_create += t.cache_create;
            cache_read += t.cache_read;
            output += t.output;
            models.add(&t.model, t.messages);
            if cwd_display.is_empty() && !t.cwd.is_empty() {
                cwd_display = t.cwd;
            }
        }

        let tokens = input + cache_create + cache_read + output;
        if tokens == 0 {
            continue;
        }
        let model = models.top();
        let r = rate_for(&model);
        let usd = (input as f64 * r.input
            + cache_create as f64 * r.cache_write
            + cache_read as f64 * r.cache_read
            + output as f64 * r.output)
            / 1_000_000.0;
        let project = if cwd_display.is_empty() {
            folder
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string()
        } else {
            cwd_display
        };
        rows.push(json!({
            "project": project,
            "usd": round4(usd),
            "tokens": tokens,
            "model": model,
        }));
        // The running total uses the unrounded figure, as the TS did.
        total_usd += usd;
        total_tokens += tokens;
    }

    rows.sort_by(|a, b| {
        let x = a.get("usd").and_then(Value::as_f64).unwrap_or(0.0);
        let y = b.get("usd").and_then(Value::as_f64).unwrap_or(0.0);
        y.partial_cmp(&x).unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut out = Map::new();
    out.insert("span".into(), json!(span));
    out.insert("sinceMs".into(), json!(since_ms));
    out.insert("totalUsd".into(), json!(round2(total_usd)));
    out.insert("totalTokens".into(), json!(total_tokens));
    out.insert("rows".into(), Value::Array(rows));
    Value::Object(out)
}

fn empty(span: &str, since_ms: i64) -> Value {
    let mut out = Map::new();
    out.insert("span".into(), json!(span));
    out.insert("sinceMs".into(), json!(since_ms));
    out.insert("rows".into(), Value::Array(Vec::new()));
    out.insert("totalUsd".into(), json!(0));
    out.insert("totalTokens".into(), json!(0));
    Value::Object(out)
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// `2026-09-20T12:34:56.789Z` → epoch ms. The zone suffix is ignored, which is
/// what the app's own stats do: these transcripts are written in UTC.
fn iso_timestamp_ms(timestamp: &str) -> Option<i64> {
    let date = timestamp.get(0..10)?;
    let date_ms = ymd_epoch_ms(date)?;
    if timestamp.len() < 19 {
        return Some(date_ms);
    }
    if timestamp.get(10..11) != Some("T")
        || timestamp.get(13..14) != Some(":")
        || timestamp.get(16..17) != Some(":")
    {
        return None;
    }
    let hour = timestamp.get(11..13)?.parse::<i64>().ok()?;
    let minute = timestamp.get(14..16)?.parse::<i64>().ok()?;
    let second = timestamp.get(17..19)?.parse::<i64>().ok()?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=60).contains(&second) {
        return None;
    }
    Some(date_ms + hour * 3_600_000 + minute * 60_000 + second * 1_000)
}

fn ymd_epoch_ms(date: &str) -> Option<i64> {
    let y = date.get(0..4)?.parse::<i64>().ok()?;
    let m = date.get(5..7)?.parse::<i64>().ok()?;
    let d = date.get(8..10)?.parse::<i64>().ok()?;
    if date.get(4..5) != Some("-") || date.get(7..8) != Some("-") || !(1..=12).contains(&m) {
        return None;
    }
    Some(days_from_civil(y, m, d) * 86_400_000)
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}
