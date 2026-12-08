// Checks of the music-video layer against the production build, in headless Chromium:
//
//   node scripts/verify_mv.mjs --audio-data audio_data.json --script public/demo/mv_script.json [--audio song.mp3]
//   options: --only base | v2 | v3   run only the checks that were there before v2, only the v2 instruments, or only the
//            v3 ones (scripts/checks_v3.mjs: framing in 16:9 and 9:16, part tracking, the floor's marks, beat-stepped time,
//            chained explosions, density ramps, and the framing audit of the script itself); --debug prints the measurements
//
// It wants a script with at least one rearm and two blasts, some slow motion and a moving character density (the
// demo script has all of them). When the analysis has a hit chart, the v2 instruments are checked too, with small
// scripts of their own and with public/demo/mv_script_v2_infra.json: rules on the chart's lanes, the light rig,
// part groups, emissives, force fields, lens and roll, invert / tear / tint. Determinism and the density checks run on the software rasteriser; the audio-sync
// check, which needs real time, runs on the GPU and is skipped without --audio (a file this Chromium can decode:
// mp3, wav, flac, ogg; Playwright's Chromium has no AAC).
import fs from 'node:fs';
import path from 'node:path';
import { serveDist, launch, openPage, args, ROOT } from './lib.mjs';
import { runV3 } from './checks_v3.mjs';

const a = args({ script: 'public/demo/mv_script.json' });
const file = (p) => path.resolve(ROOT, String(p)), json = (p) => JSON.parse(fs.readFileSync(file(p), 'utf8'));
const src = { audioData: a.audioData ? json(a.audioData) : undefined, track: a.track ? json(a.track) : undefined, script: json(a.script) };
const fails = [];
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails.push(m); };
const server = await serveDist(a.audio ? { '/__song': file(a.audio) } : {});

// --- live playback locked to the audio's clock (real time, so on the GPU) ---
// It runs first: it measures real time, and the software-rasterised checks below load every core of the machine,
// which is still settling for a second or two after each of them.
if (a.audio && a.only !== 'v2' && a.only !== 'v3') {
  const browser = await launch({ gpu: true, args: ['--autoplay-policy=no-user-gesture-required'] }), { page, errors } = await openPage(browser, server.url, 1280, 720, 1);
  const D = (fn, arg) => page.evaluate(fn, arg);
  await D((s) => { const d = window.__dryer; d.setMode('show'); d.loadShow(s); d.attachAudio('/__song'); }, src);
  await page.waitForFunction(() => window.__dryer.getStats().audio && window.__dryer.getStats().audio.duration > 1, null, { timeout: 20000 });
  const read = () => D(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => { const s = window.__dryer.getStats(); r({ frame: s.frame, at: s.audio.t, want: Math.round(s.audio.t * 60), paused: s.audio.paused, fps: s.fps }); }))));
  const idle = await read();
  await page.keyboard.press('Space'); const lag = [];
  for (let i = 0; i < 12; i++) { await page.waitForTimeout(300); const s = await read(); lag.push(s.want - s.frame); }
  const p1 = await read();
  ok(idle.paused && idle.frame === 0 && !p1.paused && p1.at > 3, `SPACE starts the song and the show with it: ${p1.at.toFixed(2)} s of audio after 3.6 s (${p1.fps.toFixed(0)} fps)`);
  ok(lag.every((x) => x >= 0 && x <= 2), `the picture is frame round(currentTime * 60), give or take the display's own frame: behind by ${Math.min(...lag)} .. ${Math.max(...lag)} frames over 12 readings`);
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('>'); await page.waitForTimeout(700); const p2 = await read();
  ok(p2.at - p1.at > 2.4 && p2.want - p2.frame <= 2, `> scrubs the song forward and the picture follows: ${p1.at.toFixed(2)} -> ${p2.at.toFixed(2)} s, ${p2.want - p2.frame} frames behind`);
  await page.keyboard.press('Space'); await page.waitForTimeout(400); const p3 = await read(); await page.waitForTimeout(400); const p4 = await read();
  ok(p3.paused && p4.frame === p3.frame && Math.abs(p4.frame - p4.want) <= 2, `SPACE pauses both: the song at ${p4.at.toFixed(2)} s, the picture at frame ${p4.frame}`);
  await page.keyboard.press('ArrowLeft'); await page.keyboard.press('<'); await page.waitForFunction(() => { const s = window.__dryer.getStats(); return s.frame === Math.round(s.audio.t * 60); }, null, { timeout: 30000 }); const p5 = await read();
  const stepped = await D((f) => window.__dryer.director && (() => { const d = window.__dryer, live = d.getStats().digest; return { live, again: d.stepFrame(f).digest }; })(), p5.frame);
  ok(p4.at - p5.at > 1.9 && p5.frame === p5.want && stepped.live === stepped.again, `< scrubs backward: the show replays from the top to frame ${p5.frame} (${p5.at.toFixed(2)} s), and it is the frame stepFrame(${p5.frame}) gives`);
  ok(errors.length === 0, 'no console errors during audio-locked playback ' + JSON.stringify(errors.slice(0, 3)));
  await browser.close();
} else console.log('SKIP the audio-sync check (no --audio)');


if (a.only !== 'v2' && a.only !== 'v3') {
  const browser = await launch(), { page, errors } = await openPage(browser, server.url, 1280, 720, 1);
  const D = (fn, arg) => page.evaluate(fn, arg), F = (t) => Math.round(t * 60);
  const base = await D(() => { const d = window.__dryer; d.setMode('show'); return { digest: d.stepFrame(600).digest, T: { ...d.TL } }; });
  const sum = await D((s) => { const d = window.__dryer, r = d.loadShow(s); d.seek(0); return r; }, src);
  console.log(`== ${sum.title || 'show'}: ${sum.duration.toFixed(1)} s, ${sum.cycles.length} cycles, blasts at ${sum.booms.map((t) => t.toFixed(1)).join(', ')}`);
  for (const w of sum.warnings) console.log('   warning: ' + w);

  // --- what was compiled ---
  const rearms = sum.cycles.slice(1).map((c) => c.arm), second = sum.booms.find((t) => t > rearms[0]);
  ok(rearms.length >= 1 && second !== undefined, `the script takes the machine through more than one cycle: ${sum.cycles.length} cycles, ${sum.events.rearm || 0} rearm(s), ${sum.events.blast || 0} blast(s)`);
  ok(sum.rules.some((r) => r.fired > 0), 'windowed rules fire against the analysis: ' + sum.rules.map((r) => `${r.action} x${r.fired}`).join(', '));
  ok(sum.timeScale.min < 0.5 && sum.density.min < 0.6 && sum.density.max >= 1, `the script slows time (down to x${sum.timeScale.min.toFixed(2)}) and moves the character density (${sum.density.min.toFixed(2)} .. ${sum.density.max.toFixed(2)})`);
  const chan = await D(() => { const d = window.__dryer, dir = d.director; let bad = 0, n = 0; for (const k of d.CHANNELS) { const c = dir.ch[k]; n += c.length; for (let i = 0; i < c.length; i++) if (!(c[i] >= 0 && c[i] <= 1)) bad++; }
    const live = []; for (const f of [30, 900, 2400]) { const s = d.stepFrame(f).signals, i = f - 1; live.push(d.CHANNELS.every((k) => Math.abs(s[k] - dir.ch[k][i]) < 1e-6)); }
    return { bad, n, frames: dir.frames, live, kinds: d.CHANNELS.filter((k) => dir.ch[k].some((x) => x > 0)).length, driver: d.bus.driver === dir, mode: d.getStats().mode }; });
  ok(chan.bad === 0 && chan.n === chan.frames * 9 && chan.live.every(Boolean) && chan.driver && chan.mode === 'show', `all nine channels hold a value on each of the ${chan.frames} frames, the bus reads them (${chan.kinds} of 9 are active), and nothing comes from the 50-second default`);

  // --- time dilation ---
  const frozen = await D(() => { const d = window.__dryer, ts = d.director.ts; let i = ts.findIndex((x) => x === 0); if (i < 0) return null; i += 10;
    // the freeze is read over 40 frames, and the camera's travel added up frame by frame (a rule's kick may push it back)
    const s0 = d.stepFrame(i); let s1 = s0, turn = 0, n = 0; while (n < 40 && ts[i + n + 1] === 0) { const s = d.stepFrame(i + ++n); turn += Math.abs(s.camera.yaw - s1.camera.yaw); s1 = s; } let j = ts.findIndex((x, k) => k > 60 && x > 0.05 && x < 0.3 && ts[k + 20] === x); const m0 = j > 0 ? d.stepFrame(j) : null, b0 = j > 0 ? d.getBody('top') : null; if (j > 0) d.stepFrame(j + 10); const b1 = j > 0 ? d.getBody('top') : null;
    return { i, n, same: s0.digest === s1.digest, scale: s1.simScale, yaw: turn, t: s1.t - s0.t, slow: j > 0 ? { scale: m0.simScale, speed: Math.hypot(...b0.vel), moved: Math.hypot(b1.pos[0] - b0.pos[0], b1.pos[1] - b0.pos[1], b1.pos[2] - b0.pos[2]) } : null }; });
  ok(frozen && frozen.n >= 20 && frozen.same && frozen.scale === 0 && frozen.yaw > 0.05, frozen ? `bullet time: over ${frozen.n} frames at time x0 no body moves, and the camera travels ${frozen.yaw.toFixed(3)} rad round them` : 'the script has no freeze (a timeScale of 0) to test');
  if (frozen && frozen.slow) { const s = frozen.slow, want = s.speed * s.scale * (10 / 60); ok(s.speed > 1 && Math.abs(s.moved - want) < 0.35 * want + 0.05, `slow motion: at time x${s.scale.toFixed(2)} a part flying at ${s.speed.toFixed(0)} units/s covers ${s.moved.toFixed(2)} units in 10 frames (${want.toFixed(2)} expected; ${(s.speed / 6).toFixed(1)} at full speed)`); }

  // --- rearm, and the second blast ---
  const re = await D(([r, b]) => { const d = window.__dryer, a = d.stepFrame(r - 2), w = d.stepFrame(r + 45), x = d.stepFrame(b + 30); return { before: { j: a.jointsAlive, mode: a.blastMode }, whole: { j: w.jointsAlive, mode: w.blastMode, active: w.chassisActive, rpm: w.drumRpm, popped: w.screwsPopped, phase: w.phase }, again: { j: x.jointsAlive, mode: x.blastMode } }; }, [F(rearms[0]), F(second)]);
  ok(re.before.j <= 1 && re.whole.j >= 30 && re.whole.mode === 'idle' && re.whole.active && Math.abs(re.whole.rpm) > 3, `rearm puts the machine back mid-song: ${re.before.j} joint before (${re.before.mode}), ${re.whole.j} joints and a drum at ${re.whole.rpm.toFixed(0)} rpm 0.75 s after (${re.whole.popped} screws already let go under the new wear)`);
  ok(re.again.j === 1 && re.again.mode === 'explode', `and it blows a second time at ${second.toFixed(1)} s: ${re.again.j} joint left, the parts in flight`);
  const fresh = await D((r) => { const d = window.__dryer; d.stepFrame(r); return d.getStats(); }, F(rearms[0]) + 1);
  ok(fresh.jointsAlive === 39 && fresh.screwsPopped === 0 && fresh.targetError === null, `the frame after a rearm has all 39 joints and every screw (${fresh.jointsAlive} joints, ${fresh.screwsPopped} popped)`);

  // --- determinism: the same frame, reached again from the top and by seeking backward ---
  const pts = [F(sum.booms[0]) + 90, frozen ? frozen.i : F(sum.booms[0]) + 200, F(rearms[0]) + 60, F(second) + 75];
  const det = await D((pts) => { const d = window.__dryer, snap = (f) => { const s = d.stepFrame(f); return { f, digest: s.digest, text: d.text().join('\n'), cam: JSON.stringify(s.camera), view: JSON.stringify(s.view), scale: s.simScale }; };
    const first = pts.map(snap); d.seek(0); const again = pts.map(snap); const back = pts.slice().reverse().map(snap).reverse();
    const eq = (x, y) => x.digest === y.digest && x.text === y.text && x.cam === y.cam && x.view === y.view;
    return { again: first.map((x, i) => eq(x, again[i])), back: first.map((x, i) => eq(x, back[i])), info: first.map((x) => ({ f: x.f, scale: x.scale, view: JSON.parse(x.view), chars: new Set(x.text).size })) }; }, pts);
  const where = det.info.map((x) => `${x.f} (time x${x.scale.toFixed(2)}, ${x.view.cols} cols)`).join(', ');
  ok(det.again.every(Boolean), `stepFrame(i) gives the same digest, text(), camera and grid on a second run from the top: frames ${where}`);
  ok(det.back.every(Boolean), 'and the same again when each is reached by seeking backward from a later frame');
  const cut = await D((pts) => { const d = window.__dryer, a = d.stepFrame(pts[3]).camera; d.stepFrame(pts[0]); const b = d.seek(pts[0] / 60).camera, c = d.stepFrame(pts[0]).camera; return { same: JSON.stringify(b) === JSON.stringify(c), moved: JSON.stringify(a) !== JSON.stringify(b) }; }, pts);
  ok(cut.same && cut.moved, 'the camera is a function of the frame alone: nothing of a later shot is left behind by a seek backward');

  // --- character density: same framing at every density, no reset, no blank frame ---
  const dens = await D(({ f, src }) => { const d = window.__dryer, gl = document.getElementById('gl'), c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
    // Where the machine is on the canvas: its sides, as the columns where the band of rows above the floor starts and
    // stops holding a real share of ink (the body does; a floor tick or a loose screw does not), and its top, as the
    // first row with ink across the middle. If the projection moved with the density, these would move with it.
    const edges = () => { c.width = gl.width; c.height = gl.height; g.drawImage(gl, 0, 0); const p = g.getImageData(0, 0, c.width, c.height).data, W = c.width, col = new Float32Array(W); let n = 0;
      for (let y = 0; y < c.height; y++) for (let x = 0; x < W; x++) if (p[(y * W + x) * 4] > 50) { n++; if (y >= 130 && y < 300) col[x]++; }
      const s = new Float32Array(W); for (let x = 0; x < W; x++) { let t = 0, k = 0; for (let j = Math.max(0, x - 20); j <= Math.min(W - 1, x + 20); j++) { t += col[j]; k++; } s[x] = t / k; }
      const m = Math.max(...s) * 0.25; let x0 = 0, x1 = W - 1; while (s[x0] < m) x0++; while (s[x1] < m) x1--;
      let y0 = -1; for (let y = 0; y < c.height && y0 < 0; y++) { let k = 0; for (let x = Math.round(W * 0.4); x < W * 0.6; x++) if (p[(y * W + x) * 4] > 50) k++; if (k > 16) y0 = y; }
      return { x0, x1, y0, ink: n / (W * c.height), W, H: c.height }; };
    // in characters; the measurement itself is only good to a few pixels, so a character is taken to be at least 8 wide
    const off = (a, b, cw) => Math.max(Math.abs(a.x0 - b.x0), Math.abs(a.x1 - b.x1), Math.abs(a.y0 - b.y0) / 2) / Math.max(cw, 8);
    d.loadShow(null); const s0 = d.stepFrame(f); d.setGridDensity(1); const ref = { e: edges(), text: d.text().join('\n'), s: d.getStats() }, out = [];
    for (const k of [0.7, 0.45, 0.3, 0.2]) { const s = d.setGridDensity(k), e = edges(); out.push({ k, e, off: off(ref.e, e, s.view.cell), cols: s.view.cols, cell: s.view.cell, digest: s.digest, frame: s.frame, cam: JSON.stringify(s.camera) }); }
    let least = 1, far = 0; for (let i = 0; i <= 60; i++) { const k = 0.6 + 0.4 * Math.cos((i / 60) * 2 * Math.PI), s = d.setGridDensity(k), e = edges(); least = Math.min(least, e.ink); far = Math.max(far, off(ref.e, e, s.view.cell)); }
    d.setGridDensity(1); const end = { text: d.text().join('\n'), s: d.getStats() }; d.setGridDensity(null); d.loadShow(src);
    return { ref: { ...ref.e, text: ref.text, s: ref.s }, out, end, least, far, cam0: JSON.stringify(s0.camera) }; }, { f: 480, src });
  const rb = dens.ref, worst = Math.max(...dens.out.map((o) => o.off));
  ok(dens.out.every((o) => o.e.W === rb.W && o.e.H === rb.H && o.digest === rb.s.digest && o.frame === rb.s.frame && o.cam === dens.cam0),
    `changing the density leaves the canvas (${rb.W}x${rb.H}), the simulation and the camera alone: ` + dens.out.map((o) => `x${o.k} = ${o.cols} cols of ${o.cell.toFixed(1)} px`).join(', '));
  ok(worst <= 1, `the machine keeps its place on the canvas at every density, to within a character: its sides are at x ${rb.x0} and ${rb.x1} px and its top at y ${rb.y0} px at the stock density; ` + dens.out.map((o) => `x${o.k}: ${o.e.x0}, ${o.e.x1}, ${o.e.y0} (${o.off.toFixed(2)} of a ${o.cell.toFixed(0)} px character)`).join('; '));
  ok(dens.least > 0.5 * rb.ink && dens.far <= 1.5, `a sweep from fine to coarse and back, 61 densities, never blanks the picture or moves it: least ink ${(dens.least * 100).toFixed(1)}% (stock ${(rb.ink * 100).toFixed(1)}%), the machine's outline at most ${dens.far.toFixed(2)} of a character from where it started`);
  ok(dens.end.text === rb.text && dens.end.s.digest === rb.s.digest, 'back at the stock density the characters are exactly the ones it started with');
  const lum = await D((frames) => { const d = window.__dryer, gl = document.getElementById('gl'), c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
    const mean = () => { c.width = gl.width; c.height = gl.height; g.drawImage(gl, 0, 0); const p = g.getImageData(0, 0, c.width, c.height).data; let s = 0; for (let i = 0; i < p.length; i += 4) s += p[i]; return s / (p.length / 4); };
    const out = []; for (const f of frames) { d.stepFrame(f); d.setGridDensity(1); const ref = mean(), row = { f, on: [], off: [] };
      for (const k of [0.7, 0.45, 0.3, 0.2]) { d.renderer.match = true; d.setGridDensity(k); row.on.push(mean() / ref); d.renderer.match = false; d.setGridDensity(k); row.off.push(mean() / ref); } d.renderer.match = true; out.push(row); }
    d.setGridDensity(null); return out; }, [F(sum.booms[0]) - 40, F(sum.booms[0]) + 400, F(sum.booms[0]) + 1500]);
  const span = (k) => { const v = lum.flatMap((r) => r[k]); return [Math.min(...v), Math.max(...v)]; }, on = span('on'), off = span('off');
  ok(on[0] > 0.88 && on[1] < 1.12, `a coarse picture is as bright as the fine one: over three frames and four densities the canvas holds ${on[0].toFixed(2)} .. ${on[1].toFixed(2)} of its stock brightness (${off[0].toFixed(2)} .. ${off[1].toFixed(2)} with the matching switched off)`);
  const sc = await D(() => { const d = window.__dryer, dn = d.director.dens; let lo = 0, hi = 0; for (let i = 1; i < dn.length; i++) { if (dn[i] < dn[lo]) lo = i; } const a = d.stepFrame(lo + 1), b = d.stepFrame(lo + 2); return { lo, cols: a.view.cols, base: a.cols, density: a.view.density, next: b.view.cols, target: a.targetError }; });
  ok(sc.cols < sc.base * 0.6 && Math.abs(sc.next - sc.cols) <= 8, `the script's own density track reaches the picture: ${sc.cols} columns at frame ${sc.lo + 1} (stock ${sc.base}), ${sc.next} on the next frame`);

  // --- unloading, and the hands-on speed staying out of the show ---
  const un = await D(() => { const d = window.__dryer; d.loadShow(null); const s = d.stepFrame(600); return { digest: s.digest, T: { ...d.TL }, scale: s.simScale }; });
  ok(un.digest === base.digest && JSON.stringify(un.T) === JSON.stringify(base.T) && un.scale === 1, 'loadShow(null) gives back the stock 50-second show: its timeline, and frame 600 exactly as before');
  await D(() => { const d = window.__dryer; d.setMode('play'); d.command('time'); d.command('time'); });
  await page.waitForTimeout(800); await page.goto(server.url); await page.waitForFunction(() => window.__dryer && window.__dryer.ready, null, { timeout: 60000 });
  const leak = await D(async (s) => { const d = window.__dryer, kept = d.getStats().timeScale; d.loadShow(s); const a = d.stepFrame(900); d.loadShow(null); d.setMode('show'); d.play(); const f0 = d.getStats().frame, t0 = performance.now(); await new Promise((r) => setTimeout(r, 2500));
    const dt = (performance.now() - t0) / 1000, st = d.getStats(); d.pause(); return { kept, scale: a.simScale, digest: a.digest, rate: (st.frame - f0) / 60 / dt, fps: st.fps }; }, src);
  const ref900 = await D((s) => { const d = window.__dryer; localStorage.clear(); d.loadShow(s); return d.stepFrame(900).digest; }, src);
  ok(leak.kept === 0.25 && leak.digest === ref900 && leak.rate > 0.6, `a hands-on speed of x${leak.kept} kept in localStorage does not reach the show: frame 900 is the same frame, and the show plays at x${leak.rate.toFixed(2)} of real time (${leak.fps.toFixed(0)} fps on the software rasteriser)`);
  ok(errors.length === 0, 'no console errors or shader warnings ' + JSON.stringify(errors.slice(0, 3)));
  await browser.close();
}

// --- v2: the hit chart, the light rig, part groups, emissives, force fields, the lens and the post effects ---
// Small scripts written for the purpose, each compared with a twin that leaves one thing out. Everything is read
// from stepFrame(i), so every comparison is also a statement about determinism.
if (a.only === 'base' || a.only === 'v3') console.log('SKIP the v2 instrument checks (--only ' + a.only + ')');
else if (src.audioData && src.audioData.hit_chart) {
  const browser = await launch(), { page, errors } = await openPage(browser, server.url, 1280, 720, 1);
  const D = (fn, arg) => page.evaluate(fn, arg), chart = src.audioData.hit_chart, AD = src.audioData;
  console.log('== v2 instruments: hit chart of ' + Object.entries(chart).map(([k, v]) => `${k} ${v.length}`).join(', '));
  const quiet = { gain: false, bloom: false, fill: false, glitch: false, sway: false, shake: false, shimmer: false, sparks: false, faults: false };
  const whole = (extra = {}) => ({ title: 'v2 check', duration: 24, phases: { T_RUN: 1 }, events: [], camera: [{ start: 0, to: 'hero' }], mods: quiet, lights: { core: false }, ...extra });
  const apart = (extra = {}) => whole({ events: [{ at: 3, type: 'form' }], camera: [{ start: 0, to: 'exp' }], ...extra });
  await D((audioData) => {
    const d = window.__dryer, gl = document.getElementById('gl'), cv = document.createElement('canvas'), g2 = cv.getContext('2d', { willReadFrequently: true });
    d.setMode('show');
    window.__v2 = {
      load(script) { const s = d.loadShow({ audioData, script }); d.setHud('off'); return s; },
      // mean brightness (0..1) of the character cells, over the whole grid or a box of cells
      lum(box) { const c = d.renderer.readCells(); let s = 0, n = 0; const x0 = box ? Math.max(0, box[0]) : 0, y0 = box ? Math.max(0, box[1]) : 0, x1 = box ? Math.min(c.cols, box[2]) : c.cols, y1 = box ? Math.min(c.rows, box[3]) : c.rows;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += c.g[y * c.cols + x]; n++; } return n ? s / n / 255 : 0; },
      cells() { const c = d.renderer.readCells(); return { cols: c.cols, rows: c.rows, g: Array.from(c.g) }; },
      // the box of cells round a part: its place on the picture, r cells either way
      box(name, rx = 6, ry = 3) { const p = d.project(d.locate(name)); return [Math.round(p.x / 3 - rx), Math.round(p.y / 6 - ry), Math.round(p.x / 3 + rx), Math.round(p.y / 6 + ry)]; },
      pixels() { cv.width = gl.width; cv.height = gl.height; g2.drawImage(gl, 0, 0); return g2.getImageData(0, 0, cv.width, cv.height); },
      hash() { const p = this.pixels().data; let h = 2166136261; for (let i = 0; i < p.length; i += 4) { h ^= p[i] + (p[i + 1] << 8) + (p[i + 2] << 16); h = Math.imul(h, 16777619); } return h >>> 0; },
      bodies() { const o = {}; for (const n of d.bodyNames()) o[n] = d.getBody(n).pos; return o; },
    };
  }, AD);

  // --- 1. rules triggered by the lanes of the hit chart
  const trig = { min_vel: 0.3, every: 2, offset: 1, cooldown: 0.05 }, range = [2, 22];
  const want = (lane) => { const kept = []; let last = -Infinity; for (const h of chart[lane]) if (h.vel >= trig.min_vel && h.t >= range[0] && h.t <= range[1] && h.t - last >= trig.cooldown - 1e-9) { kept.push(h); last = h.t; } return kept.filter((_, i) => (((i - trig.offset) % trig.every) + trig.every) % trig.every === 0); };
  const lanes = Object.keys(chart), kinds = ['light_pulse', 'highlight_group', 'group_impulse', 'force_field_pulse', 'camera_cut', 'camera_roll_kick', 'invert_flash', 'glitch_pulse', 'fov_kick'];
  const s1 = await D((script) => { const s = window.__v2.load(script), dir = window.__dryer.director; return { rules: s.rules, pulses: s.pulses, events: s.events, cuts: s.cameraCuts, warnings: s.warnings, strobe: Array.from(dir.lt.strobe.subarray(0, 24 * 60)) }; },
    whole({ rules: [...lanes.map((lane) => ({ range, trigger: { source: 'hit_chart.' + lane, ...trig }, action: { type: 'light_pulse', light: lane === 'kick' ? 'strobe' : 'rim', amount: 1, hold: 0, decay: 0.05, sensitivity: 0 } })),
      ...kinds.map((type) => ({ range, trigger: { source: 'hit_chart.kick', min_vel: 0.3, cooldown: 0.05 }, action: { type, group: 'fasteners', pool: 'macro', light: 'ambient' } }))] }));
  const exp = lanes.map(want), got = s1.rules.slice(0, lanes.length);
  ok(lanes.length === 6 && got.every((r, i) => r.fired === exp[i].length && (r.fired === 0 || Math.abs(r.first - exp[i][0].t) < 2e-3)),
    `a rule on "hit_chart.<lane>" with min_vel ${trig.min_vel}, every ${trig.every}, offset ${trig.offset}, cooldown ${trig.cooldown} fires on exactly the hits the chart holds: ` + lanes.map((l, i) => `${l} ${got[i].fired}/${exp[i].length}`).join(', '));
  const kickFrames = new Set(exp[0].map((h) => Math.round(h.t * 60))), lit = s1.strobe.map((x, i) => (x > 0.999 ? i : -1)).filter((i) => i >= 0);
  ok(lit.length === kickFrames.size && lit.every((i) => kickFrames.has(i)), `each hit lands on the frame it falls in: the strobe is at full strength on ${lit.length} frames, the ${kickFrames.size} frames round(t * 60) of the kicks (first ${exp[0][0].t} s -> frame ${lit[0]})`);
  const every = s1.rules.slice(lanes.length), allKick = chart.kick.filter((h) => h.vel >= 0.3 && h.t >= range[0] && h.t <= range[1]).length;
  ok(every.length === kinds.length && every.every((r) => r.fired === allKick) && s1.events.group_impulse === allKick && s1.cuts === allKick, `one lane drives every kind of action: ${kinds.join(', ')} each fired ${allKick}x on the kicks`);

  // --- 2. the light rig
  const rig = await D(({ mk, f }) => { const v = window.__v2, d = window.__dryer, out = {};
    const shot = (name, lights, tracks) => { v.load({ ...mk, lights: { core: false, ...lights }, tracks: tracks || {} }); d.stepFrame(f); const c = d.renderer.readCells(); let l = 0, r = 0, n = 0, dark = 0, top = 0; const b = v.box('drum', 30, 16), mid = Math.round((b[0] + b[2]) / 2);
      for (let y = b[1]; y < b[3]; y++) for (let x = b[0]; x < b[2]; x++) { const g = c.g[y * c.cols + x]; if (x < mid) l += g; else r += g; }
      let face = 0, faces = 0; for (const g of c.g) { if (g > 0) { n++; if (g < 90) dark++; if (g > 200) top++; if (g < 170) { face += g; faces++; } } }
      out[name] = { face: face / Math.max(1, faces) / 255, faces, lum: v.lum(), left: l, right: r, drum: v.lum(v.box('drum', 12, 6)), lit: n, dark, top, text: d.text().join('\n'), hash: v.hash() }; };
    shot('stock', {}); shot('none', undefined); shot('dim', { key: { intensity: 0.35 } }); shot('hot', { key: { intensity: 1.8 } });
    shot('fromLeft', { key: { azimuth: -1.9, elevation: 0.5 } }); shot('fromRight', { key: { azimuth: 0.6, elevation: 0.5 } });
    shot('rim', { rim: { intensity: 1.6 } }); shot('core', { core: { at: 'drum', intensity: 3, bass: 0, vocals: 0, radius: 16 } });
    shot('strobe', { strobe: { intensity: 1.5 } }); shot('contrast', {}, { contrast: 2 }); shot('gamma', {}, { gamma: 1.8 });
    v.load({ ...mk, lights: { core: false, key: { orbit: 2 } } }); const o1 = (d.stepFrame(f), d.getStats().lights.key.azimuth), t1 = d.text().join('\n'), o2 = (d.stepFrame(f + 60), d.getStats().lights.key.azimuth), t2 = d.text().join('\n'); d.stepFrame(f); const t3 = d.text().join('\n');
    out.orbit = { turned: o2 - o1, changed: t1 !== t2, same: t1 === t3 };
    return out; }, { mk: whole(), f: 300 });
  ok(rig.stock.hash === rig.none.hash, 'the stock rig is the engine\'s own single light: a script with no "lights" draws the frame the unlit director drew, pixel for pixel');
  ok(rig.dim.lum < rig.stock.lum * 0.97 && rig.hot.lum > rig.stock.lum * 1.04 && rig.dim.drum < rig.stock.drum * 0.9 && rig.hot.drum > rig.stock.drum * 1.08,
    `the key light's intensity drives the luminance of the cells: round the door ${rig.dim.drum.toFixed(3)} at x0.35, ${rig.stock.drum.toFixed(3)} at x1, ${rig.hot.drum.toFixed(3)} at x1.8 (the whole frame, outlines and all: ${rig.dim.lum.toFixed(3)}, ${rig.stock.lum.toFixed(3)}, ${rig.hot.lum.toFixed(3)}; faces only ${rig.dim.face.toFixed(3)}, ${rig.stock.face.toFixed(3)}, ${rig.hot.face.toFixed(3)})`);
  const bal = (s) => s.left / (s.left + s.right);
  ok(bal(rig.fromLeft) > bal(rig.fromRight) + 0.03 && rig.fromLeft.text !== rig.fromRight.text, `its azimuth moves the shading across the machine: the left half of the cabinet holds ${(bal(rig.fromLeft) * 100).toFixed(0)}% of the light lit from the left, ${(bal(rig.fromRight) * 100).toFixed(0)}% lit from the right`);
  ok(Math.abs(rig.orbit.turned - 2) < 1e-3 && rig.orbit.changed && rig.orbit.same, `and it orbits: 2 rad/s turns it ${rig.orbit.turned.toFixed(3)} rad in a second, the characters change with it, and the same frame is the same picture again`);
  ok(rig.rim.lum > rig.stock.lum * 1.03 && rig.core.drum > rig.stock.drum * 1.25 && rig.strobe.lum > rig.stock.lum * 1.3,
    `rim, core and strobe each add their light: the whole frame x${(rig.rim.lum / rig.stock.lum).toFixed(2)} under the rim, the cells round the drum x${(rig.core.drum / rig.stock.drum).toFixed(2)} under the core light inside it, the whole frame x${(rig.strobe.lum / rig.stock.lum).toFixed(2)} under the strobe`);
  ok(rig.contrast.dark < rig.stock.dark * 0.6 && rig.contrast.top >= rig.stock.top && rig.contrast.lit > rig.stock.lit * 0.25 && rig.gamma.lum < rig.stock.lum * 0.9,
    `contrast crushes the darks and keeps the highlights (dim cells ${rig.stock.dark} -> ${rig.contrast.dark}, bright cells ${rig.stock.top} -> ${rig.contrast.top}, ${rig.contrast.lit} cells still drawn), gamma bends the middle (luminance x${(rig.gamma.lum / rig.stock.lum).toFixed(2)} at 1.8)`);

  // --- 3. named part groups: a jolt, a rattle and a spin burst reach their group and nothing else
  const beat = AD.grid.beats.find((t) => t > 6), bf = Math.round(beat * 60);
  const grp = await D(({ mk, rules, bf }) => { const v = window.__v2, d = window.__dryer;
    const run = (script) => { v.load(script); const out = []; for (let f = bf - 1; f <= bf + 26; f++) { const s = d.stepFrame(f); out.push({ top: d.getBody('top').pos[1], screw: d.getBody('screw7').pos, motor: d.getBody('motor').pos, rpm: s.drumRpm, joints: s.jointsAlive, jolts: s.jolts, popped: s.screwsPopped }); } return out; };
    return { off: run(mk), on: run({ ...mk, rules: [rules[0]] }), spun: run({ ...mk, rules: [rules[1]] }), names: d.groupParts('fasteners').length + ',' + d.groupParts(['burner', 'top']).join(' ') }; },
    { mk: whole(), bf, rules: [{ range: [beat - 0.01, beat + 0.01], trigger: { source: 'grid.beats' }, action: { type: 'group_impulse', group: 'top', kind: 'jolt', dir: 'up', amount: 2 } },
      { range: [beat - 0.01, beat + 0.01], trigger: { source: 'grid.beats' }, action: { type: 'group_impulse', group: 'drum', kind: 'spin', amount: 8 } }] });
  const rise = grp.on.map((s, i) => s.top - grp.off[i].top), peak = Math.max(...rise), drift = Math.max(...grp.on.map((s, i) => Math.hypot(...s.motor.map((x, k) => x - grp.off[i].motor[k])))), rpm = Math.max(...grp.spun.map((s, i) => s.rpm - grp.off[i].rpm));
  ok(grp.names === '24,burner valve funnel pipe top' && peak > 1.2 && peak < 2.8 && Math.abs(rise[0]) < 1e-6 && Math.abs(rise[rise.length - 1]) < 0.25 && drift < 1e-6 && grp.on.every((s) => s.joints === 39 && s.popped === grp.off[0].popped),
    `group_impulse moves the group it names and only that: a 2-inch jolt lifts the top plate ${peak.toFixed(2)} in on the beat and lets it back (${rise[rise.length - 1].toFixed(2)} in after 0.45 s), the motor does not move (${drift.toExponential(1)}), all 39 joints hold`);
  ok(rpm > 25, `and a spin burst on the drum group reaches its axle motor: +${rpm.toFixed(0)} rpm on the beat`);

  // --- 4. per-part emissive: a highlight lights the part, a chase steps round the fasteners
  const hats = chart.hihat.filter((h) => h.t > 5 && h.t < 22).slice(0, 5), em = await D(({ mk, bf, beat, hats }) => { const v = window.__v2, d = window.__dryer;
    v.load(mk); d.stepFrame(bf); const box = v.box('top', 14, 3), off = { lum: v.lum(box), em: d.getStats().emissive };
    v.load({ ...mk, rules: [{ range: [beat - 0.01, beat + 0.01], trigger: { source: 'grid.beats' }, action: { type: 'highlight_part', part: 'top', hold: 0.05, decay: 0.2 } },
      { range: [hats[0].t - 0.01, hats[4].t + 0.01], trigger: { source: 'hit_chart.hihat' }, action: { type: 'highlight_group', group: 'fasteners', chase: true, hold: 0.02, decay: 0.05 } }] });
    d.stepFrame(bf); const on = { lum: v.lum(box), em: d.getStats().emissive }; const later = d.stepFrame(bf + 30).emissive.filter((e) => e[0] === 'top');
    const steps = hats.map((h) => { const e = d.stepFrame(Math.round(h.t * 60)).emissive.filter((x) => x[0].startsWith('screw')); return e.length ? e[0][0] : null; });
    return { off, on, later, steps }; }, { mk: whole(), bf, beat, hats });
  ok(em.off.em.length === 0 && em.on.em.some((e) => e[0] === 'top' && e[1] > 0.95) && em.on.lum > em.off.lum * 1.4 && em.later.length === 0,
    `highlight_part lights one part and lets it go: the cells over the top plate go from ${em.off.lum.toFixed(3)} to ${em.on.lum.toFixed(3)} on the beat, and it is dark again half a second later`);
  ok(em.steps.join() === 'screw0,screw1,screw2,screw3,screw4', `a chase steps round the fasteners, one per hi-hat: ${em.steps.join(', ')}`);

  // --- 5. force fields on the exploded view
  const ff = await D(({ mk }) => { const v = window.__v2, d = window.__dryer, key = (a, b, s = 1) => ({ keys: [{ t: a - 0.3, v: 0 }, { t: a, v: s }, { t: b, v: s }, { t: b + 0.3, v: 0 }] });
      const at = (script, frames) => { v.load(script); return frames.map((f) => { const s = d.stepFrame(f); return { b: v.bodies(), mode: s.blastMode, fields: !!s.fields }; }); };
      const F = [690, 840, 1320];
      return { none: at(mk, F), radial: at({ ...mk, fields: { radial_pulse: { strength: key(10, 12), reach: 12 } } }, F), inward: at({ ...mk, fields: { radial_pulse: { strength: key(10, 12, -1), reach: 12 } } }, F),
        swirl: at({ ...mk, fields: { orbital_swirl: { strength: key(10, 14), speed: 0.5, group: 'fasteners' } } }, F), wave: at({ ...mk, fields: { vertical_wave: { strength: key(10, 14), amp: 5, wavelength: 60, speed: 6 } } }, F), fasteners: d.groupParts('fasteners') }; }, { mk: apart() });
  {
    const names = Object.keys(ff.none[0].b), big = names.filter((n) => !n.startsWith('screw')), cen = [0, 1, 2].map((k) => big.reduce((s, n) => s + ff.none[0].b[n][k], 0) / big.length);
    const out = (set, i) => names.reduce((s, n) => s + Math.hypot(...set[i].b[n].map((x, k) => x - cen[k])) - Math.hypot(...ff.none[i].b[n].map((x, k) => x - cen[k])), 0) / names.length;
    const far = (set, i, list = names) => Math.max(...list.map((n) => Math.hypot(...set[i].b[n].map((x, k) => x - ff.none[i].b[n][k]))));
    const worst = (set, i) => names.map((n) => [n, Math.hypot(...set[i].b[n].map((x, k) => x - ff.none[i].b[n][k]))]).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[0] + ' ' + x[1].toFixed(2)).join(', ');
    if (a.debug) console.log('   after radial:', worst(ff.radial, 2), '| after wave:', worst(ff.wave, 2), '| after swirl:', worst(ff.swirl, 2));
    const air = names.filter((n) => ff.none[2].b[n][1] > 2.5);   // a screw lying on the floor stays where friction leaves it
    const inView = (set) => set.every((s) => names.every((n) => s.b[n].every(Number.isFinite) && s.b[n][1] > -0.6 && Math.hypot(s.b[n][0], s.b[n][2]) < 160));
    ok(ff.radial[0].mode === 'explode' && ff.radial[0].fields && out(ff.radial, 0) > 1.5 && out(ff.inward, 0) < -1.5 && far(ff.radial, 0) < 16 && far(ff.radial, 2, air) < 0.6 && inView(ff.radial) && inView(ff.inward),
      `radial_pulse pushes the floating parts out and back: on average ${out(ff.radial, 0).toFixed(1)} units further from the middle while it plays (${out(ff.inward, 0).toFixed(1)} with the sign turned), none more than ${far(ff.radial, 0).toFixed(1)} from its place (reach 12), all that hang in the air back within ${far(ff.radial, 2, air).toFixed(2)} once it stops`);
    const others = names.filter((n) => !ff.fasteners.includes(n));
    ok(far(ff.swirl, 1, ff.fasteners) > 6 && far(ff.swirl, 1, others) < 0.5 && far(ff.swirl, 2) < 1.5 && inView(ff.swirl),
      `orbital_swirl carries the fasteners round the drum's axis and leaves the rest alone: a screw is up to ${far(ff.swirl, 1, ff.fasteners).toFixed(1)} units along its orbit after 4 s, no other part has moved more than ${far(ff.swirl, 1, others).toFixed(2)}, and the screws are home (${far(ff.swirl, 2).toFixed(2)}) after it lets go`);
    const dy = names.map((n) => ff.wave[1].b[n][1] - ff.none[1].b[n][1]), side = Math.max(...names.map((n) => Math.hypot(ff.wave[1].b[n][0] - ff.none[1].b[n][0], ff.wave[1].b[n][2] - ff.none[1].b[n][2])));
    ok(Math.max(...dy) > 2 && Math.min(...dy) < -2 && side < 1 && far(ff.wave, 2, air) < 0.6 && inView(ff.wave),
      `vertical_wave sends a wave through the suspended parts: at one moment they stand from ${Math.min(...dy).toFixed(1)} to +${Math.max(...dy).toFixed(1)} units off their places, up and down only (${side.toFixed(2)} sideways)`);
  }

  // --- 6. the lens: field of view, dolly zoom, roll
  const lens = await D(({ mk }) => { const v = window.__v2, d = window.__dryer, f = 300;
    const span = () => { const a = d.project(d.locate('sideL')), b = d.project(d.locate('sideR')); return { w: Math.hypot(b.x - a.x, b.y - a.y), ang: Math.atan2(b.y - a.y, b.x - a.x) }; };
    const shot = (tracks) => { v.load({ ...mk, tracks }); const s = d.stepFrame(f); return { cam: s.camera, ...span(), text: d.text().join('\n') }; };
    const out = { plain: shot({}), wide: shot({ fov: 1.6 }), dolly: shot({ fov: { keys: [{ t: 0, v: 1.6 }], dolly: 1 } }), roll: shot({ roll: 0.3 }) };
    // the picture itself is rolled, not only the rig's own projection: the part under a projected point is still that part
    const r = document.getElementById('gl').getBoundingClientRect(), st = d.getStats(), p = d.project(d.locate('top')); out.pick = d.pick(r.left + (p.x / (st.cols * 3)) * r.width, r.top + (p.y / (st.rows * 6)) * r.height);
    return out; }, { mk: whole() });
  ok(Math.abs(lens.wide.cam.fov - 1.6) < 1e-6 && Math.abs(lens.wide.w / lens.plain.w - 1 / 1.6) < 0.02 && Math.abs(lens.wide.cam.D - lens.plain.cam.D) < 1e-6 && lens.wide.text !== lens.plain.text,
    `the fov track changes the lens, not the camera's place: at x1.6 the cabinet is ${(lens.wide.w / lens.plain.w).toFixed(3)} as wide on the picture (1/1.6 = 0.625)`);
  ok(Math.abs(lens.dolly.w / lens.plain.w - 1) < 0.03 && Math.abs(lens.dolly.cam.D / lens.plain.cam.D - 1 / 1.6) < 0.01 && lens.dolly.text !== lens.plain.text,
    `with "dolly": 1 it is a dolly zoom: the camera moves in to ${(lens.dolly.cam.D / lens.plain.cam.D).toFixed(3)} of the distance and the cabinet keeps its size (x${(lens.dolly.w / lens.plain.w).toFixed(3)}) while the perspective opens`);
  ok(Math.abs(lens.roll.cam.roll - 0.3) < 1e-6 && Math.abs(Math.abs(lens.roll.ang - lens.plain.ang) - 0.3) < 0.01 && Math.abs(lens.roll.w / lens.plain.w - 1) < 0.01 && lens.pick === 'top',
    `the roll track tilts the picture: 0.3 rad turns the line between the cabinet's sides by ${Math.abs(lens.roll.ang - lens.plain.ang).toFixed(3)} rad, and the part drawn under a projected point is still that part (${lens.pick})`);
  const sn = chart.snare.filter((h) => h.vel >= 0.5 && h.t > 9.5 && h.t < 22).slice(0, 2);
  const kick = await D(({ mk, sn }) => { const v = window.__v2, d = window.__dryer;
    v.load({ ...mk, rules: [{ range: [sn[0].t - 0.01, sn[1].t + 0.01], trigger: { source: 'hit_chart.snare', min_vel: 0.5 }, action: { type: 'camera_roll_kick', angle: 0.1, attack: 0, decay: 0.3 } },
      { range: [sn[0].t - 0.01, sn[1].t + 0.01], trigger: { source: 'hit_chart.snare', min_vel: 0.5 }, action: { type: 'fov_kick', amount: 1.4, attack: 0, decay: 0.3, sensitivity: 0 } }] });
    return sn.map((h) => { const f = Math.round(h.t * 60), a = d.stepFrame(f - 1).camera, b = d.stepFrame(f).camera, c = d.stepFrame(f + 24).camera; return { before: [a.roll, a.fov], on: [b.roll, b.fov], after: [c.roll, c.fov] }; }); }, { mk: whole(), sn });
  ok(kick.length === 2 && kick[0].on[0] > 0.05 && kick[1].on[0] < -0.05 && kick.every((k) => k.before[0] === 0 && Math.abs(k.before[1] - 1) < 1e-6 && Math.abs(k.on[1] - 1.4) < 1e-4 && Math.abs(k.after[0]) < 1e-3 && Math.abs(k.after[1] - 1) < 1e-3),
    `camera_roll_kick and fov_kick land on the snare's frame and die away: roll ${kick.map((k) => k.on[0].toFixed(3)).join(' then ')} rad (alternating), lens x${kick[0].on[1].toFixed(2)}, both neutral the frame before and 0.4 s after`);

  // --- 7. post effects: invert flash, tear, tint
  const bar = AD.grid.downbeats.find((t) => t > 6), xf = Math.round(bar * 60);
  const post = await D(({ mk, bar, xf }) => { const v = window.__v2, d = window.__dryer, mean = (im) => { let s = 0; for (let i = 0; i < im.data.length; i += 4) s += im.data[i]; return s / (im.data.length / 4) / 255; };
    const grey = (im) => { for (let i = 0; i < im.data.length; i += 4) if (im.data[i] !== im.data[i + 1] || im.data[i] !== im.data[i + 2]) return false; return true; };
    v.load(mk); d.stepFrame(xf); const ref = v.pixels(), refText = d.text().join('\n'), cell = d.getStats().cell;
    const at = [bar - 0.01, bar + 0.01];
    v.load({ ...mk, rules: [{ range: at, trigger: { source: 'grid.downbeats' }, action: { type: 'invert_flash', frames: 2 } }] });
    const inv = [xf - 1, xf, xf + 1, xf + 2].map((f) => { d.stepFrame(f); const im = v.pixels(); return { mean: mean(im), grey: grey(im), flag: d.getStats().look.invert }; });
    d.stepFrame(xf); const im = v.pixels(); let exact = true; for (let i = 0; i < im.data.length; i += 4) if (im.data[i] !== 255 - ref.data[i]) { exact = false; break; }
    v.load({ ...mk, rules: [{ range: at, trigger: { source: 'grid.downbeats' }, action: { type: 'glitch_pulse', amount: 1, hold: 0.05 } }] });
    d.stepFrame(xf); const g = v.pixels(), W = g.width, H = g.height, ch = cell[1], cw = cell[0], rows = Math.floor(H / ch); let torn = 0, shifted = 0, still = 0; const shifts = new Set();
    // each row of characters is either untouched or the same row a whole number of characters to the side
    for (let r = 0; r < rows; r++) { const y0 = r * ch; let same = true; for (let y = y0; y < y0 + ch && same; y++) for (let x = 0; x < W; x++) if (g.data[(y * W + x) * 4] !== ref.data[(y * W + x) * 4]) { same = false; break; }
      if (same) { still++; continue; } torn++;
      for (let k = -40; k <= 40; k++) { if (!k) continue; const dx = k * cw; let okk = true; for (let y = y0; y < y0 + ch && okk; y++) for (let x = Math.max(0, dx); x < Math.min(W, W + dx); x++) if (g.data[(y * W + x) * 4] !== ref.data[(y * W + x - dx) * 4]) { okk = false; break; } if (okk) { shifted++; shifts.add(k); break; } } }
    const tear = { torn, shifted, still, rows, shifts: [...shifts].sort((a, b) => a - b), text: d.text().join('\n') === refText, strength: d.getStats().look.tear, after: (d.stepFrame(xf + 30), v.hash()) }; v.load(mk); d.stepFrame(xf + 30); tear.clean = v.hash();
    v.load({ ...mk, tracks: { tintAmount: 1 }, tint: 'amber' }); d.stepFrame(xf); const t = v.pixels(); let r = 0, gg = 0, b = 0, n = 0; for (let i = 0; i < t.data.length; i += 4) if (t.data[i] > 60) { r += t.data[i]; gg += t.data[i + 1]; b += t.data[i + 2]; n++; }
    return { inv, exact, tear, tint: { r: r / n, g: gg / n, b: b / n, lit: n }, mono: grey(ref) }; }, { mk: whole(), bar, xf });
  ok(post.inv[0].flag === 0 && post.inv[1].flag === 1 && post.inv[2].flag === 1 && post.inv[3].flag === 0 && post.inv[1].mean > 0.8 && post.inv[0].mean < 0.2 && post.inv[3].mean < 0.2 && post.exact && post.inv.every((x) => x.grey),
    `invert_flash turns the picture black on white for exactly the frames asked for: mean level ${post.inv.map((x) => x.mean.toFixed(2)).join(' / ')} on the frames before, on, on, after; the inverted frame is the plain one with every pixel inverted`);
  ok(post.tear.torn >= 3 && post.tear.shifted === post.tear.torn && post.tear.still > post.tear.rows * 0.3 && post.tear.text && post.tear.strength > 0.9 && post.tear.after === post.tear.clean,
    `glitch_pulse tears rows of characters sideways and nothing else: ${post.tear.torn} of ${post.tear.rows} rows displaced, each by a whole number of characters (${post.tear.shifts.join(', ')}), the characters themselves untouched, and the picture clean again once it has passed`);
  ok(post.mono && post.tint.lit > 1000 && post.tint.r > post.tint.g * 1.2 && post.tint.g > post.tint.b * 1.5, `monochrome unless asked: R = G = B on every pixel without a tint; with tintAmount 1 and "amber" the lit pixels average ${post.tint.r.toFixed(0)} / ${post.tint.g.toFixed(0)} / ${post.tint.b.toFixed(0)}`);

  // --- 7b. the three additions for the final cut: a labels-only HUD, a gravity track, ballistic blasts
  const lab = await D(({ mk }) => { const v = window.__v2, d = window.__dryer, hudPx = () => { const h = document.getElementById('hud'), p = h.getContext('2d').getImageData(0, 0, h.width, h.height).data; let n = 0; for (let i = 3; i < p.length; i += 4) if (p[i]) n++; return n; };
    v.load({ ...mk, hud: { mode: 'labels_only', labels: [{ range: [10, 14], parts: ['drum', 'motor', 'door'] }] } }); d.setHud('clean');
    const at = (f) => { const s = d.stepFrame(f); return { cells: s.hudCells, px: hudPx(), text: d.text().join('\n') }; }, out = { before: at(300), during: at(720), after: at(900) };
    v.load(mk); d.setHud('clean'); out.full = at(720); d.setHud('off'); return out; }, { mk: apart() });
  if (a.debug) console.log(JSON.stringify({ lab: Object.fromEntries(Object.entries(lab).map(([k, x]) => [k, { cells: x.cells, px: x.px, hits: ['DRUM + BAFFLES', 'DRIVE MOTOR', 'DOOR ASSY', 'TUMBLE DRYER', 'PHASE', 'GAS VALVE', 'FIG.1'].filter((w) => x.text.includes(w)) }])) }));
  ok(lab.before.cells === 0 && lab.before.px === 0 && lab.after.cells === 0 && lab.after.px === 0 && /DRUM \+ BAFFLES/.test(lab.during.text) && /DRIVE MOTOR/.test(lab.during.text) && /DOOR ASSY/.test(lab.during.text)
    && !/TUMBLE DRYER|PHASE|GAS VALVE|FIG\.1/.test(lab.during.text) && /TUMBLE DRYER/.test(lab.full.text) && lab.during.cells < lab.full.cells * 0.5,
    `"hud": { "mode": "labels_only" } leaves the frame empty of text (${lab.before.px} HUD pixels outside a label window) and draws only the callouts asked for inside one: ${lab.during.cells} cells for drum, motor and door, no header, phase, telemetry or timeline (${lab.full.cells} cells in the full HUD)`);
  const bl = await D(({ mk }) => { const v = window.__v2, d = window.__dryer, height = () => { const b = v.bodies(), n = Object.keys(b); return n.reduce((s, k) => s + b[k][1], 0) / n.length; };
    const run = (extra, frames) => { v.load({ ...mk, ...extra }); return frames.map((f) => { const s = d.stepFrame(f); return { y: height(), settled: s.settled, springs: s.springs, g: s.gravityScale, mode: s.blastMode, joints: s.jointsAlive, err: s.targetError, low: s.lowestBody }; }); };
    const B = (o) => [{ at: 3, type: 'blast', ...o }], F = [216, 480];
    return { caught: run({ events: B({}) }, F), free: run({ events: B({ free: true }) }, F), late: run({ events: B({ springDelay: 2 }) }, [270, 600]),
      float: run({ events: B({ free: true }), tracks: { gravity: 0 } }, F), heavy: run({ events: B({ free: true }), tracks: { gravity: 2 } }, F),
      slam: run({ events: B({ free: true }), tracks: { gravity: { keys: [{ t: 0, v: 0 }, { t: 6, v: 0 }, { t: 6.02, v: 1.8, ease: 'step' }] } } }, [359, 420]),
      formed: run({ events: [...B({ free: true }), { at: 6, type: 'form' }] }, [350, 720]), home: run({ events: [...B({ free: true }), { at: 6, type: 'reassemble' }, { at: 12, type: 'rearm' }] }, [350, 715, 726]),
      whole: run({ events: [], tracks: { gravity: 0 } }, [300]) }; }, { mk: whole({ camera: [{ start: 0, to: 'debris' }] }) });
  if (a.debug) console.log(JSON.stringify(bl));
  ok(bl.caught[1].springs === 1 && bl.caught[1].settled > 0.85 && bl.free[1].springs === 0 && bl.free[1].settled < 0.15 && bl.free[1].y < 6 && bl.free[1].low > -0.6 && bl.free[0].y > bl.free[1].y + 3,
    `a blast with "free": true is ballistic: no spring takes hold (${bl.free[1].springs}), the parts rise to a mean height of ${bl.free[0].y.toFixed(1)} and are on the floor 5 s later (${bl.free[1].y.toFixed(1)}), where the plain blast has ${(bl.caught[1].settled * 100).toFixed(0)}% of them in the exploded view`);
  ok(bl.late[0].springs === 0 && bl.late[1].springs === 1 && bl.late[1].settled > 0.8 && bl.formed[0].springs === 0 && bl.formed[1].settled > 0.85,
    `"springDelay": 2 lets them fly for two seconds first and then gathers them (${(bl.late[1].settled * 100).toFixed(0)}% in place), and a form after a free blast lifts them off the floor into the exploded view (${(bl.formed[1].settled * 100).toFixed(0)}%)`);
  ok(bl.home[0].mode === 'explode' && bl.home[1].mode === 'reassemble' && bl.home[1].err < 0.5 && bl.home[2].joints === 39 && bl.home[2].mode === 'idle',
    `reassemble takes the parts straight from the floor of a free blast back into the machine (worst error ${bl.home[1].err.toFixed(3)} units before the rearm, ${bl.home[2].joints} joints after it)`);
  ok(bl.float[1].g === 0 && bl.heavy[0].g === 2 && bl.float[1].y > bl.free[1].y + 20 && bl.heavy[0].y < bl.free[0].y - 1 && bl.slam[0].g === 0 && Math.abs(bl.slam[1].g - 1.8) < 1e-6 && bl.slam[0].y > 30 && bl.slam[1].y < bl.slam[0].y - 10 && bl.whole[0].joints === 39,
    `the gravity track is the room's gravity: at 0 the debris of a free blast keeps drifting (mean height ${bl.float[1].y.toFixed(0)} after 5 s against ${bl.free[1].y.toFixed(1)} at 1), at 2 it comes down sooner, and a step from 0 to 1.8 slams what was floating at ${bl.slam[0].y.toFixed(0)} down to ${bl.slam[1].y.toFixed(0)} in a second; a whole machine does not care (39 joints at 0 g)`);

  // --- 8. all of it together, in the stress-test script: the same frame is the same frame
  const infra = json('public/demo/mv_script_v2_infra.json');
  const det = await D((script) => { const v = window.__v2, d = window.__dryer, s = v.load(script), pts = [920, 1009, 1100, 1290, 1390, 1500, 1700];
    const snap = (f) => { const st = d.stepFrame(f); return [st.digest, d.text().join('\n'), JSON.stringify(st.camera), JSON.stringify(st.look), JSON.stringify(st.lights), JSON.stringify(st.emissive), JSON.stringify(st.fields), v.hash()].join('|'); };
    const first = pts.map(snap); d.seek(0); const again = pts.map(snap), back = pts.slice().reverse().map(snap).reverse();
    const info = pts.map((f) => { const st = d.stepFrame(f); return { f, lit: st.emissive.length, roll: st.camera.roll, fov: st.camera.fov, fields: !!st.fields, invert: st.look.invert }; });
    return { again: first.every((x, i) => x === again[i]), back: first.every((x, i) => x === back[i]), info, warnings: s.warnings, pulses: s.pulses, impulses: s.events.group_impulse, cuts: s.cameraCuts }; }, infra);
  ok(det.warnings.length === 0 && Object.keys(det.pulses).length >= 7 && det.impulses > 20 && det.cuts > 5, `the stress-test script compiles clean and plays every instrument: ${Object.entries(det.pulses).map(([k, n]) => `${k} x${n}`).join(', ')}, group_impulse x${det.impulses}, ${det.cuts} macro cuts`);
  ok(det.again && det.back, `and stepFrame(i) is deterministic through all of it (bodies, characters, camera with lens and roll, lights, emissives, fields and the pixels on the canvas): frames ${det.info.map((x) => x.f).join(', ')}, from the top twice and by seeking backward`);
  ok(errors.length === 0, 'no console errors or shader warnings from the v2 instruments ' + JSON.stringify(errors.slice(0, 3)));
  await browser.close();
} else console.log('SKIP the v2 instrument checks (this audio_data.json has no hit_chart; encode it again with dryer-audio-encoder 2.1)');

// --- the v3 instruments, and the framing audit of the script
if (a.only !== 'base' && a.only !== 'v2' && src.audioData && src.audioData.hit_chart) await runV3({ server, src, ok, a });
else console.log('SKIP the v3 instrument checks');

server.close();
console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
process.exit(fails.length ? 1 : 0);
