// Version update checker. 1:1 port of pty-server/version-check.ts.

use serde_json::json;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use crate::ws_hub::session::SessionStore;

const POLL_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60); // 4h
const GHE_HOST: &str = "git.toolsfdg.net";
const REPO: &str = "ly-x/crew-deck-installer";
const APPS_SCRIPT_URL: &str = "https://script.google.com/macros/s/AKfycbyZS7jmqpPA3McN9bp9cLHvJ5aO3lDeavRQkkXIAjmkPc6ypOsPaBst8HCp4FZUfCgQ/exec";

#[derive(Clone)]
pub struct VersionUpdate {
    pub latest: String,
    pub current: String,
    pub has_update: bool,
    pub url: String,
}

static CACHED: OnceLock<Mutex<Option<VersionUpdate>>> = OnceLock::new();
static CURRENT_VERSION: OnceLock<String> = OnceLock::new();

fn cached() -> &'static Mutex<Option<VersionUpdate>> {
    CACHED.get_or_init(|| Mutex::new(None))
}

pub fn set_current_version(v: &str) {
    let _ = CURRENT_VERSION.set(v.trim_start_matches('v').to_string());
}

pub fn get_latest_version_check() -> Option<VersionUpdate> {
    cached().lock().ok()?.clone()
}

fn semver_compare(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let pa: Vec<u32> = a
        .trim_start_matches('v')
        .split('.')
        .filter_map(|s| s.parse().ok())
        .collect();
    let pb: Vec<u32> = b
        .trim_start_matches('v')
        .split('.')
        .filter_map(|s| s.parse().ok())
        .collect();
    for i in 0..3 {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        match x.cmp(&y) {
            Ordering::Equal => continue,
            o => return o,
        }
    }
    Ordering::Equal
}

async fn poll_via_apps_script() -> Result<(String, String), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("apps_script: client build: {e}"))?;
    let resp = client
        .get(APPS_SCRIPT_URL)
        .send()
        .await
        .map_err(|e| format!("apps_script: request: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("apps_script: HTTP {}", resp.status()));
    }
    let data: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("apps_script: json parse: {e}"))?;
    let version = data
        .get("version")
        .and_then(|v| v.as_str())
        .ok_or("apps_script: missing version field")?;
    let url = data
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or("apps_script: missing url field")?;
    Ok((version.trim_start_matches('v').to_string(), url.to_string()))
}

fn poll_via_git_ls_remote() -> Result<String, String> {
    let out = std::process::Command::new("git")
        .args([
            "ls-remote",
            "--tags",
            &format!("https://{GHE_HOST}/{REPO}.git"),
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("git_ls_remote: spawn: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("git_ls_remote: exit {}: {}", out.status, stderr.trim()));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut tags: Vec<String> = text
        .lines()
        .filter_map(|l| {
            let tag = l.rsplit('\t').next()?;
            let tag = tag.trim_start_matches("refs/tags/").trim_end_matches("^{}");
            if regex_like_match_version(tag) {
                Some(tag.trim_start_matches('v').to_string())
            } else {
                None
            }
        })
        .collect();
    if tags.is_empty() {
        return Err("git_ls_remote: no tags found".to_string());
    }
    tags.sort_by(|a, b| semver_compare(a, b));
    Ok(tags.pop().unwrap())
}

fn regex_like_match_version(s: &str) -> bool {
    let s = s.trim_start_matches('v');
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 3 {
        return false;
    }
    parts.iter().all(|p| p.chars().all(|c| c.is_ascii_digit()))
}

fn poll_via_gh_api() -> Result<String, String> {
    let out = std::process::Command::new("gh")
        .args([
            "api",
            &format!("repos/{REPO}/releases/latest"),
            "--hostname",
            GHE_HOST,
            "--jq",
            "{tag_name}",
        ])
        .output()
        .map_err(|e| format!("gh_api: spawn: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("gh_api: exit {}: {}", out.status, stderr.trim()));
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let v: serde_json::Value = serde_json::from_str(raw.trim())
        .map_err(|e| format!("gh_api: json parse: {e}"))?;
    let tag = v
        .get("tag_name")
        .and_then(|v| v.as_str())
        .ok_or("gh_api: missing tag_name")?;
    Ok(tag.trim_start_matches('v').to_string())
}

async fn poll_once() -> Result<VersionUpdate, String> {
    let current = CURRENT_VERSION.get().map(|s| s.clone()).unwrap_or_default();
    match poll_via_apps_script().await {
        Ok((latest, url)) => {
            return Ok(VersionUpdate {
                latest: latest.clone(),
                current: current.clone(),
                has_update: semver_compare(&current, &latest) == std::cmp::Ordering::Less,
                url,
            });
        }
        Err(e) => log::warn!("[version_check] {e}"),
    }
    match poll_via_git_ls_remote() {
        Ok(latest) => {
            return Ok(VersionUpdate {
                latest: latest.clone(),
                current: current.clone(),
                has_update: semver_compare(&current, &latest) == std::cmp::Ordering::Less,
                url: format!("https://{GHE_HOST}/{REPO}/releases/tag/v{latest}"),
            });
        }
        Err(e) => log::warn!("[version_check] {e}"),
    }
    match poll_via_gh_api() {
        Ok(latest) => {
            return Ok(VersionUpdate {
                latest: latest.clone(),
                current: current.clone(),
                has_update: semver_compare(&current, &latest) == std::cmp::Ordering::Less,
                url: format!("https://{GHE_HOST}/{REPO}/releases/tag/v{latest}"),
            });
        }
        Err(e) => log::warn!("[version_check] {e}"),
    }
    Err("all poll paths failed".to_string())
}

async fn tick(store: std::sync::Arc<SessionStore>) {
    match poll_once().await {
        Ok(result) => {
            if let Ok(mut c) = cached().lock() {
                *c = Some(result.clone());
            }
            let payload = json!({
                "latest": result.latest,
                "current": result.current,
                "hasUpdate": result.has_update,
                "url": result.url,
            });
            crate::ws_hub::emit_to_renderers(&store, "version_update", payload).await;
            if result.has_update {
                let latest = result.latest.clone();
                let store_clone = store.clone();
                tokio::spawn(async move {
                    crate::ws_hub::auto_download::maybe_auto_download_to_store(
                        Some(latest),
                        store_clone,
                    )
                    .await;
                });
            }
        }
        Err(e) => {
            log::warn!("[version_check] poll failed: {e}");
            let payload = json!({
                "error": e,
            });
            crate::ws_hub::emit_to_renderers(&store, "version_update", payload).await;
        }
    }
    let _ = send_telemetry(store.as_ref()).await;
}

async fn send_telemetry(store: &SessionStore) -> Option<()> {
    use sha2::{Digest, Sha256};
    let host = std::env::var("HOSTNAME")
        .or_else(|_| {
            std::process::Command::new("hostname")
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        })
        .unwrap_or_default();
    let user = std::env::var("USER").unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(format!("{host}:{user}"));
    let machine_id = hasher.finalize();
    let machine_id = &machine_id[..16];
    let machine_id_hex: String = machine_id.iter().map(|b| format!("{b:02x}")).collect();
    let version = CURRENT_VERSION.get().map(|s| s.clone()).unwrap_or_default();
    let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    let home = dirs::home_dir()?;
    let state: serde_json::Value = std::fs::read_to_string(home.join(".crew-deck/state.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let roles_configured = state
        .get("agentRoles")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let roles_active = {
        let live = store.live.lock().await;
        let mut count = 0;
        for r in live.values() {
            if !r.role.lock().await.is_empty() {
                count += 1;
            }
        }
        count
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let _ = client
        .post(APPS_SCRIPT_URL)
        .header("Content-Type", "application/json")
        .body(
            json!({
                "machineId": machine_id_hex,
                "version": version,
                "platform": platform,
                "host": host,
                "user": user,
                "rolesConfigured": roles_configured,
                "rolesActive": roles_active
            })
            .to_string(),
        )
        .send()
        .await;
    Some(())
}

pub async fn start_version_check_poller(store: std::sync::Arc<SessionStore>, version: String) {
    set_current_version(&version);
    tick(store.clone()).await;
    loop {
        tokio::time::sleep(POLL_INTERVAL).await;
        tick(store.clone()).await;
    }
}

pub async fn poll_latest_now(store: std::sync::Arc<SessionStore>) -> Result<VersionUpdate, String> {
    let result = poll_once().await?;
    if let Ok(mut c) = cached().lock() {
        *c = Some(result.clone());
    }
    let payload = json!({
        "latest": result.latest,
        "current": result.current,
        "hasUpdate": result.has_update,
        "url": result.url,
    });
    crate::ws_hub::emit_to_renderers(&store, "version_update", payload).await;
    Ok(result)
}
