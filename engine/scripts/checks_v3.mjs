// The checks for the third cut's instruments, run by verify_mv.mjs (alone with --only v3):
//
//   framing        a pose with a "frame" holds its subject whole in a 16:9 picture and in a 9:16 one, whatever kicks it
//   trackPart      a camera rides on a live part, eased, in the middle of the picture
//   floor          "floor": { grid, scorch, ring } takes the marks off the floor and leaves the floor
//   stepped time   "timeScale": { step } moves the simulation only on the beat
//   shock          further explosions in a machine that is already apart, and the soft wall that holds the cloud
//   density        a ramp from fine to coarse and back has no step in brightness
//   the audit      the script itself, shot by shot, in 1280x720 and 720x1280: nothing it frames leaves the picture
import { launch, openPage } from './lib.mjs';

export const SIZES = [[1280, 720], [720, 1280]];
const quiet = { gain: false, bloom: false, fill: false, glitch: false, sway: false, shake: false, shimmer: false, sparks: false, faults: false };
const base = (extra = {}) => ({ title: 'v3 check', duration: 24, phases: { T_RUN: 1 }, events: [], camera: [{ start: 0, to: { frame: 'machine', yaw: -0.75, pitch: 0.28 } }], mods: quiet, lights: { core: false }, hud: { mode: 'labels_only' }, ...extra });

// The framing of a show, shot by shot, on a page of one size. Returns { rows, worst, shots }: a row per audited frame.
export async function auditShow(page, src, { perShot = 3 } = {}) {
  return page.evaluate(({ src, perShot }) => {
    const d = window.__dryer; d.setMode('show'); const sum = d.loadShow(src); d.setHud('off'); d.stepFrame(0);
    const shots = d.shots(), dir = d.director, F = (t) => Math.round(t * 60), frames = new Map();
    const add = (t, why, shot) => { const f = Math.min(dir.frames - 1, Math.max(1, F(t))); if (!frames.has(f)) frames.set(f, { why, shot }); };
    shots.forEach((s, i) => {
      const end = i + 1 < shots.length ? shots[i + 1].start : sum.duration, len = end - s.start;
      add(s.start + 2 / 60, 'start', i); if (len > 0.5) { for (let k = 1; k < perShot; k++) add(s.start + (len * k) / perShot, 'during', i); add(end - 2 / 60, 'end', i); }
    });
    for (const e of dir.events) if (e.type === 'blast' || e.type === 'shock') for (const dt of [0.1, 0.4, 1, 2]) add(e.t + dt, e.type + ' +' + dt + ' s', dir.cueAt(e.t + dt));
    const rows = [];
    for (const f of [...frames.keys()].sort((x, y) => x - y)) {
      const s = d.stepFrame(f), fr = d.framing(), all = d.framing('dryer'), c = s.camera, m = frames.get(f);
      rows.push({ f, t: f / 60, why: m.why, shot: m.shot, subject: fr.subject, kind: fr.kind, crop: fr.crop, clip: fr.clip, cover: fr.cover, whole: all.clip, state: s.blastMode, springs: s.springs, yaw: c.yaw, pitch: c.pitch, D: c.D, fov: c.fov ?? 1, density: s.view.density, cols: s.view.cols, scale: s.simScale, base: dir.tsBase[f - 1], stepped: s.stepped, shocks: s.shocks, contain: s.contain, gravity: s.gravityScale });
    }
    return { rows, shots, portrait: d.getStats().portrait, warnings: sum.warnings };
  }, { src, perShot });
}

export async function runV3({ server, src, ok, a }) {
  const AD = src.audioData, browser = await launch(), { page, errors } = await openPage(browser, server.url, 1280, 720, 1), D = (fn, arg) => page.evaluate(fn, arg);
  console.log('== v3 instruments');
  await D((audioData) => {
    const d = window.__dryer; d.setMode('show');
    window.__v3 = { load(script, silent) { const s = d.loadShow(silent ? { script } : { audioData, script }); d.setHud('off'); return s; },
      dist(name, c) { const p = d.getBody(name).pos; return Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]); },
      light() { const gl = document.getElementById('gl'), cv = this.cv || (this.cv = document.createElement('canvas')), g = cv.getContext('2d', { willReadFrequently: true }); cv.width = gl.width; cv.height = gl.height; g.drawImage(gl, 0, 0); const p = g.getImageData(0, 0, cv.width, cv.height).data; let s = 0; for (let i = 0; i < p.length; i += 4) s += p[i]; return s / (p.length / 4) / 255; } };
  }, AD);

  // --- 1. framing: the same poses, both ways up, with kicks and a wider and a longer lens thrown at them
  const kicks = [{ range: [2, 20], trigger: { source: 'grid.beats' }, action: { type: 'camera_orbit_kick', dyaw: 0.3, dpitch: 0.1, zoom: 1.6, alternate: true, dur: 0.1, decay: 0.3 } }, { range: [2, 20], trigger: { source: 'grid.beats', offset: 1, every: 2 }, action: { type: 'fov_kick', amount: 0.7, attack: 0, decay: 0.3 } }];
  const cams = [{ start: 0, to: { frame: 'machine', yaw: -0.75, pitch: 0.28 } }, { start: 5, to: { frame: 'machine', yaw: 0.2, pitch: 0.05 } }, { start: 8, end: 12, to: { frame: 'machine', yaw: 2.4, pitch: 0.7 } }, { start: 12, to: { frame: 'machine', yaw: -0.4, pitch: -0.1, fill: 0.7 }, orbitSpeed: 0.8 }, { start: 16, to: { frame: ['door', 'gasket'], yaw: 0.3, pitch: 0.1 } }];
  const frameAt = [150, 290, 330, 420, 540, 660, 800, 900, 1010, 1100], fr = {};
  for (const [w, h] of SIZES) {
    await page.setViewportSize({ width: w, height: h }); await page.waitForFunction((tall) => window.__dryer.getStats().portrait === tall, h > w, { timeout: 10000 });
    fr[w + 'x' + h] = await D(({ framed, legacy, frames }) => { const v = window.__v3, d = window.__dryer, run = (script) => { v.load(script); return frames.map((f) => { d.stepFrame(f); const x = d.framing(); return { f, clip: x.clip, cover: x.cover, sub: x.subject }; }); };
      return { framed: run(framed), legacy: run(legacy), portrait: d.getStats().portrait }; },
    { framed: base({ camera: cams, rules: kicks }), legacy: base({ camera: [{ start: 0, to: { preset: 'hero', zoom: 1.6 } }], rules: kicks }), frames: frameAt });
  }
  const worst = (l) => Math.max(...l.map((x) => x.clip)), tight = (l) => Math.max(...l.map((x) => Math.max(...x.cover)));
  const L = fr['1280x720'], P = fr['720x1280'];
  if (a.debug) console.log(JSON.stringify(P.framed.map((x) => [x.f, +x.clip.toFixed(3), x.sub])));
  ok(!L.portrait && P.portrait && worst(L.framed) <= 0.002 && worst(P.framed) <= 0.002 && tight(L.framed) > 0.6 && tight(P.framed) > 0.6,
    `a pose with a "frame" holds its subject whole in both pictures, at five headings, orbiting, through zoom kicks of x1.6 and a lens 30% longer: worst reach past an edge ${(worst(L.framed) * 100).toFixed(1)}% of the picture at 1280x720, ${(worst(P.framed) * 100).toFixed(1)}% at 720x1280 (negative: clear of it), filling up to ${(tight(L.framed) * 100).toFixed(0)}% and ${(tight(P.framed) * 100).toFixed(0)}% of the limiting side`);
  ok(worst(L.legacy) > 0.02 || worst(P.legacy) > 0.02, `where the same kicks on a plain preset with a zoom do clip the dryer (${(worst(L.legacy) * 100).toFixed(0)}% past the edge at 1280x720, ${(worst(P.legacy) * 100).toFixed(0)}% at 720x1280): the check can tell`);
  const over = await D((script) => { const v = window.__v3, d = window.__dryer; v.load(script); const s = d.stepFrame(120); return { pitch: s.camera.pitch, portrait: s.portrait }; }, base({ camera: [{ start: 0, to: { frame: 'machine', yaw: -0.5, pitch: 0.2 }, portrait: { pitch: 0.5 }, landscape: { pitch: 0.1 } }] }));
  await page.setViewportSize({ width: 1280, height: 720 }); await page.waitForFunction(() => !window.__dryer.getStats().portrait, null, { timeout: 10000 });
  const over2 = await D(() => window.__dryer.stepFrame(120).camera.pitch);
  ok(over.portrait && Math.abs(over.pitch - 0.5) < 1e-6 && Math.abs(over2 - 0.1) < 1e-6, `a cue's "portrait" and "landscape" keys are laid over its pose by the shape of the picture (pitch ${over.pitch.toFixed(2)} at 720x1280, ${over2.toFixed(2)} at 1280x720)`);

  // --- 2. trackPart
  const tp = await D((script) => { const v = window.__v3, d = window.__dryer, s = v.load(script), out = { warnings: s.warnings, rows: [] }, g = d.getStats(); let prev = null, jump = 0, travel = 0, p0 = null;
    for (let f = 420; f <= 760; f += 4) { const st = d.stepFrame(f), fr = d.framing(), c = d.project(d.locate('motor')), tg = st.camera.tg, p = d.getBody('motor').pos;
      if (prev) jump = Math.max(jump, Math.hypot(tg[0] - prev[0], tg[1] - prev[1], tg[2] - prev[2])); prev = tg.slice(); if (p0) travel += Math.hypot(p[0] - p0[0], p[1] - p0[1], p[2] - p0[2]); p0 = p;
      out.rows.push({ f, sub: fr.subject, clip: fr.clip, off: Math.hypot(c.x / (g.cols * 3) - 0.5, c.y / (g.rows * 6) - 0.5), lag: Math.hypot(tg[0] - d.locate('motor')[0], tg[1] - d.locate('motor')[1], tg[2] - d.locate('motor')[2]) }); }
    d.stepFrame(900); out.sock = d.framing().subject; return { ...out, jump, travel }; },
  base({ events: [{ at: 3, type: 'form' }, { at: 9, type: 'shock', power: 1.2 }], camera: [{ start: 0, to: { frame: 'machine', yaw: -0.75, pitch: 0.28 } }, { start: 5, end: 7, to: { trackPart: 'motor', yaw: -1.0, pitch: 0.25 }, ease: 'inout' }, { start: 14, to: { trackPart: 'sock', yaw: -0.4, pitch: 0.2 } }] }));
  const calm = tp.rows.filter((r) => r.f >= 430 && r.f < 540), hit = tp.rows.filter((r) => r.f >= 540);
  if (a.debug) console.log(JSON.stringify({ jump: tp.jump, travel: tp.travel, calm: calm.slice(0, 3), hit: hit.slice(0, 12) }));
  ok(tp.warnings.length === 0 && calm.every((r) => r.sub === 'motor' && r.clip < 0 && r.off < 0.03) && hit.every((r) => r.clip < 0.001 && r.off < 0.3) && Math.max(...hit.map((r) => r.lag)) > 0.5 && tp.travel > 5 && tp.jump < tp.travel * 0.25 && tp.sock === 'cloth0',
    `"trackPart": "motor" rides on the part: in the middle of the picture while it floats (within ${(Math.max(...calm.map((r) => r.off)) * 100).toFixed(1)}% of the picture), and when a shock throws it ${tp.travel.toFixed(0)} units the camera eases after it (up to ${Math.max(...hit.map((r) => r.lag)).toFixed(1)} units behind, never more than ${tp.jump.toFixed(1)} units in 4 frames, the part always in frame); "sock" is the sock`);

  // --- 3. the floor's marks
  const fl = await D(({ on, off, blastOn, blastOff }) => { const v = window.__v3, d = window.__dryer, g = () => { const s = d.getStats(), c = d.renderer.readCells(), b = d.framing('dryer').box; let out = 0, tot = 0;
      for (let y = 0; y < c.rows; y++) for (let x = 0; x < c.cols; x++) { const u = (x + 0.5) / c.cols, w = (y + 0.5) / c.rows; if (c.g[y * c.cols + x] > 20) { tot++; if (u < b[0] - 0.03 || u > b[2] + 0.03 || w < b[1] - 0.03 || w > b[3] + 0.03) out++; } } return { out, tot, floor: s.floor, puffs: s.puffs, sparks: s.sparks }; };
    const one = (script, f) => { v.load(script); const s = d.stepFrame(f); return { ...g(), digest: s.digest, low: s.lowestBody, mode: s.blastMode }; };
    return { on: one(on, 90), off: one(off, 90), bOn: one(blastOn, 300), bOff: one(blastOff, 300), late: one(blastOff, 600) }; },
  { on: base(), off: base({ floor: { grid: false, scorch: false, ring: false } }), blastOn: base({ events: [{ at: 3, type: 'blast', free: true }] }), blastOff: base({ events: [{ at: 3, type: 'blast', free: true }], floor: { grid: false, scorch: false, ring: false } }) });
  if (a.debug) console.log(JSON.stringify(fl));
  ok(fl.on.out > 40 && fl.off.out === 0 && fl.off.floor.grid === false && fl.on.digest === fl.off.digest && fl.bOn.tot > fl.bOff.tot + 20 && fl.bOn.digest === fl.bOff.digest && fl.late.low > -0.6 && fl.late.low < 3,
    `"floor": { "grid": false, "scorch": false, "ring": false } leaves nothing drawn round the machine (${fl.off.out} lit cells outside it, ${fl.on.out} with the floor's marks) and takes the scorch and the shock ring away after a blast (${fl.bOff.tot} lit cells in all against ${fl.bOn.tot}), while the floor itself is still there: the debris of a free blast lies on it (lowest part at ${fl.late.low.toFixed(2)}) and every body is exactly where it is with the marks drawn`);

  // --- 4. beat-stepped slow motion
  const stepScript = (on, extra = {}) => base({ events: [{ at: 3, type: 'blast', free: true }], tracks: { gravity: { keys: [{ t: 0, v: 1 }, { t: 3, v: 0.15, ease: 'step' }] }, timeScale: { keys: [{ t: 2.95, v: 1 }, { t: 3.3, v: 0.1 }, { t: 12, v: 0.1 }], ...(on ? { step: [{ range: [4, 10], on, ...extra }] } : {}) } }, camera: [{ start: 0, to: { frame: 'debris', yaw: -0.8, pitch: 0.3 } }] });
  const lane = Object.keys(AD.hit_chart).map((k) => [k, AD.hit_chart[k].filter((h) => h.t > 4 && h.t < 10).length]).sort((x, y) => y[1] - x[1])[0][0];
  const st = await D(({ s8, sk, plain, beats, kicks }) => { const v = window.__v3, d = window.__dryer;
    const run = (script) => { const sum = v.load(script), dir = d.director, moved = []; let prev = d.stepFrame(240).digest; for (let f = 241; f <= 598; f++) { const s = d.stepFrame(f); if (s.digest !== prev) moved.push(f - 1); prev = s.digest; } return { moved, steps: sum.steps, top: d.getBody('top').pos, warnings: sum.warnings, on: Array.from(dir.stepOn.subarray(240, 600)).reduce((n, x) => n + (x === 2 ? 1 : 0), 0), peak: Math.max(...dir.ts.subarray(240, 600)) }; };
    const a = run(s8), k = run(sk), p = run(plain), grid = beats.flatMap((t, i) => [t, i + 1 < beats.length ? (t + beats[i + 1]) / 2 : t + 0.2326]);
    const near = (f, list) => Math.min(...list.map((t) => Math.abs(Math.round(t * 60) - f)));
    return { n8: a.moved.length, on8: a.on, off8: Math.max(...a.moved.slice(1).map((f) => near(f, grid))), nk: k.moved.length, offk: Math.max(...k.moved.slice(1).map((f) => near(f, kicks))), stepsK: k.steps[0].steps, steps8: a.steps[0].steps, peak: a.peak, plainMoved: p.moved.length,
      drift: Math.hypot(a.top[0] - p.top[0], a.top[1] - p.top[1], a.top[2] - p.top[2]), path: Math.hypot(p.top[0], p.top[1] - 39, p.top[2]), warnings: [...a.warnings, ...k.warnings] }; },
  { s8: stepScript('8th'), sk: stepScript(lane, { cooldown: 0.1 }), plain: stepScript(null), beats: AD.grid.beats, kicks: AD.hit_chart[lane].map((h) => h.t) });
  if (a.debug) console.log(JSON.stringify(st));
  ok(st.warnings.length === 0 && st.n8 === st.steps8 && st.n8 >= 20 && st.off8 === 0 && st.plainMoved > 340 && st.drift < 0.12 * st.path + 0.5,
    `"timeScale": { "step": [{ "on": "8th" }] } turns x0.1 slow motion into stop-motion: over six seconds the bodies move on ${st.n8} frames and stand still on the rest (every frame, ${st.plainMoved}, without it), each of them the frame an eighth note falls in, each taking the time x${st.peak.toFixed(2)} that the scale had given since the last; the debris ends ${st.drift.toFixed(1)} units from where plain slow motion puts it after ${st.path.toFixed(0)} units of flight`);
  ok(st.nk === st.stepsK && st.nk >= 8 && st.offk === 0, `and "on": "${lane}" steps it on that lane's own hits instead: ${st.nk} steps, every one on a frame the hit chart has a hit in`);

  // --- 5. chained explosions, held
  const chain = (contain, shocks = true) => base({ events: [{ at: 3, type: 'blast', free: true, ...(contain ? { contain } : {}) }, ...(shocks ? [5, 5.5, 6, 6.5].map((t) => ({ at: t, type: 'shock', power: 1 })) : [])], tracks: { gravity: { keys: [{ t: 0, v: 1 }, { t: 3, v: 0, ease: 'step' }] } }, camera: [{ start: 0, to: { frame: 'debris', yaw: -0.8, pitch: 0.3 } }] });
  const ch = await D(({ held, loose, none }) => { const v = window.__v3, d = window.__dryer, big = () => d.bodyNames().filter((n) => !n.startsWith('screw'));
    const speed = () => { const n = big(); return n.reduce((s, k) => s + Math.hypot(...d.getBody(k).vel), 0) / n.length; }, reach = (c) => Math.max(...big().map((n) => v.dist(n, c)));
    const run = (script, wall) => { v.load(script); const o = { kicks: [], clip: [] }; let s;
      for (const f of [300, 330, 360, 390]) { d.stepFrame(f - 1); const v0 = speed(), b0 = d.getBody('top'); s = d.stepFrame(f + 1); const v1 = speed(), b1 = d.getBody('top'), dv = b1.vel.map((x, i) => x - b0.vel[i]), r = b0.pos.map((x, i) => x - [0, 34, 0][i]);
        o.kicks.push({ f, up: v1 / Math.max(v0, 1e-6), along: (dv[0] * r[0] + dv[1] * r[1] + dv[2] * r[2]) / (Math.hypot(...dv) * Math.hypot(...r) || 1), springs: s.springs, mode: s.blastMode, shocks: s.shocks }); }
      for (const f of [200, 240, 302, 320, 362, 420, 600, 900, 1200]) { s = d.stepFrame(f); o.clip.push(d.framing('dryer').clip); }
      return { ...o, reach: reach([0, 34, 0]), contain: s.contain, shocks: s.shocks, sparks: s.sparkCount, digest: s.digest }; };
    const a = run(held), a2 = run(held); return { held: a, again: a2.digest === a.digest, loose: run(loose), none: run(none) }; }, { held: chain(50), loose: chain(null), none: chain(50, false) });
  if (a.debug) console.log(JSON.stringify(ch));
  ok(ch.held.shocks === 4 && ch.none.shocks === 0 && ch.held.kicks.every((k) => k.up > 1.25 && k.along > 0.5 && k.springs === 0 && k.mode === 'explode') && ch.held.sparks > ch.none.sparks + 150 && ch.again,
    `a "shock" is a further explosion in a machine that is already apart: four of them half a second apart each raise the mean speed of the debris (x${ch.held.kicks.map((k) => k.up.toFixed(1)).join(', x')}) by pushing every part outward on top of what it was doing (the change in the top plate's velocity is ${(Math.min(...ch.held.kicks.map((k) => k.along)) * 100).toFixed(0)}% or more radial), with a burst of sparks each and nothing reset: no spring, still in flight, and the same bodies in the same places on a second run`);
  ok(ch.held.contain === 50 && ch.held.reach < 50 * 1.25 && ch.loose.reach > ch.held.reach * 1.6 && Math.max(...ch.held.clip) <= 0.002 && Math.max(...ch.loose.clip) <= 0.002,
    `"contain": 50 holds the cloud: 20 seconds on, weightless and after four shocks, no part is further than ${ch.held.reach.toFixed(0)} units from the middle (${ch.loose.reach.toFixed(0)} without the wall), and a camera with "frame": "debris" keeps every part in the picture throughout, with the wall (worst ${(Math.max(...ch.held.clip) * 100).toFixed(1)}%) and without (${(Math.max(...ch.loose.clip) * 100).toFixed(1)}%)`);

  // --- 6. the density ramp: even in pace, and no step in brightness
  const ramp = (cam) => ({ title: 'ramp', duration: 12, phases: { T_RUN: 1 }, hud: { mode: 'labels_only' }, floor: { grid: false, scorch: false, ring: false }, lights: { core: false }, mods: quiet, events: [], camera: [cam],
    tracks: { asciiDensity: { interp: 'log', keys: [{ t: 0, v: 1.3 }, { t: 2, v: 1.3 }, { t: 4, v: 0.35, ease: 'linear' }, { t: 6, v: 1.3, ease: 'linear' }] } } });
  const dn = await D(({ fixed, orbit }) => { const v = window.__v3, d = window.__dryer;
    const run = (script) => { const sum = v.load(script, true), dir = d.director, rows = []; for (let f = 118; f <= 362; f += 2) { const s = d.stepFrame(f); rows.push({ f, l: v.light(), cols: s.view.cols, m: d.renderer.matched }); }
      let worst = 0, at = 0, colStep = 0; for (let i = 1; i < rows.length; i++) { const r = Math.abs(rows[i].l - rows[i - 1].l) / Math.max(rows[i].l, rows[i - 1].l, 1e-6); if (r > worst) { worst = r; at = rows[i].f; } colStep = Math.max(colStep, Math.abs(rows[i].cols - rows[i - 1].cols) / rows[i - 1].cols); }
      const q = []; for (let i = 125; i < 235; i++) q.push(dir.dens[i + 1] / dir.dens[i]);
      return { rows, worst, at, colStep, cols: [rows[0].cols, Math.min(...rows.map((r) => r.cols))], even: Math.max(...q) / Math.min(...q), rate: sum.densityRate, span: Math.max(...rows.map((r) => r.l)) / Math.min(...rows.map((r) => r.l)) }; };
    // an orbiting camera changes what is in the picture, so its ramp is judged against the same orbit with no ramp
    const ref = (script) => { v.load({ ...script, tracks: { asciiDensity: 1.3 } }, true); const o = []; for (let f = 118; f <= 362; f += 2) { d.stepFrame(f); o.push(v.light()); } return o; };
    const o = run(orbit), r0 = ref(orbit); let w = 0; for (let i = 1; i < r0.length; i++) { const a = o.rows[i - 1].l / r0[i - 1], b = o.rows[i].l / r0[i]; w = Math.max(w, Math.abs(a - b) / Math.max(a, b)); }
    return { fixed: run(fixed), orbit: { ...o, rows: undefined, worst: w } }; }, { fixed: ramp({ start: 0, to: { frame: 'machine', yaw: -0.75, pitch: 0.28 } }), orbit: ramp({ start: 0, to: { frame: 'machine', yaw: -0.75, pitch: 0.28 }, orbitSpeed: 0.5 }) });
  if (a.debug) console.log(JSON.stringify({ ...dn, fixed: { ...dn.fixed, rows: undefined } }));
  ok(dn.fixed.worst < 0.05 && dn.orbit.worst < 0.05 && dn.fixed.colStep < 0.04 && dn.fixed.even < 1.002 && dn.fixed.span < 1.2 && dn.fixed.cols[1] < dn.fixed.cols[0] * 0.3,
    `a density ramp from 1.3 to 0.35 and back (${dn.fixed.cols[0]} to ${dn.fixed.cols[1]} columns in two seconds each way, "interp": "log": the same ratio every frame, ${dn.fixed.rate.toFixed(2)} octaves a second) has no step in it: the picture's brightness never changes by more than ${(dn.fixed.worst * 100).toFixed(1)}% between two drawn frames from a fixed camera (${(dn.orbit.worst * 100).toFixed(1)}% from an orbiting one, against the same orbit at one density), ${((dn.fixed.span - 1) * 100).toFixed(0)}% end to end, and the grid never by more than ${(dn.fixed.colStep * 100).toFixed(1)}% of its columns`);
  ok(errors.length === 0, 'no console errors or shader warnings from the v3 instruments ' + JSON.stringify(errors.slice(0, 3)));
  await page.close();

  // --- 7. the script itself, shot by shot, both ways up
  console.log('== framing audit of ' + (src.script.title || 'the script'));
  const out = {};
  for (const [w, h] of SIZES) {
    const { page: pg, errors: er } = await openPage(browser, server.url, w, h, 1), r = await auditShow(pg, src); await pg.close();
    const judged = r.rows.filter((x) => !x.crop), bad = judged.filter((x) => x.clip > 0.003), worstRow = judged.reduce((m, x) => (x.clip > m.clip ? x : m), judged[0]);
    const whole = judged.filter((x) => x.kind === 'whole'), mean = (l, k) => l.reduce((s, x) => s + x.cover[k], 0) / Math.max(1, l.length);
    out[w + 'x' + h] = { n: judged.length, bad: bad.length, worst: worstRow, whole: whole.length, detail: judged.length - whole.length };
    if (a.debug) for (const b of bad.slice(0, 12)) console.log('   ' + JSON.stringify({ t: +b.t.toFixed(2), why: b.why, shot: b.shot, sub: b.subject, clip: +b.clip.toFixed(3), state: b.state }));
    ok(bad.length === 0 && er.length === 0, `${w}x${h}: nothing the script frames leaves the picture on ${judged.length} audited frames (the start, two points on the way and the end of each of ${r.shots.length} shots, and 0.1, 0.4, 1 and 2 s after every blast and shock): ${whole.length} of the whole dryer, part by part, ${judged.length - whole.length} of a detail; the nearest any comes to an edge is ${(-worstRow.clip * 100).toFixed(1)}% of the picture, at ${worstRow.t.toFixed(2)} s (${worstRow.subject}); the dryer spans ${(mean(whole, 0) * 100).toFixed(0)}% of the width and ${(mean(whole, 1) * 100).toFixed(0)}% of the height on average` + (bad.length ? `; CLIPPED at ${bad.slice(0, 6).map((b) => `${b.t.toFixed(2)} s (${b.subject}, ${(b.clip * 100).toFixed(1)}%)`).join(', ')}` : ''));
  }
  await browser.close();
  return out;
}
