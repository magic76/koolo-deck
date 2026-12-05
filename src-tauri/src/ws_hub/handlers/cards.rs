// show_card — replaces pty-server/handlers/meta.ts show_card arm.
//
// The TS version POSTs to a local notch-helper HTTP server which renders
// the card in a transparent overlay window. In ws_hub we don't have that
// helper, so we broadcast a `card:show` event to all WS clients (the
// renderer picks it up and can render the card in-app).

use serde_json::{json, Value};

use crate::ws_hub::session::SessionStore;

pub async fn handle_show_card(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let component = params
        .get("component")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let html = params
        .get("html")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let props = params.get("props").cloned().unwrap_or(Value::Null);
    let title = params
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let payload = json!({
        "type": "card:show",
        "component": component,
        "html": html,
        "props": props,
        "title": title,
    });
    store.broadcast_json(&payload).await;
    Ok(json!({ "ok": true }))
}
