use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    #[cfg(target_os = "macos")]
    build_native_term();
    tauri_build::build()
}

#[cfg(target_os = "macos")]
fn collect_swift(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if p.file_name().and_then(|s| s.to_str()) == Some("Documentation.docc") {
                continue;
            }
            collect_swift(&p, out);
        } else if p.extension().and_then(|s| s.to_str()) == Some("swift") {
            out.push(p);
        }
    }
}

/// Compile the vendored SwiftTerm + our C-ABI bridge into libNativeTerm.dylib
/// and link the app against it.
///
/// The dylib lands in three places, each for a different consumer: OUT_DIR (what
/// the linker is pointed at), `target/<profile>/` next to the binary (dev, found
/// via the `@loader_path` rpath — OUT_DIR's hash changes on any edit and would
/// strand an rpath pointing at it), and `native-terminal/build/` (a stable path
/// `tauri.conf.json`'s bundle.macOS.frameworks can name, from where Tauri copies
/// it into Contents/Frameworks). That last copy is gitignored and regenerated
/// here, so deleting it without also touching a Swift source leaves cargo with
/// nothing to rerun and the bundle step looking for a file that is gone.
#[cfg(target_os = "macos")]
fn build_native_term() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let nt = manifest.join("native-terminal");
    let swiftterm_src = nt.join("SwiftTerm/Sources/SwiftTerm");

    if !swiftterm_src.exists() {
        panic!(
            "native-terminal/SwiftTerm sources missing at {} — re-clone SwiftTerm v1.20.0",
            swiftterm_src.display()
        );
    }

    let mut files: Vec<PathBuf> = Vec::new();
    collect_swift(&swiftterm_src, &mut files);
    files.push(nt.join("BuildInfo.swift"));
    files.push(nt.join("Bridge.swift"));
    for f in &files {
        println!("cargo:rerun-if-changed={}", f.display());
    }

    // swiftc defaults to the host SDK's own minimum (macOS 16 on this box),
    // which would make the dylib unloadable on older systems — the app itself
    // targets 11.0. Pin the deployment target to match.
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => "arm64",
    };
    let target = format!("{arch}-apple-macosx11.0");

    let dylib = out.join("libNativeTerm.dylib");
    let module_cache = out.join("swift-module-cache");
    let _ = std::fs::create_dir_all(&module_cache);
    let mut cmd = Command::new("swiftc");
    cmd.arg("-emit-library")
        .arg("-O")
        .arg("-target")
        .arg(&target)
        .arg("-module-name")
        .arg("NativeTerm")
        .arg("-module-cache-path")
        .arg(&module_cache)
        .arg("-o")
        .arg(&dylib)
        // The default install_name is the absolute OUT_DIR path, which ships a
        // path to this machine's target dir into the binary — the app then
        // can't load the dylib anywhere else. Use @rpath and resolve it via the
        // rpaths below (OUT_DIR for dev, Contents/Frameworks when bundled).
        .arg("-Xlinker")
        .arg("-install_name")
        .arg("-Xlinker")
        .arg("@rpath/libNativeTerm.dylib")
        .arg("-framework")
        .arg("AppKit")
        .arg("-framework")
        .arg("Foundation")
        // The card-image snapshot (nt_render_html_jpeg) drives a WKWebView.
        .arg("-framework")
        .arg("WebKit");
    for f in &files {
        cmd.arg(f);
    }

    // Capture instead of inheriting: when swiftc fails, its last lines are the
    // only thing that says why, and letting them stream past cargo's output
    // capture on a busy build is how this failed silently once already.
    let output = cmd.output().expect("failed to spawn swiftc");
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: Vec<&str> = stderr.lines().rev().take(15).collect();
        panic!(
            "swiftc failed building libNativeTerm.dylib for {arch} ({:?})\n--- last stderr ---\n{}",
            output.status,
            tail.into_iter().rev().collect::<Vec<_>>().join("\n")
        );
    }

    // Mirror into a stable path so tauri.conf.json's bundle.macOS.frameworks
    // can reference it without knowing the OUT_DIR hash.
    let stable_dir = nt.join("build");
    let _ = std::fs::create_dir_all(&stable_dir);
    let _ = std::fs::copy(&dylib, stable_dir.join("libNativeTerm.dylib"));

    // Also drop a copy next to the binary (OUT_DIR = target/<profile>/build/
    // <pkg>-<hash>/out → up three = target/<profile>). Dev resolves via
    // @loader_path, which is independent of the OUT_DIR content hash — that
    // hash changes on any edit and would otherwise strand the rpath.
    if let Some(profile_dir) = out.ancestors().nth(3) {
        let _ = std::fs::copy(&dylib, profile_dir.join("libNativeTerm.dylib"));
    }

    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=dylib=NativeTerm");
    // Dev: next to the binary. Bundled: Contents/Frameworks.
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path");
    println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
}
