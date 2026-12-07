// Checks of the music-video layer against the production build, in headless Chromium:
//
//   node scripts/verify_mv.mjs --audio-data audio_data.json --script public/demo/mv_script.json [--audio song.mp3]
//
// It wants a script with at least one rearm and two blasts, some slow motion and a moving character density (the
// demo script has all of them). Determinism and the density checks run on the software rasteriser; the audio-sync
// check, which needs real time, runs on the GPU and is skipped without --audio (a file this Chromium can decode:
// mp3, wav, flac, ogg; Playwright's Chromium has no AAC).
import fs from 'node:fs';
import path from 'node:path';
import { serveDist, launch, openPage, args, ROOT } from './lib.mjs';

const a = args({ script: 'public/demo/mv_script.json' });
const file = (p) => path.resolve(ROOT, String(p)), json = (p) => JSON.parse(fs.readFileSync(file(p), 'utf8'));
const src = { audioData: a.audioData ? json(a.audioData) : undefined, track: a.track ? json(a.track) : undefined, script: json(a.script) };
const fails = [];
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails.push(m); };
const server = await serveDist(a.audio ? { '/__song': file(a.audio) } : {});

{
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

// --- live playback locked to the audio's clock (real time, so on the GPU) ---
if (a.audio) {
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

server.close();
console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
process.exit(fails.length ? 1 : 0);
