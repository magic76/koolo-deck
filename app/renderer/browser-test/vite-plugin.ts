import type { Plugin } from 'vite';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const HOST = '127.0.0.1:5174';
const MAX_BYTES = 2 * 1024 * 1024;

export function browserTestPlugin(): Plugin {
  const path = process.env.CREW_DECK_BROWSER_TEST_STATE;
  if (!path) throw new Error('Start browser verification with scripts/browser-test.sh');
  return {
    name: 'deck-browser-verification',
    apply: 'serve',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html.replace('src="./sidepanel.ts"', 'src="./browser-test/bootstrap.ts"');
      },
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== '/__deck_test/state') return next();
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        const finish = (status: number, value: string) => { res.statusCode = status; res.end(value); };
        if (req.headers.host !== HOST || (req.headers.origin && req.headers.origin !== 'http://' + HOST) || req.headers['sec-fetch-site'] === 'cross-site') {
          return finish(403, '{"error":"test origin rejected"}');
        }
        if (req.method === 'GET') {
          try { return finish(200, readFileSync(path, 'utf8')); }
          catch { return finish(500, '{"error":"test state unavailable"}'); }
        }
        if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) return finish(405, '{"error":"unsupported request"}');
        let bytes = 0;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= MAX_BYTES) chunks.push(chunk);
        });
        req.on('end', () => {
          if (bytes > MAX_BYTES) return finish(413, '{"error":"test state too large"}');
          try {
            const state: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!state || typeof state !== 'object' || Array.isArray(state)) return finish(400, '{"error":"invalid state"}');
            writeFileSync(path + '.tmp', JSON.stringify(state), { mode: 0o600 });
            renameSync(path + '.tmp', path);
            finish(200, '{"ok":true}');
          } catch { finish(400, '{"error":"invalid or unwritable test state"}'); }
        });
      });
    },
  };
}
