//! Installs the `crew` CLI where panes look for it.
//!
//! `ws_hub/pty.rs` prepends `~/.koolo-deck/bin` to every spawned shell's PATH so
//! `crew thread` / `crew archive` / `crew output` resolve — but nothing used to
//! put a `crew` there. What agents were actually running was the Electron era's
//! compiled `crew-cli.cjs` behind a wrapper script that pinned node 18, left
//! over from an app that no longer exists.
//!
//! That binary now ships with the app (`externalBin`, so it lands next to the
//! main executable). Copying it into the bin dir on launch is what keeps the
//! CLI and the hub speaking the same protocol: the copy is from the same build
//! that is running right now, so a version skew cannot happen.
//!
//! Best-effort by design. A read-only home dir must not stop the app from
//! booting.

use std::path::PathBuf;

pub fn install() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe.parent() else {
        return;
    };
    // Beside the app binary in both layouts: target/debug/app (dev) and
    // Crew Deck.app/Contents/MacOS/app (bundled).
    let src = dir.join("crew");
    if !src.is_file() {
        log::warn!("[crew-cli] no crew binary at {} — leaving the installed CLI alone", src.display());
        return;
    }
    let Some(home) = std::env::var_os("HOME") else {
        return;
    };
    let bin_dir = PathBuf::from(home).join(".koolo-deck").join("bin");
    if let Err(e) = std::fs::create_dir_all(&bin_dir) {
        log::warn!("[crew-cli] cannot create {}: {e}", bin_dir.display());
        return;
    }
    let dst = bin_dir.join("crew");
    // Stage then rename, so a pane running `crew` at this instant keeps a whole
    // binary (rename is atomic on the same volume; a plain copy could be caught
    // mid-write).
    let staging = bin_dir.join("crew.staging");
    let _ = std::fs::remove_file(&staging);
    if let Err(e) = std::fs::copy(&src, &staging) {
        log::warn!("[crew-cli] copy {} → {} failed: {e}", src.display(), staging.display());
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o755));
    }
    if let Err(e) = std::fs::rename(&staging, &dst) {
        log::warn!("[crew-cli] install {} failed: {e}", dst.display());
        let _ = std::fs::remove_file(&staging);
        return;
    }
    log::info!("[crew-cli] installed {} for panes", dst.display());
}
