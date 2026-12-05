// Strip unwanted locale.pak files after electron-builder packs the app.
//
// electron-builder's `electronLanguages` option only affects Windows
// installers — on macOS the Electron Framework ships 55+ *.lproj directories
// (~55MB total) inside Resources/, and electron-builder leaves them alone.
// We delete everything except the allowlist below.
//
// Also: build + embed the CrewNotch Swift binary so fresh installs get the
// dynamic-island pill without manually building notch-helper. Skipped on
// non-macOS hosts or when the Swift toolchain is unavailable.
//
// Referenced from electron-builder.json as "afterPack".

const { rmSync, readdirSync, statSync, existsSync, mkdirSync, copyFileSync } = require('fs');
const { join, dirname } = require('path');
const { execSync } = require('child_process');

const KEEP = new Set(['en', 'en_GB', 'zh_CN', 'zh_TW']);

/** @param {import('electron-builder').AfterPackContext} context */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appOutDir = context.appOutDir;
  const framework = join(
    appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Resources',
  );

  if (!existsSync(framework)) {
    console.log('[afterPack] Electron Framework Resources dir not found, skipping locale prune');
    return;
  }

  let removed = 0;
  let kept = 0;
  for (const name of readdirSync(framework)) {
    if (!name.endsWith('.lproj')) continue;
    const lang = name.replace(/\.lproj$/, '');
    // Keep also the base lang if the allowlist lists a region (e.g. "zh_CN" keeps "zh")
    const baseKept = Array.from(KEEP).some((k) => k.split('_')[0] === lang);
    if (KEEP.has(lang) || baseKept) { kept++; continue; }
    const p = join(framework, name);
    try {
      const st = statSync(p);
      if (st.isDirectory()) {
        rmSync(p, { recursive: true, force: true });
        removed++;
      }
    } catch (e) {
      console.warn(`[afterPack] could not remove ${p}:`, e.message);
    }
  }

  console.log(`[afterPack] locale prune: kept ${kept}, removed ${removed}`);

  // ── Build + embed CrewNotch binary ──────────────────────────────
  //
  // Source lives at <repo>/notch-helper. Build with `swift build -c release`
  // (single-platform arm64 since the mac.target in electron-builder.json is
  // arm64-only). Copy the release executable to
  // <App.app>/Contents/Resources/notch-helper/CrewNotch so pty-server's
  // auto-spawn can find it via the resourcePath('notch-helper','CrewNotch')
  // candidate added alongside the dev-path and ~/.crew-deck fallbacks.

  const projectRoot = dirname(dirname(__dirname)); // app/scripts -> app -> repo
  const notchSrc = join(projectRoot, 'notch-helper');
  if (!existsSync(notchSrc)) {
    console.warn(`[afterPack] notch-helper src not found at ${notchSrc}, skipping CrewNotch embed`);
    return;
  }
  if (!existsSync(join(notchSrc, 'Package.swift'))) {
    console.warn(`[afterPack] ${notchSrc} has no Package.swift, skipping CrewNotch embed`);
    return;
  }

  try {
    console.log('[afterPack] building CrewNotch (swift build -c release — arm64-apple-macos)');
    execSync('swift build -c release --arch arm64', {
      cwd: notchSrc,
      stdio: 'inherit',
      env: { ...process.env, SWIFT_DETERMINISTIC_HASHING: '0' },
    });
    // swift-package release artifact path: .build/arm64-apple-macos/release/CrewNotch
    // (when --arch is passed the triple-encoded path is used)
    const candidates = [
      join(notchSrc, '.build', 'release', 'CrewNotch'),
      join(notchSrc, '.build', 'arm64-apple-macos', 'release', 'CrewNotch'),
    ];
    const bin = candidates.find((p) => existsSync(p));
    if (!bin) {
      console.warn(`[afterPack] CrewNotch binary not found after build, tried: ${candidates.join(', ')}`);
      return;
    }
    const resourcesDir = join(
      appOutDir,
      `${context.packager.appInfo.productFilename}.app`,
      'Contents',
      'Resources',
    );
    const destDir = join(resourcesDir, 'notch-helper');
    mkdirSync(destDir, { recursive: true });
    const dest = join(destDir, 'CrewNotch');
    copyFileSync(bin, dest);
    try { execSync(`chmod +x ${JSON.stringify(dest)}`); } catch {}
    console.log(`[afterPack] CrewNotch embedded at ${dest}`);
  } catch (e) {
    console.warn('[afterPack] CrewNotch build/embed failed:', e.message);
    console.warn('[afterPack] fresh install will lack dynamic-island pill until user builds notch-helper manually');
  }
};
