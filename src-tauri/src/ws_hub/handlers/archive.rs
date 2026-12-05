// read_session_archive — cold + hot buffer combined read.
//
// Cold tier: ~/.koolo-deck/archive/<sessionId>.jsonl (evicted chunks).
// Hot tier:  TerminalRecord.output_buffer (in-RAM ring).
// Concatenated in chronological order: cold first, then hot.

use serde_json::{json, Value};

use crate::ws_hub::archive;
use crate::ws_hub::session::SessionStore;

pub async fn handle_read_session_archive(
    params: &Value,
    store: &SessionStore,
) -> Result<Value, String> {
    let role = params.get("role").and_then(|v| v.as_str()).unwrap_or("");
    if role.is_empty() {
        return Err("read_session_archive: missing role".into());
    }
    let rec = store
        .find_by_role(role)
        .await
        .ok_or_else(|| format!("no terminal for role '{role}'"))?;

    let max_bytes = params
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(64 * 1024)
        .clamp(1024, 512 * 1024) as usize;
    let cold = archive::read_archive(&rec.session_id);
    let hot = rec.output_buffer.lock().await.clone();

    let hot_text = hot.iter().cloned().collect::<String>();
    let archive = tail_bytes(&(cold.join("") + &hot_text), max_bytes);
    let stats = json!({
        "bytes": cold.iter().map(|chunk| chunk.len()).sum::<usize>(),
        "rotatedBytes": 0,
    });

    Ok(json!({ "role": role, "archive": archive, "stats": stats }))
}

fn tail_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut start = input.len().saturating_sub(max_bytes);
    while start < input.len() && !input.is_char_boundary(start) {
        start += 1;
    }
    input[start..].to_string()
}
