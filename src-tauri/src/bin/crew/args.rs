//! Argument parsing — a port of the TS CLI's parseArgs, kept identical on
//! purpose (agents already have habits like `crew thread a b --limit=20`).

use std::collections::HashMap;

pub struct Args {
    pub command: String,
    pub positional: Vec<String>,
    pub flags: HashMap<String, String>,
}

pub fn parse(argv: &[String]) -> Args {
    let command = argv.first().cloned().unwrap_or_default();
    let mut positional = Vec::new();
    let mut flags = HashMap::new();
    let mut i = 1;
    while i < argv.len() {
        let a = argv[i].clone();
        if let Some(rest) = a.strip_prefix("--") {
            match rest.find('=') {
                // --key=value
                Some(eq) => {
                    flags.insert(rest[..eq].to_string(), rest[eq + 1..].to_string());
                }
                None => {
                    // --key value, but only when the next token is not another flag
                    match argv.get(i + 1) {
                        Some(next) if !next.starts_with("--") => {
                            flags.insert(rest.to_string(), next.clone());
                            i += 1;
                        }
                        _ => {
                            flags.insert(rest.to_string(), "true".to_string());
                        }
                    }
                }
            }
        } else {
            positional.push(a);
        }
        i += 1;
    }
    Args {
        command,
        positional,
        flags,
    }
}

impl Args {
    /// A presence flag (`--bare`, `--all`, `--raw`).
    pub fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }

    /// A flag that carries a value. A bare `--key` parses as the literal
    /// "true", which is not a value anyone meant to pass, so it reads as absent.
    pub fn value(&self, name: &str) -> Option<String> {
        self.flags
            .get(name)
            .filter(|v| !v.is_empty() && v.as_str() != "true")
            .cloned()
    }

    /// Numeric flags go out as numbers, not strings, and stay integers when the
    /// caller wrote one (`--limit=50` → `50`, not `50.0`) so the request body
    /// matches what the TS CLI used to send.
    pub fn number(&self, name: &str) -> Option<serde_json::Value> {
        let raw = self.value(name)?;
        let n = raw.parse::<f64>().ok()?;
        Some(if n.fract() == 0.0 && n.abs() < 9e15 {
            serde_json::json!(n as i64)
        } else {
            serde_json::json!(n)
        })
    }
}
