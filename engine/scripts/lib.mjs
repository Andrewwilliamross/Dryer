// Shared by the scripts: a tiny static server for dist/, and a headless Chromium with WebGL 2 enabled.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json' };

export function serveDist() {
  const dist = path.join(ROOT, 'dist');
  if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('dist/ not found: run `npm run build` first');
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]), file = path.join(dist, rel === '/' ? 'index.html' : rel);
    if (!file.startsWith(dist) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() })));
}

// Playwright is resolved from wherever it is installed (project or global), and is not a dependency of the app.
export async function launch() {
  const require = createRequire(import.meta.url);
  let pw; try { pw = require('playwright'); } catch { throw new Error('Playwright is not installed: npm i -D playwright && npx playwright install chromium'); }
  return pw.chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--disable-gpu-vsync'] });
}

export async function openPage(browser, url, width, height, scale = 1) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' || (m.type() === 'warning' && /THREE|WebGL|GLSL|shader/i.test(m.text()))) if (!/GPU stall due to ReadPixels/.test(m.text())) errors.push(m.text()); });
  await page.goto(url + '?t=0');
  await page.waitForFunction(() => window.__dryer && window.__dryer.ready, null, { timeout: 60000 });
  return { page, errors };
}

export function args(defaults) {
  const a = { ...defaults }, v = process.argv.slice(2);
  for (let i = 0; i < v.length; i++) if (v[i].startsWith('--')) { const k = v[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); a[k] = v[i + 1] && !v[i + 1].startsWith('--') ? v[++i] : true; }
  return a;
}
