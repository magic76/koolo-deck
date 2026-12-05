import { defineConfig } from 'vite';
import { resolve } from 'path';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'fs';

function copyStaticAssets() {
  return {
    name: 'copy-static-assets',
    writeBundle() {
      const dist = resolve(__dirname, 'dist');
      cpSync(resolve(__dirname, 'manifest.json'), resolve(dist, 'manifest.json'));
      mkdirSync(resolve(dist, 'icons'), { recursive: true });
      try {
        cpSync(resolve(__dirname, 'icons'), resolve(dist, 'icons'), { recursive: true });
      } catch {}
      // MV3 service worker has no `window` global. Vite's modulepreload
      // helper dispatches `vite:preloadError` on `window` (line ~68 of the
      // built SW). The helper is shared with content-script chunks that DO
      // have window, so we can't just disable modulePreload. Patch the SW
      // bundle to guard the window reference so dynamic imports in the SW
      // (e.g. inspect_source's `await import('../lib/source-locator')`)
      // don't throw `window is not defined`.
      const swPath = resolve(dist, 'background/service-worker.js');
      try {
        let sw = readFileSync(swPath, 'utf8');
        const before = (sw.match(/window\.dispatchEvent\(e\)/g) || []).length;
        sw = sw.replace(
          /window\.dispatchEvent\(e\)/g,
          '(typeof window !== "undefined" ? window : self).dispatchEvent(e)'
        );
        writeFileSync(swPath, sw);
        console.log(`[vite] patched ${before} window.dispatchEvent → self fallback in SW`);
      } catch (err: any) {
        console.warn('[vite] SW patch failed:', err?.message || err);
      }
    },
  };
}

export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    // In watch mode don't nuke dist before each rebuild — Electron's
    // loadFile can hit the empty window and end up on chromewebdata://,
    // which then blocks all subsequent file:// loads. Clean builds via
    // `npm run build` still get a fresh dist (--watch not in argv).
    emptyOutDir: !process.argv.includes('--watch'),
    rollupOptions: {
      input: {
        'background/service-worker': resolve(__dirname, 'background/service-worker.ts'),
        'content/content': resolve(__dirname, 'content/content.ts'),
        'content/api-interceptor': resolve(__dirname, 'content/api-interceptor.ts'),
        'content/mock-hydrator': resolve(__dirname, 'content/mock-hydrator.ts'),
        'content/crew-bridge-main': resolve(__dirname, 'content/crew-bridge-main.ts'),
        'content/crew-bridge-isolated': resolve(__dirname, 'content/crew-bridge-isolated.ts'),
        'offscreen/offscreen': resolve(__dirname, 'offscreen/offscreen.html'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name].js',
        assetFileNames: 'assets/[name].[ext]',
      },
    },
    target: 'esnext',
    minify: false,
    sourcemap: false,
  },
  plugins: [copyStaticAssets()],
  resolve: {
    alias: {
      '@': resolve(__dirname),
    },
  },
});
