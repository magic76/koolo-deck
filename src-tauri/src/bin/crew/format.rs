//! Output contract, ported from the TS CLI:
//!   default → pretty JSON on stdout (2-space indent, pipe-friendly)
//!   --bare  → plain text, keys as `key: value` with nested blocks indented
//!
//! Kept byte-for-byte compatible because agents already pipe this into jq and
//! grep — and because CLAUDE.md documents the shapes.

use serde_json::Value;

pub fn write_out(data: &Value, bare: bool) {
    if bare {
        println!("{}", format_bare(Some(data)));
    } else {
        println!("{}", serde_json::to_string_pretty(data).unwrap_or_default());
    }
}

/// Mirrors the TS formatBare. A value of `None` is the JS `null`/`undefined`
/// case, which prints as an empty line rather than "null".
pub fn format_bare(v: Option<&Value>) -> String {
    let Some(v) = v else { return String::new() };
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Array(items) => items
            .iter()
            .map(|x| format_bare(Some(x)))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(map) => {
            let mut lines: Vec<String> = Vec::new();
            for (k, val) in map {
                match val {
                    // typeof null === 'object' in JS, but the entry is skipped
                    // before that test ever runs.
                    Value::Null => continue,
                    // Arrays take the block form too: `typeof [] === 'object'`.
                    Value::Object(_) | Value::Array(_) => {
                        lines.push(format!("{k}:"));
                        let sub = format_bare(Some(val))
                            .split('\n')
                            .map(|l| format!("  {l}"))
                            .collect::<Vec<_>>()
                            .join("\n");
                        lines.push(sub);
                    }
                    _ => lines.push(format!("{k}: {}", format_bare(Some(val)))),
                }
            }
            lines.join("\n")
        }
    }
}
