import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { resolve, sep } from 'path';
import { cpSync, createReadStream, statSync } from 'fs';
import { browserTestPlugin } from './browser-test/vite-plugin';

function copyStaticAssets() {
  return {
    name: 'copy-static-assets',
    writeBundle() {
      const dist = resolve(__dirname, 'dist');
      try {
        cpSync(resolve(__dirname, '..', 'renderer-assets'), resolve(dist, 'assets'), {
          recursive: true,
          filter: (src: string) => !/[\\/]renderer-assets[\\/]pack([\\/]|$)/.test(src),
        });
      } catch {}
      try {
        cpSync(resolve(__dirname, 'annotation-overlay.html'), resolve(dist, 'annotation-overlay.html'));
      } catch {}
    },
  };
}

function serveRendererAssetsDev() {
  const mimeTypes: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', json: 'application/json',
  };
  return {
    name: 'serve-renderer-assets-dev',
    configureServer(server: any) {
      server.middlewares.use((req: any, res: any, next: any) => {
        if (req.url && req.url.startsWith('/assets/')) {
          const sub = req.url.slice('/assets/'.length).split('?')[0];
          const assetsRoot = resolve(__dirname, '..', 'renderer-assets');
          const filePath = resolve(assetsRoot, sub);
          if (!filePath.startsWith(assetsRoot + sep)) return next();
          try {
            if (statSync(filePath).isFile()) {
              const ext = filePath.split('.').pop()?.toLowerCase() || '';
              res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
              createReadStream(filePath).pipe(res);
              return;
            }
          } catch {}
        }
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: './',
  server: {
    host: mode === 'browser-test' ? '127.0.0.1' : undefined,
    port: mode === 'browser-test' ? 5174 : 5173,
    strictPort: true,
    fs: mode === 'browser-test' ? { strict: true, allow: [resolve(__dirname, '../..')] } : { strict: false },
    watch: { usePolling: true, interval: 300 },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: !process.argv.includes('--watch'),
    rollupOptions: {
      input: { sidepanel: resolve(__dirname, 'sidepanel.html'), card: resolve(__dirname, 'card.html') },
      output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name].js', assetFileNames: 'assets/[name].[ext]' },
    },
    target: 'esnext',
    minify: false,
    sourcemap: true,
  },
  plugins: [svelte(), copyStaticAssets(), serveRendererAssetsDev(), ...(mode === 'browser-test' ? [browserTestPlugin()] : [])],
  resolve: { alias: { '@': resolve(__dirname) } },
}));
