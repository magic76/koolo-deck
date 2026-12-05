use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[tauri::command]
pub fn list_opencode_models() -> Result<Value, String> {
    let mut command = Command::new("opencode");
    command
        .arg("models")
        .env("PATH", cli_path())
        .stdin(Stdio::null());

    let output = match command.output() {
        Ok(output) => output,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(json!({ "ok": false, "error": "opencode not found" }));
        }
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("failed to spawn opencode models: {error}"),
            }));
        }
    };

    let text = String::from_utf8_lossy(&output.stdout);
    let models: Vec<String> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("Available") && !line.starts_with('['))
        .map(ToString::to_string)
        .collect();
    if models.is_empty() {
        Ok(json!({ "ok": false, "error": "opencode returned no models" }))
    } else {
        Ok(json!({ "ok": true, "models": models, "tiers": {} }))
    }
}

#[tauri::command]
pub fn extension_path() -> Result<Value, String> {
    Ok(json!({ "path": path_string(&extension_dist_dir()?) }))
}

#[tauri::command]
pub fn extension_reveal(target_path: Option<String>) -> Result<Value, String> {
    let fallback = extension_dist_dir()?;
    let target = target_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or(fallback);
    let status = Command::new("open")
        .arg(&target)
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(json!({ "ok": true }))
    } else {
        Ok(json!({
            "ok": false,
            "error": format!("open exited with status: {status}"),
        }))
    }
}

#[tauri::command]
pub fn extension_copy_to(args: Value) -> Result<Value, String> {
    // The crewDeckAPI bridge wraps the payload as `{ args: <destDir string> }`,
    // so the param must be named `args`; a `dest_dir: String` param is never
    // populated and Tauri rejects the invoke before the body runs (Copy fails).
    let dest_dir = args.get("args").unwrap_or(&args).as_str().unwrap_or("").to_string();
    let dest = PathBuf::from(dest_dir.trim());
    if dest.as_os_str().is_empty() {
        return Ok(json!({ "ok": false, "error": "destDir required" }));
    }
    if !dest.exists() {
        return Ok(json!({
            "ok": false,
            "error": format!("folder not found: {}", dest.display()),
        }));
    }
    if !dest.is_dir() {
        return Ok(json!({
            "ok": false,
            "error": format!("not a directory: {}", dest.display()),
        }));
    }

    let target = dest.join("crew-extension");
    match copy_dir_all(&extension_dist_dir()?, &target) {
        Ok(()) => Ok(json!({ "ok": true, "path": path_string(&target) })),
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

fn cli_path() -> String {
    let mut entries = Vec::new();
    if let Ok(path) = env::var("PATH") {
        entries.push(path);
    }
    if let Ok(user) = env::var("USER") {
        entries.push(format!("/Users/{user}/.local/bin"));
    }
    entries.push("/opt/homebrew/bin".to_string());
    entries.push("/usr/local/bin".to_string());
    entries.join(":")
}

/// The repo's build in dev; on an installed app, the copy bundled into
/// Resources (`cargo tauri build` puts `../extension/dist/**` under `_up_/`).
/// repo_root() alone is this build machine's path: every other Mac showed it in
/// Settings and failed to copy from a folder that does not exist there.
fn extension_dist_dir() -> Result<PathBuf, String> {
    let dev = repo_root()?.join("extension/dist");
    if dev.join("manifest.json").exists() {
        return Ok(dev);
    }
    let bundled = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.join("../Resources/_up_/extension/dist")))
        .filter(|p| p.join("manifest.json").exists());
    bundled.ok_or_else(|| "the Chrome extension is not bundled with this build".to_string())
}

fn repo_root() -> Result<PathBuf, String> {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| {
            format!(
                "cannot resolve repo root from {}",
                env!("CARGO_MANIFEST_DIR")
            )
        })
}

fn copy_dir_all(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_all(&source_path, &target_path)?;
        } else if file_type.is_file() {
            fs::copy(&source_path, &target_path)?;
        }
    }
    Ok(())
}

fn path_string(path: &Path) -> String {
    path.display().to_string()
}
