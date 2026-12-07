// End-to-end checks against the production build, in headless Chromium:
//   node scripts/verify.mjs            (after `npm run build`)
import { serveDist, launch, openPage } from './lib.mjs';

const fails = [];
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails.push(m); };
const server = await serveDist(), browser = await launch();

for (const [w, h, scale] of [[1440, 900, 1], [390, 844, 3]]) {
  console.log(`\n== ${w}x${h} @${scale}x`);
  const { page, errors } = await openPage(browser, server.url, w, h, scale);
  const D = (fn, arg) => page.evaluate(fn, arg);
  const T = await D(() => window.__dryer.TL), at = (t) => D((t) => window.__dryer.seek(t), t), F = (t) => Math.round(t * 60);

  // --- parts and picture ---
  const s0 = await at(8);
  ok(s0.parts === 60 && s0.bodies === 59 && s0.tris === 10500 && s0.lines === 2223, `all parts ported: ${s0.parts} parts, ${s0.bodies} rigid bodies, ${s0.tris} triangles, ${s0.lines} detail lines (reference: 60 / 10500 / 2223)`);
  ok(s0.jointsAlive === 39 && s0.screwsPopped === 0, `machine intact while running: ${s0.jointsAlive} joints (6 panels, 24 screws, 7 axles, hinge, latch)`);
  ok(Math.abs(s0.drumRpm - 57) < 12, `drum is turned by its axle motor: ${s0.drumRpm.toFixed(0)} rpm`);
  const pix = async () => D(() => {
    const out = { nonGrey: 0, lit: 0, n: 0 }, c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
    for (const id of ['gl', 'hud']) { const s = document.getElementById(id); c.width = s.width; c.height = s.height; g.clearRect(0, 0, c.width, c.height); g.drawImage(s, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) { if (d[i] !== d[i + 1] || d[i] !== d[i + 2]) out.nonGrey++; if (id === 'gl') { out.n++; if (d[i] > 0) out.lit++; } } }
    return out; });
  let nonGrey = 0, nonAscii = 0; const glyphs = new Set(), ink = {};
  for (const t of [1, 8, 19.5, 20.9, T.T_BOOM + 0.05, 21.6, 24, 30, 36, 39.5, 45.5, 49]) {
    await at(t); const p = await pix(); nonGrey += p.nonGrey; ink[t] = p.lit / p.n;
    for (const l of await D(() => window.__dryer.text())) for (const ch of l) { const c = ch.charCodeAt(0); if (c < 32 || c > 126) nonAscii++; glyphs.add(ch); }
  }
  ok(nonGrey === 0, 'every pixel of picture and HUD is greyscale (R=G=B) in 12 sampled frames');
  ok(nonAscii === 0, `every cell is printable ASCII; ${glyphs.size} distinct characters used`);
  ok(Object.values(ink).every((v) => v > 0.004), 'every sampled phase draws a picture');
  ok(ink[T.T_BOOM + 0.05] > 3 * ink[8], `the blast floods the frame (${(ink[T.T_BOOM + 0.05] * 100).toFixed(0)}% of pixels lit vs ${(ink[8] * 100).toFixed(0)}% while running)`);
  const edge = await D((set) => { window.__dryer.seek(8); const t = window.__dryer.text().slice(4, -4).join(''); let e = 0, f = 0; for (const c of t) { if (set.includes(c)) e++; else if (c === '.' || c === ':') f++; } return { e, f }; }, '|/\\_=()[]{}<>^~!*+-');
  ok(edge.e > 300 && edge.f > 300, `outlines and fill are both present: ${edge.e} outline glyphs, ${edge.f} fill glyphs on the intact machine`);

  // --- breakable constraints ---
  const first = await D(() => { const D = window.__dryer; D.seek(13); let f = D.getStats().frame, name = null; const before = D.getStats().screwsPopped;
    while (f < 1260) { const s = D.stepFrame(++f); if (s.screwsPopped > before) { name = D.bodyNames().find((n) => n.startsWith('screw') && D.getBody(n).free); break; } }
    if (!name) return null; const ys = [], vs = []; for (let i = 0; i < 150; i++) { D.stepFrame(++f); const b = D.getBody(name); ys.push(b.pos[1]); vs.push(b.vel[1]); }
    let bounces = 0; for (let i = 1; i < vs.length; i++) if (vs[i - 1] < -1 && vs[i] > 0.5) bounces++;
    return { name, popFrame: f - 150, y0: ys[0], yMin: Math.min(...ys), bounces }; });
  ok(first && first.bounces >= 1 && first.yMin > -0.2 && first.yMin < 1.5, first ? `a screw joint snaps under stress and the screw falls and bounces: ${first.name} at t=${(first.popFrame / 60).toFixed(2)} s, from y=${first.y0.toFixed(1)} to the floor, ${first.bounces} bounce(s)` : 'no screw popped');
  const d0 = await at(T.T_LATCH - 0.1), d1 = await at(T.T_LATCH + 1.2);
  ok(Math.abs(d0.doorAngle) < 0.05 && d1.doorAngle > 0.25, `door latch joint breaks at T_LATCH and the door swings on its hinge: ${d0.doorAngle.toFixed(2)} -> ${d1.doorAngle.toFixed(2)} rad`);
  await at(T.T_SOCK + 1.6); const sock = await D(() => window.__dryer.getBody('cloth0'));
  ok(sock.free && sock.pos[2] > 25 && sock.pos[1] < 4, `the sock is ejected at T_SOCK and lands on the floor in front: z=${sock.pos[2].toFixed(0)}, y=${sock.pos[1].toFixed(1)}`);

  // --- blast, floor, exploded pose, reassembly ---
  const b0 = await at(T.T_BOOM - 0.05), b1 = await at(T.T_BOOM + 0.1);
  ok(b0.jointsAlive > 5 && b1.jointsAlive === 1 && b1.blastMode === 'explode', `T_BOOM releases every structural joint: ${b0.jointsAlive} -> ${b1.jointsAlive} (the rotor stays on its motor shaft)`);
  const fly = await D((f0) => { const D = window.__dryer; let low = 1e9, floorHits = 0, spread = 0; const prev = {};
    for (let f = f0; f < f0 + 180; f++) { const s = D.stepFrame(f); low = Math.min(low, s.lowestBody);
      for (const n of D.bodyNames()) { const b = D.getBody(n); if (prev[n] !== undefined && prev[n] < -2 && b.vel[1] > 0.5 && b.pos[1] < 6) floorHits++; prev[n] = b.vel[1]; spread = Math.max(spread, Math.hypot(...b.pos)); } }
    return { low, floorHits, spread }; }, F(T.T_BOOM) + 1);
  ok(fly.spread > 60 && fly.low > -1 && fly.floorHits >= 5, `rigid bodies are thrown outward and collide with the floor: furthest ${fly.spread.toFixed(0)} units out, ${fly.floorHits} floor bounces, nothing below y=${fly.low.toFixed(2)}`);
  const ex = await at(T.T_TOUR);
  ok(ex.settled > 0.9, `damped springs bring the parts to the exploded inspection pose: ${(ex.settled * 100).toFixed(0)}% within half a unit at T_TOUR`);
  const labels = (await D(() => { window.__dryer.seek(31); return window.__dryer.text(); })).join('\n');
  ok(/DRUM/.test(labels) && /MOTOR/.test(labels) && /GAS VALVE/.test(labels), 'exploded-view callout labels are on screen');
  const re = await at(T.T_END - 0.05);
  ok(re.blastMode === 'reassemble' && re.targetError < 0.5, `reassembly returns every part home: worst error ${re.targetError.toFixed(3)} units just before the loop`);

  // --- determinism ---
  const det = await D(() => { const D = window.__dryer; const a = D.stepFrame(1500).digest, ta = D.text().join('\n'); D.stepFrame(300); const b = D.stepFrame(1500).digest, tb = D.text().join('\n'); return { same: a === b, text: ta === tb }; });
  ok(det.same && det.text, 'stepFrame(i) is deterministic: frame 1500 reached twice gives the same body poses and the same characters');

  // --- signal hook ---
  const hook = await D(() => { const D = window.__dryer; let f = 480; D.stepFrame(f);
    const run = () => { let y = 0, shake = 0; const s0 = D.getStats().sparkCount; for (let i = 0; i < 40; i++) { const s = D.stepFrame(++f); y = Math.max(y, s.chassisY); shake = Math.max(shake, s.camShake); } return { y, shake, sparks: D.getStats().sparkCount - s0 }; };
    const base = run(); D.setSignals({ kick: 1.0, snare: 1.0 }); const hit = run(); D.setSignals(null); const after = run(); return { base, hit, after }; });
  ok(hook.hit.y > hook.base.y + 0.5 && hook.hit.shake > hook.base.shake * 5 + 1 && hook.hit.sparks > 20 && hook.base.sparks === 0,
    `setSignals({kick:1, snare:1}) jolts the chassis (${hook.base.y.toFixed(2)} -> ${hook.hit.y.toFixed(2)} units), shakes the camera (${hook.base.shake.toFixed(2)} -> ${hook.hit.shake.toFixed(2)} samples) and fires sparks (${hook.base.sparks} -> ${hook.hit.sparks})`);
  ok(hook.after.sparks === 0 && hook.after.shake < hook.hit.shake / 3, 'setSignals(null) hands the channels back to the default driver');

  // --- live playback ---
  await D(() => { window.__dryer.seek(5); window.__dryer.play(); }); await page.waitForTimeout(3000);
  const live = await D(() => window.__dryer.getStats());
  ok(live.t > 6.5, `plays on its own in real time: 3 s of wall clock advanced the simulation ${(live.t - 5).toFixed(2)} s`);
  console.log(`   this machine (software WebGL, no GPU): ${live.fps.toFixed(0)} fps, render ${live.renderMs.toFixed(1)} ms, physics step ${live.stepMs.toFixed(2)} ms; grid ${live.cols}x${live.rows}`);
  await page.keyboard.press('Space'); await page.waitForTimeout(200); const p1 = (await D(() => window.__dryer.getStats())).t; await page.waitForTimeout(300);
  ok((await D(() => window.__dryer.getStats())).t === p1, 'SPACE pauses');
  await page.keyboard.press('r'); ok((await D(() => window.__dryer.getStats())).frame === 0, 'R resets');
  await page.keyboard.press('ArrowRight'); ok((await D(() => window.__dryer.getStats())).frame === 60, '> scrubs forward one second');
  ok(errors.length === 0, 'no console errors or shader warnings ' + JSON.stringify(errors.slice(0, 3)));
  await page.close();
}
await browser.close(); server.close();
console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
process.exit(fails.length ? 1 : 0);
