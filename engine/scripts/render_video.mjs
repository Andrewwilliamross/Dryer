// Deterministic video export: steps the engine one frame at a time in headless Chromium and pipes the frames
// into ffmpeg. The same command always produces the same pictures.
//
//   node scripts/render_video.mjs --out preview.mp4 --fps 60 --start-sec 16 --duration-sec 12
//   options: --width 1280 --height 720 --scale 1 --crf 16 --signals '{"kick":0.2}'
import { spawn } from 'node:child_process';
import path from 'node:path';
import { serveDist, launch, openPage, args, ROOT } from './lib.mjs';

const a = args({ out: 'preview.mp4', fps: 60, startSec: 0, durationSec: 10, width: 1280, height: 720, scale: 1, crf: 16 });
const fps = +a.fps, simFps = 60, n = Math.round(+a.durationSec * fps), out = path.resolve(ROOT, String(a.out));
if (!(fps > 0) || !(n > 0)) throw new Error('fps and duration must be positive');

const server = await serveDist(), browser = await launch();
const { page, errors } = await openPage(browser, server.url, +a.width, +a.height, +a.scale);
if (a.signals) await page.evaluate((s) => window.__dryer.setSignals(s), JSON.parse(a.signals));

const ff = spawn(process.env.FFMPEG || 'ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
  '-c:v', 'libx264', '-preset', 'medium', '-crf', String(a.crf), '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-movflags', '+faststart', '-r', String(fps), out],
  { stdio: ['pipe', 'inherit', 'inherit'] });
const done = new Promise((ok, fail) => { ff.on('close', (c) => (c === 0 ? ok() : fail(new Error('ffmpeg exited with ' + c)))); ff.on('error', fail); });

const t0 = Date.now();
for (let i = 0; i < n; i++) {
  // output frame i shows simulation frame round((start + i / fps) * 60); the simulation itself always steps at 1/60 s
  const f = Math.round((+a.startSec + i / fps) * simFps);
  await page.evaluate((f) => { window.__dryer.stepFrame(f); }, f);
  const png = await page.screenshot({ type: 'png' });
  if (!ff.stdin.write(png)) await new Promise((r) => ff.stdin.once('drain', r));
  if (i % 60 === 0 || i === n - 1) process.stdout.write(`\rframe ${i + 1}/${n}  (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
ff.stdin.end(); await done;
await browser.close(); server.close();
console.log(`\nwrote ${out}: ${n} frames at ${fps} fps, ${a.width}x${a.height}`);
if (errors.length) { console.error('page errors:', errors.slice(0, 5)); process.exit(1); }
