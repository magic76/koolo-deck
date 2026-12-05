// Orphaned pty-bridge.py GC. 1:1 port of pty-server/spawn-registry.ts.
// In the new Rust ws_hub we use portable-pty directly, so this only
// cleans up legacy Node pty-bridge.py orphans from prior runs.

use std::process::Command;

const FINGERPRINT: &str = "pty-bridge.py";

pub fn gc_orphan_py_bridges() {
    let output = match Command::new("pgrep").arg("-f").arg(FINGERPRINT).output() {
        Ok(o) if o.status.success() || o.status.code() == Some(1) => o,
        Ok(o) => {
            eprintln!(
                "[spawn-registry] pgrep exit {:?}: {}",
                o.status.code(),
                String::from_utf8_lossy(&o.stderr)
            );
            return;
        }
        Err(e) => {
            eprintln!("[spawn-registry] pgrep failed: {e}");
            return;
        }
    };
    let pids: Vec<u32> = String::from_utf8_lossy(&output.stdout)
        .trim()
        .lines()
        .filter_map(|l| l.trim().parse::<u32>().ok())
        .filter(|n| *n > 0)
        .collect();
    if pids.is_empty() {
        return;
    }

    let our_pid = std::process::id();
    let mut killed = 0u32;

    for &pid in &pids {
        if pid == our_pid {
            continue;
        }
        let ppid = ppid_of(pid).unwrap_or(0);
        if ppid != 1 {
            continue;
        }
        match kill_signal(pid, "HUP") {
            KillResult::Ok => killed += 1,
            KillResult::AlreadyDead => {}
            KillResult::Err(e) => eprintln!("[spawn-registry] SIGHUP {pid} failed: {e}"),
        }
    }

    if killed > 0 {
        std::thread::sleep(std::time::Duration::from_secs(2));
        let mut escalated = 0u32;
        for &pid in &pids {
            if pid == our_pid {
                continue;
            }
            if !is_alive(pid) {
                continue;
            }
            let _ = kill_signal(pid, "KILL");
            escalated += 1;
        }
        if escalated > 0 {
            eprintln!("[spawn-registry] SIGKILL escalated {escalated} stuck orphans");
        }
    }
}

enum KillResult {
    Ok,
    AlreadyDead,
    Err(String),
}

fn kill_signal(pid: u32, sig: &str) -> KillResult {
    match Command::new("kill")
        .args(["-s", sig])
        .arg(pid.to_string())
        .status()
    {
        Ok(s) if s.success() => KillResult::Ok,
        Ok(s) => {
            let code = s.code().unwrap_or(-1);
            if code == 1 {
                KillResult::AlreadyDead
            } else {
                KillResult::Err(format!("kill exit {code}"))
            }
        }
        Err(e) => KillResult::Err(e.to_string()),
    }
}

fn is_alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0"])
        .arg(pid.to_string())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn ppid_of(pid: u32) -> Option<u32> {
    let out = Command::new("ps")
        .args(["-o", "ppid=", "-p"])
        .arg(pid.to_string())
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<u32>()
        .ok()
}
