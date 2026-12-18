use serde_json::{json, Value};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output};

fn payload(args: &Value) -> &Value {
    args.get("args").unwrap_or(args)
}

fn error_value(error: impl Into<String>) -> Value {
    json!({ "ok": false, "error": error.into() })
}

fn output_text(output: Output) -> Result<String, String> {
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Err(if !stderr.is_empty() { stderr } else { stdout })
    }
}

fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .map_err(|error| format!("could not start git: {error}"))?;
    output_text(output)
}

fn expand_home(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(trimmed));
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn canonical_common_dir(cwd: &Path) -> Result<PathBuf, String> {
    let inside = git(cwd, &["rev-parse", "--is-inside-work-tree"])
        .map_err(|error| format!("could not locate a Git working tree: {error}"))?;
    if inside != "true" {
        return Err("directory is not inside a Git working tree".to_string());
    }
    let raw = git(cwd, &["rev-parse", "--git-common-dir"])?;
    let common = PathBuf::from(raw);
    let common = if common.is_absolute() {
        common
    } else {
        cwd.join(common)
    };
    fs::canonicalize(&common).map_err(|error| format!("resolve Git common directory: {error}"))
}

fn repo_from_cwd(raw_cwd: &str) -> Result<(PathBuf, PathBuf), String> {
    if raw_cwd.trim().is_empty() {
        return Err("cwd is required".to_string());
    }
    let cwd = fs::canonicalize(expand_home(raw_cwd))
        .map_err(|error| format!("resolve cwd '{}': {error}", raw_cwd.trim()))?;
    if !cwd.is_dir() {
        return Err(format!("cwd is not a directory: {}", cwd.display()));
    }
    let common_dir = canonical_common_dir(&cwd)?;
    let repo_root = common_dir
        .parent()
        .ok_or_else(|| "Git common directory has no repository parent".to_string())?
        .to_path_buf();
    Ok((repo_root, common_dir))
}

fn safe_role(raw: &str) -> String {
    if raw.trim().is_empty() {
        return "role".to_string();
    }
    let safe: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '-'
            }
        })
        .collect();
    if safe.is_empty() || safe == "." || safe == ".." {
        "role".to_string()
    } else {
        safe
    }
}

fn worktree_base(repo_root: &Path) -> Result<PathBuf, String> {
    let parent = repo_root
        .parent()
        .ok_or_else(|| "repository root has no parent directory".to_string())?;
    Ok(parent.join(".koolo-worktrees"))
}

fn repo_worktree_parent(repo_root: &Path) -> Result<PathBuf, String> {
    let name = repo_root
        .file_name()
        .ok_or_else(|| "repository root has no directory name".to_string())?;
    Ok(worktree_base(repo_root)?.join(name))
}

fn is_worktree_root(path: &Path, expected_common_dir: &Path) -> bool {
    if !path.is_dir() {
        return false;
    }
    let Ok(common_dir) = canonical_common_dir(path) else {
        return false;
    };
    if common_dir != expected_common_dir {
        return false;
    }
    let Ok(top_level) = git(path, &["rev-parse", "--show-toplevel"]) else {
        return false;
    };
    let top_level = PathBuf::from(top_level);
    let top_level = if top_level.is_absolute() {
        top_level
    } else {
        path.join(top_level)
    };
    fs::canonicalize(top_level).ok().as_deref() == Some(path)
}

fn current_branch(path: &Path) -> Result<String, String> {
    let branch = git(path, &["branch", "--show-current"])?;
    Ok(if branch.is_empty() { "HEAD".to_string() } else { branch })
}

fn ensure_worktree(cwd: &str, role: &str) -> Result<Value, String> {
    let (repo_root, common_dir) = repo_from_cwd(cwd)?;
    let branch = format!("koolo/{}", safe_role(role));
    let worktree_path = repo_worktree_parent(&repo_root)?.join(safe_role(role));
    let base = worktree_base(&repo_root)?;
    if base.exists() && fs::canonicalize(&base).map_err(|error| error.to_string())? != base {
        return Err(format!("worktree directory must not be a symlink: {}", base.display()));
    }
    if let Some(parent) = worktree_path.parent() {
        if parent.exists() && fs::canonicalize(parent).map_err(|error| error.to_string())? != parent {
            return Err(format!("repository worktree directory must not be a symlink: {}", parent.display()));
        }
    }

    if worktree_path.exists() {
        if is_worktree_root(&worktree_path, &common_dir) {
            return Ok(json!({
                "ok": true,
                "worktreePath": worktree_path.to_string_lossy(),
                "branch": current_branch(&worktree_path)?,
                "created": false
            }));
        }
        return Err(format!(
            "worktree path already exists and is not a worktree of this repository: {}",
            worktree_path.display()
        ));
    }

    let parent = worktree_path
        .parent()
        .ok_or_else(|| "worktree path has no parent".to_string())?;
    fs::create_dir_all(parent).map_err(|error| format!("create worktree directory: {error}"))?;

    // Refuse a symlinked `.koolo-worktrees` root so the resulting checkout
    // always stays at the documented sibling location outside the repo.
    let canonical_base = fs::canonicalize(&base).map_err(|error| error.to_string())?;
    if canonical_base != base {
        return Err(format!("worktree directory must not be a symlink: {}", base.display()));
    }
    let canonical_parent = fs::canonicalize(parent).map_err(|error| error.to_string())?;
    if canonical_parent != parent {
        return Err(format!("repository worktree directory must not be a symlink: {}", parent.display()));
    }

    let branch_exists = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["show-ref", "--verify", "--quiet"])
        .arg(format!("refs/heads/{branch}"))
        .status()
        .map_err(|error| format!("could not start git: {error}"))?
        .success();
    let path_text = worktree_path.to_string_lossy().into_owned();
    let add_result = if branch_exists {
        git(&repo_root, &["worktree", "add", &path_text, &branch])
    } else {
        git(&repo_root, &["worktree", "add", "-b", &branch, &path_text, "HEAD"])
    };
    if let Err(error) = add_result {
        // Another role start may have won the race after the path check.
        if is_worktree_root(&worktree_path, &common_dir) {
            return Ok(json!({
                "ok": true,
                "worktreePath": worktree_path.to_string_lossy(),
                "branch": current_branch(&worktree_path)?,
                "created": false
            }));
        }
        return Err(error);
    }

    if !is_worktree_root(&worktree_path, &common_dir) {
        return Err(format!("git did not create the expected worktree at {}", worktree_path.display()));
    }
    Ok(json!({
        "ok": true,
        "worktreePath": worktree_path.to_string_lossy(),
        "branch": current_branch(&worktree_path)?,
        "created": true
    }))
}

fn status_worktree(worktree_path: &str) -> Result<Value, String> {
    if worktree_path.trim().is_empty() {
        return Err("worktreePath is required".to_string());
    }
    let path = fs::canonicalize(worktree_path.trim())
        .map_err(|error| format!("resolve worktree path: {error}"))?;
    let common_dir = canonical_common_dir(&path)?;
    if !is_worktree_root(&path, &common_dir) {
        return Err("path is not the root of a Git worktree".to_string());
    }
    let branch = current_branch(&path)?;
    let status = git(&path, &["status", "--porcelain"])?;
    let dirty_count = status.lines().filter(|line| !line.is_empty()).count();
    let diff_stat = git(&path, &["diff", "--stat", "HEAD"])?;

    let mut result = json!({
        "ok": true,
        "worktreePath": path.to_string_lossy(),
        "branch": branch,
        "dirtyCount": dirty_count,
        "diffStat": diff_stat
    });
    if let Ok(upstream) = git(&path, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]) {
        if let Ok(counts) = git(
            &path,
            &["rev-list", "--left-right", "--count", &format!("HEAD...{upstream}")],
        ) {
            let mut parts = counts.split_whitespace();
            if let (Some(ahead), Some(behind)) = (parts.next(), parts.next()) {
                if let (Ok(ahead), Ok(behind)) = (ahead.parse::<u64>(), behind.parse::<u64>()) {
                    result["ahead"] = json!(ahead);
                    result["behind"] = json!(behind);
                }
            }
        }
    }
    Ok(result)
}

fn remove_worktree(cwd: &str, worktree_path: &str, force: bool) -> Result<Value, String> {
    let (repo_root, common_dir) = repo_from_cwd(cwd)?;
    if worktree_path.trim().is_empty() {
        return Err("worktreePath is required".to_string());
    }
    let allowed_parent = repo_worktree_parent(&repo_root)?;
    let canonical_allowed_parent = fs::canonicalize(&allowed_parent)
        .map_err(|error| format!("resolve repository worktree directory: {error}"))?;
    if canonical_allowed_parent != allowed_parent {
        return Err(format!(
            "repository worktree directory must not be a symlink: {}",
            allowed_parent.display()
        ));
    }
    let allowed_parent = canonical_allowed_parent;
    let path = fs::canonicalize(worktree_path.trim())
        .map_err(|error| format!("resolve worktree path: {error}"))?;
    if !path.starts_with(&allowed_parent) || path == allowed_parent {
        return Err(format!("refusing to remove a path outside {}", allowed_parent.display()));
    }
    let relative = path
        .strip_prefix(&allowed_parent)
        .map_err(|_| "worktree path is outside this repository's worktree directory".to_string())?;
    if relative.components().any(|component| !matches!(component, Component::Normal(_))) {
        return Err("worktree path contains an invalid path component".to_string());
    }
    if !is_worktree_root(&path, &common_dir) {
        return Err("path is not a registered worktree of this repository".to_string());
    }

    let status = git(&path, &["status", "--porcelain"])?;
    let dirty_count = status.lines().filter(|line| !line.is_empty()).count();
    if dirty_count > 0 && !force {
        return Ok(json!({
            "ok": false,
            "error": "worktree has uncommitted changes",
            "dirtyCount": dirty_count
        }));
    }

    let path_text = path.to_string_lossy().into_owned();
    if force {
        git(&repo_root, &["worktree", "remove", "--force", &path_text])?;
    } else {
        git(&repo_root, &["worktree", "remove", &path_text])?;
    }
    Ok(json!({ "ok": true, "worktreePath": path_text, "dirtyCount": dirty_count }))
}

#[tauri::command]
pub fn worktree_ensure(args: Value) -> Value {
    let args = payload(&args);
    let cwd = args.get("cwd").and_then(Value::as_str).unwrap_or("");
    let role = args.get("role").and_then(Value::as_str).unwrap_or("");
    ensure_worktree(cwd, role).unwrap_or_else(error_value)
}

#[tauri::command]
pub fn worktree_status(args: Value) -> Value {
    let path = payload(&args)
        .get("worktreePath")
        .or_else(|| payload(&args).get("worktree_path"))
        .and_then(Value::as_str)
        .unwrap_or("");
    status_worktree(path).unwrap_or_else(error_value)
}

#[tauri::command]
pub fn worktree_remove(args: Value) -> Value {
    let args = payload(&args);
    let cwd = args.get("cwd").and_then(Value::as_str).unwrap_or("");
    let path = args
        .get("worktreePath")
        .or_else(|| args.get("worktree_path"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
    remove_worktree(cwd, path, force).unwrap_or_else(error_value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_repo() -> (PathBuf, PathBuf) {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp = std::env::temp_dir().join(format!(
            "koolo-worktree-{}-{unique}",
            std::process::id()
        ));
        let repo = temp.join("sample-repo");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]).unwrap();
        git(&repo, &["config", "user.name", "Koolo Deck Tests"]).unwrap();
        git(&repo, &["config", "user.email", "tests@example.invalid"]).unwrap();
        fs::write(repo.join("README.md"), "baseline\n").unwrap();
        git(&repo, &["add", "README.md"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "initial commit"]).unwrap();
        (temp, repo)
    }

    #[test]
    fn creates_and_reuses_a_role_worktree_outside_the_repo() {
        let (temp, repo) = temp_repo();
        let first = ensure_worktree(repo.to_str().unwrap(), "reviewer").unwrap();
        assert_eq!(first["ok"], true);
        assert_eq!(first["branch"], "koolo/reviewer");
        assert_eq!(first["created"], true);
        let path = PathBuf::from(first["worktreePath"].as_str().unwrap());
        assert_eq!(path, temp.join(".koolo-worktrees/sample-repo/reviewer"));
        assert!(!path.starts_with(&repo));
        assert_eq!(git(&repo, &["status", "--porcelain"]).unwrap(), "");
        let status = status_worktree(path.to_str().unwrap()).unwrap();
        assert_eq!(status["branch"], "koolo/reviewer");
        assert_eq!(status["dirtyCount"], 0);

        let linked = temp.join("linked-source");
        let linked_text = linked.to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-b", "linked-source", &linked_text, "HEAD"]).unwrap();
        let second = ensure_worktree(linked.to_str().unwrap(), "reviewer").unwrap();
        assert_eq!(second["ok"], true);
        assert_eq!(second["created"], false);
        assert_eq!(second["worktreePath"], first["worktreePath"]);

        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn uses_an_existing_local_role_branch() {
        let (temp, repo) = temp_repo();
        git(&repo, &["branch", "koolo/existing"]).unwrap();

        let result = ensure_worktree(repo.to_str().unwrap(), "existing").unwrap();

        assert_eq!(result["ok"], true);
        assert_eq!(result["branch"], "koolo/existing");
        assert_eq!(result["created"], true);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn refuses_dirty_removal_then_force_removes_without_deleting_branch() {
        let (temp, repo) = temp_repo();
        let created = ensure_worktree(repo.to_str().unwrap(), "writer").unwrap();
        let path = created["worktreePath"].as_str().unwrap();
        fs::write(Path::new(path).join("untracked.txt"), "dirty\n").unwrap();

        let refused = remove_worktree(repo.to_str().unwrap(), path, false).unwrap();
        assert_eq!(refused["ok"], false);
        assert_eq!(refused["dirtyCount"], 1);
        assert!(Path::new(path).exists());

        let removed = remove_worktree(repo.to_str().unwrap(), path, true).unwrap();
        assert_eq!(removed["ok"], true);
        assert!(!Path::new(path).exists());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["show-ref", "--verify", "--quiet", "refs/heads/koolo/writer"])
            .status()
            .unwrap()
            .success());

        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn non_git_directory_returns_an_error_without_panicking() {
        let temp = std::env::temp_dir().join(format!(
            "koolo-not-git-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&temp).unwrap();
        let result = ensure_worktree(temp.to_str().unwrap(), "reviewer").unwrap_err();
        assert!(result.contains("Git working tree"));
        fs::remove_dir_all(temp).unwrap();
    }
}
