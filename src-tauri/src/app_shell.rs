// Tier 4: window reload helper.
// Full app menu + tray deferred to Tier 7 (packaging).

#[tauri::command]
pub async fn reload_webview(
    app: tauri::AppHandle,
    _args: Option<serde_json::Value>,
) -> Result<(), String> {
    use tauri::Manager;
    let win = app.get_webview_window("main").ok_or("no main window")?;
    win.eval("location.reload()").map_err(|e| e.to_string())
}
