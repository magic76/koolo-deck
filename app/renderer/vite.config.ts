import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { resolve } from 'path';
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
          const filePath = resolve(__dirname, '..', 'renderer-assets', sub);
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
    port: 5173,
    strictPort: true,
    fs: { strict: false },
    watch: { usePolling: true, interval: 300 },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: !process.argv.includes('--watch'),
    rollupOptions: {
      input: { sidepanel: resolve(__dirname, 'sidepanel.html') },
      output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name].js', assetFileNames: 'assets/[name].[ext]' },
    },
    target: 'esnext',
    minify: false,
    sourcemap: true,
  },
  plugins: [svelte(), copyStaticAssets(), serveRendererAssetsDev(), ...(mode === 'browser-test' ? [browserTestPlugin()] : [])],
  resolve: { alias: { '@': resolve(__dirname) } },
}));
