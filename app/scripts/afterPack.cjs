// Strip unwanted locale.pak files after electron-builder packs the app.
//
// electron-builder's `electronLanguages` option only affects Windows
// installers — on macOS the Electron Framework ships 55+ *.lproj directories
// (~55MB total) inside Resources/, and electron-builder leaves them alone.
// We delete everything except the allowlist below.
//
// Referenced from electron-builder.json as "afterPack".

const { rmSync, readdirSync, statSync, existsSync } = require('fs');
const { join } = require('path');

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

};
