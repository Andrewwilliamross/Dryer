// Shared by the scripts: a tiny static server for dist/, and a headless Chromium with WebGL 2 enabled.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4' };

// extra: { '/url/path': '/absolute/file' } served beside dist/ (a song for the audio-sync check, say)
export function serveDist(extra = {}) {
  const dist = path.join(ROOT, 'dist');
  if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('dist/ not found: run `npm run build` first');
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]), file = extra[rel] || path.join(dist, rel === '/' ? 'index.html' : rel);
    if ((!extra[rel] && !file.startsWith(dist)) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    // byte ranges, so an <audio> element can seek in a file served from here
    const size = fs.statSync(file).size, type = MIME[path.extname(file)] || 'application/octet-stream', m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      const a = m[1] ? +m[1] : Math.max(0, size - +m[2]), b = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
      res.writeHead(206, { 'content-type': type, 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${size}`, 'content-length': b - a + 1 }); fs.createReadStream(file, { start: a, end: b }).pipe(res); return;
    }
    res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': size }); fs.createReadStream(file).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() })));
}

// Playwright is resolved from wherever it is installed (project or global), and is not a dependency of the app.
// gpu: draw on the machine's own GPU instead of the software rasteriser (much faster; the pictures are the same
// to the eye but not guaranteed bit for bit across machines, so the checks keep to software)
export async function launch({ gpu = false, args: extra = [] } = {}) {
  const require = createRequire(import.meta.url);
  let pw; try { pw = require('playwright'); } catch { throw new Error('Playwright is not installed: npm i -D playwright && npx playwright install chromium'); }
  return pw.chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [...(gpu ? ['--use-angle=' + (process.platform === 'darwin' ? 'metal' : 'default'), '--enable-gpu'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']), '--enable-webgl', '--ignore-gpu-blocklist', '--disable-gpu-vsync', ...extra] });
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
