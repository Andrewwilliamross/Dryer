// Deterministic video export: steps the engine one frame at a time in headless Chromium and pipes the frames
// into ffmpeg. The same command always produces the same pictures.
//
//   node scripts/render_video.mjs --out preview.mp4 --fps 60 --start-sec 16 --duration-sec 12
//   options: --width 1280 --height 720 --scale 1 --crf 16 --signals '{"kick":0.2}'
//
// A music video: the song's analysis, a director's script, and the song itself, muxed in as AAC and cut to the
// same window as the pictures.
//
//   node scripts/render_video.mjs --out mv.mp4 --audio song.mp4 --audio-data audio_data.json --script mv_script.json
//   node scripts/render_video.mjs --out boom.mp4 --audio song.mp4 --audio-data audio_data.json --script mv_script.json --around-boom 14
//
//   --audio-data FILE    audio_data.json from dryer-audio-encoder
//   --track FILE         its --engine-track (optional beside --audio-data; alone, it plays as it always did, but through
//                        the director: all nine channels on every frame, its own events, nothing from the 50 s default)
//   --script FILE        mv_script.json (see README.md); without one the analysis plays its own single lifecycle
//   --audio FILE         anything ffmpeg reads; the output gets its audio from --start-sec for --duration-sec
//   --around-boom SEC    a SEC-second window centred on a blast: the climax, or --boom N for the Nth blast of the show
//                        (0 = first). --start-sec / --duration-sec are then not needed
//   --aspect W:H         the picture's shape, 16:9 or 9:16 (or give --width and --height); the script's framed and tracked
//                        shots fit themselves to it, and its cues may carry "portrait" / "landscape" overrides
//   --hud full|clean|off the HUD as on the page, without the transport line and keys (the default for a show), or none
//   --gpu                draw on this machine's GPU instead of the software rasteriser: several times faster, the same
//                        to the eye, not guaranteed bit-identical across machines
//
// With no --duration-sec a show renders to its end. Paths are relative to the engine folder.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { serveDist, launch, openPage, args, ROOT } from './lib.mjs';

const a = args({ out: 'preview.mp4', fps: 60, startSec: 0, scale: 1, crf: 16 });
// the picture's shape: --width and --height, or --aspect 16:9 | 9:16 | W:H with either side (720 on the short side if neither)
{ const m = a.aspect ? /^(\d+(?:\.\d+)?)[:x/](\d+(?:\.\d+)?)$/.exec(String(a.aspect)) : null; if (a.aspect && !m) throw new Error('--aspect: expected W:H, such as 16:9 or 9:16');
  const r = m ? +m[1] / +m[2] : 16 / 9, even = (x) => 2 * Math.round(x / 2);
  if (a.width === undefined && a.height === undefined) { if (r >= 1) { a.height = 720; a.width = even(720 * r); } else { a.width = 720; a.height = even(720 / r); } }
  else if (a.width === undefined) a.width = even(+a.height * r); else if (a.height === undefined) a.height = even(+a.width / r);
  else if (m && Math.abs(+a.width / +a.height - r) > 0.02) console.warn(`--aspect ${a.aspect} does not match ${a.width}x${a.height}; the size wins`); }
const fps = +a.fps, simFps = 60, out = path.resolve(ROOT, String(a.out));
const file = (p) => path.resolve(ROOT, String(p)), json = (p) => JSON.parse(fs.readFileSync(file(p), 'utf8'));
const src = { audioData: a.audioData ? json(a.audioData) : undefined, track: a.track ? json(a.track) : undefined, script: a.script ? json(a.script) : undefined };
const isShow = !!(src.audioData || src.track || src.script);
if (a.audio && !fs.existsSync(file(a.audio))) throw new Error('--audio: no such file: ' + file(a.audio));
if (!(fps > 0)) throw new Error('fps must be positive');

const server = await serveDist(), browser = await launch({ gpu: !!a.gpu });
const { page, errors } = await openPage(browser, server.url, +a.width, +a.height, +a.scale);
// the show, in show mode, from the top: no hands-on state, no stored setup, no default curves under a partial track
const info = await page.evaluate(({ src, isShow, hud }) => {
  const d = window.__dryer; d.setMode('show');
  const s = isShow ? d.loadShow(src) : null; d.setHud(hud); d.seek(0);
  return { show: s, boom: d.TL.T_BOOM, end: s ? s.duration : d.TL.T_END };
}, { src, isShow, hud: a.hud || (isShow ? 'clean' : 'full') });
if (a.signals) await page.evaluate((s) => window.__dryer.setSignals(s), JSON.parse(a.signals));
if (info.show) {
  const s = info.show;
  console.log(`show: ${s.duration.toFixed(2)} s at ${s.bpm} BPM, ${s.cycles.length} cycle(s), blasts at ${s.booms.map((t) => t.toFixed(2)).join(', ') || 'none'}; ${s.cameraCues} camera cues, ${s.cameraCuts} rule cuts, ${s.orbitKicks} orbit kicks`);
  for (const r of s.rules) console.log(`  rule ${r.rule}: ${r.action} fired ${r.fired}x` + (r.fired ? ` (${r.first} .. ${r.last} s)` : ''));
  for (const w of s.warnings) console.warn('  warning: ' + w);
}

let start = +a.startSec, dur = a.durationSec !== undefined ? +a.durationSec : isShow ? info.end - start : 10;
if (a.aroundBoom !== undefined) {
  const booms = info.show ? info.show.booms : [info.boom], climax = info.show && info.show.phases.T_BOOM;
  const boom = a.boom !== undefined ? booms[+a.boom] : booms.find((t) => Math.abs(t - climax) < 0.05) ?? booms[0];
  if (boom === undefined) throw new Error('--around-boom: this show has no blast' + (a.boom !== undefined ? ' number ' + a.boom : ''));
  dur = +a.aroundBoom > 0 ? +a.aroundBoom : 12; start = Math.max(0, boom - dur / 2);
  console.log(`around the blast at ${boom.toFixed(2)} s: ${start.toFixed(2)} .. ${(start + dur).toFixed(2)} s`);
}
if (isShow && start + dur > info.end + 1e-6) { dur = Math.max(0, info.end - start); console.warn(`the show ends at ${info.end.toFixed(2)} s: rendering ${dur.toFixed(2)} s`); }
const n = Math.round(dur * fps);
if (!(n > 0)) throw new Error('nothing to render: the duration must be positive and inside the show');
dur = n / fps;   // what the pictures really cover, so the audio is cut to exactly the same length

// pictures on stdin; the song, when there is one, as a second input cut to the same window (decoded and re-encoded,
// so the cut is sample-accurate rather than on a packet boundary), padded with silence if it runs out first
const ffArgs = ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-'];
if (a.audio) ffArgs.push('-ss', start.toFixed(6), '-t', dur.toFixed(6), '-i', file(a.audio), '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k', '-af', 'apad', '-t', dur.toFixed(6));
ffArgs.push('-c:v', 'libx264', '-preset', 'medium', '-crf', String(a.crf), '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-movflags', '+faststart', '-r', String(fps), out);
const ff = spawn(process.env.FFMPEG || 'ffmpeg', ffArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
const done = new Promise((ok, fail) => { ff.on('close', (c) => (c === 0 ? ok() : fail(new Error('ffmpeg exited with ' + c)))); ff.on('error', fail); });

const t0 = Date.now();
for (let i = 0; i < n; i++) {
  // output frame i shows simulation frame round((start + i / fps) * 60); the simulation itself always steps at 1/60 s
  const f = Math.round((start + i / fps) * simFps);
  await page.evaluate((f) => { window.__dryer.stepFrame(f); }, f);
  const png = await page.screenshot({ type: 'png' });
  if (!ff.stdin.write(png)) await new Promise((r) => ff.stdin.once('drain', r));
  if (i % 60 === 0 || i === n - 1) process.stdout.write(`\rframe ${i + 1}/${n}  (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
ff.stdin.end(); await done;
await browser.close(); server.close();
console.log(`\nwrote ${out}: ${n} frames at ${fps} fps, ${a.width}x${a.height}, ${start.toFixed(2)} .. ${(start + dur).toFixed(2)} s` + (a.audio ? `, audio from ${path.basename(String(a.audio))}` : ''));
const probe = spawnSync(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,start_time,duration,nb_frames', '-of', 'compact=p=0:nk=0', out], { encoding: 'utf8' });
if (probe.status === 0) console.log(probe.stdout.trim());
if (errors.length) { console.error('page errors:', errors.slice(0, 5)); process.exit(1); }
