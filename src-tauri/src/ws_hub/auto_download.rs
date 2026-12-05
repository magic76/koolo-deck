// Auto-download update. 1:1 port of pty-server/auto-download.ts.
// Resolves bundle URL (Apps Script primary + GHE fallback), curl-downloads
// to /tmp/crew-deck-update/crew-deck-v<version>.zip (matches Electron-era
// path — keeps the auto-download artifacts in a stable staging location
// the user doesn't see in their Downloads folder), polls size for
// progress, broadcasts state via callback.

use serde_json::json;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const APPS_SCRIPT_URL: &str = "https://script.google.com/macros/s/AKfycbyZS7jmqpPA3McN9bp9cLHvJ5aO3lDeavRQkkXIAjmkPc6ypOsPaBst8HCp4FZUfCgQ/exec";
const GHE_HOST: &str = "git.toolsfdg.net";
const REPO: &str = "ly-x/crew-deck-installer";
// GHE fallback asset name. Must match what release.sh uploads:
// `crew-deck-<version>-arm64-bundle.zip` (lowercase, hyphenated, URL-safe).
// Apps Script primary path (below) returns a transfer.toolsfdg.net URL
// instead, so this only fires when Apps Script is down.
const ASSET_SLUG: &str = "crew-deck";

static STARTED: Mutex<bool> = Mutex::new(false);

pub fn is_started() -> bool {
    *STARTED.lock().unwrap()
}

async fn resolve_bundle_url(latest: Option<&str>) -> Option<(String, String)> {
    // Apps Script is primary — it returns the public no-auth transfer URL.
    // The GHE release download URL is private (needs auth) and would yield
    // a login HTML page instead of the zip when curled unauthenticated, so
    // only use it as last-resort fallback when Apps Script is unreachable.
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let resp = client.get(APPS_SCRIPT_URL).send().await.ok()?;
    if resp.status().is_success() {
        let data: serde_json::Value = resp.json().await.ok()?;
        let url = data.get("url").and_then(|v| v.as_str())?.to_string();
        let version = data
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .trim_start_matches('v')
            .to_string();
        return Some((url, version));
    }
    // Fallback: GHE release asset (will only work if the user has gh auth
    // configured; otherwise curl gets the GHE login HTML — caller should
    // surface the error to the user via send("error")).
    if let Some(latest) = latest {
        let url = format!(
            "https://{GHE_HOST}/{REPO}/releases/download/v{latest}/{ASSET_SLUG}-{latest}-arm64-bundle.zip"
        );
        return Some((url, latest.to_string()));
    }
    None
}

pub async fn maybe_auto_download(
    latest: Option<String>,
    broadcaster: Arc<dyn Fn(&serde_json::Value) + Send + Sync>,
) {
    if *STARTED.lock().unwrap() {
        return;
    }
    *STARTED.lock().unwrap() = true;

    let send = |stage: &str, detail: Option<&str>| {
        let mut payload = json!({ "type": "update_progress", "stage": stage });
        if let Some(d) = detail {
            payload["detail"] = json!(d);
        }
        broadcaster(&payload);
    };

    let result = do_download(latest.as_deref(), &send).await;
    if let Err(e) = result {
        send("error", Some(&e));
    }
    *STARTED.lock().unwrap() = false;
}

/// Store-backed variant: broadcast update_progress frames via the
/// SessionStore's broadcast_json (the same channel the renderer's
/// version-chip store subscribes to). Used by the manual `update_download`
/// Tauri command so progress reaches the chip without a per-call closure.
pub async fn maybe_auto_download_to_store(
    latest: Option<String>,
    store: std::sync::Arc<crate::ws_hub::session::SessionStore>,
) {
    let broadcaster: Arc<dyn Fn(&serde_json::Value) + Send + Sync> =
        Arc::new(move |payload: &serde_json::Value| {
            let payload = payload.clone();
            let store = store.clone();
            tokio::spawn(async move {
                store.broadcast_json(&payload).await;
            });
        });
    maybe_auto_download(latest, broadcaster).await;
}

async fn do_download(
    latest: Option<&str>,
    send: &impl Fn(&str, Option<&str>),
) -> Result<(), String> {
    let (url, version) = resolve_bundle_url(latest).await.ok_or_else(|| {
        "Could not resolve bundle URL (Apps Script down AND no GHE credential)".to_string()
    })?;
    send("resolved", Some(&version));

    // Match Electron-era staging path: /tmp/crew-deck-update/crew-deck-v<version>.zip.
    // Stable location invisible to the user's Downloads folder; update_apply_swap
    // scans the same path.
    let staging = std::path::Path::new("/tmp/crew-deck-update");
    let _ = std::fs::create_dir_all(staging);
    let zip_path = staging.join(format!("crew-deck-v{version}.zip"));
    if zip_path.exists() {
        send("exists", Some(&version));
        return Ok(());
    }

    send("downloading", Some(&url));
    let mut child = tokio::process::Command::new("curl")
        .args(["-L", "-sS", "--fail", "-o"])
        .arg(&zip_path)
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("curl spawn: {e}"))?;

    let mut last_size: u64 = 0;
    let mut interval = tokio::time::interval(Duration::from_millis(1000));
    let mut child_done = false;
    while !child_done {
        tokio::select! {
            _ = interval.tick() => {
                if let Ok(meta) = std::fs::metadata(&zip_path) {
                    let size = meta.len();
                    if size > last_size {
                        let _ = send;
                        send("progress", Some(&format!("{:.1} MB", size as f64 / 1_048_576.0)));
                        last_size = size;
                    }
                }
            }
            status = child.wait() => {
                child_done = true;
                let code = status.map_err(|e| format!("curl wait: {e}"))?.code().unwrap_or(-1);
                if code != 0 {
                    let _ = std::fs::remove_file(&zip_path);
                    return Err(format!("curl download exited with code {code}"));
                }
            }
        }
    }

    if !zip_path.exists() {
        return Err("Download did not produce a file.".to_string());
    }
    // Validate the file is actually a zip, not an HTML error page (GHE
    // private URL yields login HTML when curled without auth). PK zip
    // signature is b'PK\x03\x04'.
    let mut head = [0u8; 4];
    use std::io::Read;
    if let Ok(mut f) = std::fs::File::open(&zip_path) {
        let _ = f.read_exact(&mut head);
    }
    if head != [b'P', b'K', 0x03, 0x04] {
        let _ = std::fs::remove_file(&zip_path);
        return Err(format!("Downloaded file is not a zip (first 4 bytes: {:?}). URL probably returned HTML error page.", head));
    }
    send("downloaded", Some(&version));
    Ok(())
}
