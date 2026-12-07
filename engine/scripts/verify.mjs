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

  // --- hands-on mode: free camera, parts pulled off and carried, the lifecycle on command ---
  const base = await D(() => window.__dryer.stepFrame(1500).digest), vw = page.viewportSize(), mid = [vw.width / 2, vw.height / 2];
  const h0 = await D(() => { const d = window.__dryer; d.setMode('play'); d.command('reset'); d.pause(); d.camera.frame(); return d.advance(150); }), home = h0.camera;
  ok(h0.mode === 'play' && h0.stage === 'run' && h0.jointsAlive === 39 && h0.cameraFree, 'hands-on mode: the machine is whole and running, and the camera is free');
  const cam = await D(() => { const d = window.__dryer, a = d.text().join('\n'), c0 = d.camera.get(); d.camera.orbit(0.9, 0.25); d.camera.dolly(0.6); d.advance(60);
    const c1 = d.camera.get(), b = d.text().join('\n'); d.command('frame'); d.advance(80); return { changed: a !== b, dyaw: c1.yaw - c0.yaw, dpitch: c1.pitch - c0.pitch, zoom: c1.D / c0.D, home: d.camera.get().D }; });
  ok(cam.changed && Math.abs(cam.dyaw - 0.9) < 0.01 && Math.abs(cam.dpitch - 0.25) < 0.01 && Math.abs(cam.zoom - 0.6) < 0.01 && Math.abs(cam.home - home.D) < 0.5,
    `the camera orbits and dollies and the picture follows (yaw +${cam.dyaw.toFixed(2)}, pitch +${cam.dpitch.toFixed(2)}, distance x${cam.zoom.toFixed(2)}), and F brings back the home view`);
  await page.mouse.move(vw.width * 0.88, vw.height * 0.16); await page.mouse.down(); await page.mouse.move(vw.width * 0.68, vw.height * 0.2, { steps: 5 }); await page.mouse.up();
  const m1 = await D(() => { const d = window.__dryer; d.advance(60); return d.camera.get(); });
  await page.mouse.move(...mid); await page.mouse.wheel(0, -300);
  const m2 = await D(() => { const d = window.__dryer; d.advance(60); const c = d.camera.get(); d.camera.frame(); d.advance(5); return c; });
  ok(m1.yaw - home.yaw > 0.2 && m2.D < m1.D * 0.9, `a mouse drag on empty space orbits (yaw +${(m1.yaw - home.yaw).toFixed(2)} rad) and the wheel zooms (distance ${m1.D.toFixed(0)} -> ${m2.D.toFixed(0)})`);
  await page.mouse.move(...mid); await page.keyboard.down('Alt'); await page.mouse.down(); await page.mouse.move(mid[0] + 100, mid[1], { steps: 5 }); await page.mouse.up(); await page.keyboard.up('Alt');
  const alt = await D(() => { const d = window.__dryer; d.advance(60); const s = d.getStats(); d.camera.frame(); d.advance(5); return s; });
  ok(alt.camera.yaw < home.yaw - 0.2 && alt.jointsAlive === 39 && alt.loose === 0, `alt-drag orbits even with a part under the cursor, and pulls nothing off (yaw ${(alt.camera.yaw - home.yaw).toFixed(2)} rad)`);
  const under = await D(([x, y]) => window.__dryer.pick(x, y), mid);
  await page.mouse.move(...mid); await page.mouse.down(); await page.mouse.move(mid[0] + 30, mid[1] - 140, { steps: 6 }); await page.waitForTimeout(150);
  const g1 = await D(() => window.__dryer.advance(50)); await page.mouse.up(); const g2 = await D(() => window.__dryer.advance(5));
  ok(under && g1.hold === under && g1.loose >= 1 && g1.jointsAlive < 39 && g2.hold === null, `a mouse drag on a part pulls it off its mount: ${under} comes away, ${39 - g1.jointsAlive} joints let go`);
  const hands = await D(() => { const d = window.__dryer, B = (n) => d.getBody(n), S = () => d.getStats(); d.command('reset'); d.advance(150);
    const t0 = B('top'); d.grab('top', 3); d.drag([t0.pos[0], t0.pos[1] + 1.5, t0.pos[2]]); d.advance(10); const held = !B('top').free;
    d.drag([t0.pos[0] + 5, t0.pos[1] + 22, t0.pos[2] + 10]); d.advance(45); const up = B('top'), s1 = S(); d.release(); d.advance(240); const down = B('top');
    const dr = B('door'); d.grab('door', 3); d.drag([dr.pos[0] - 13.6, dr.pos[1], dr.pos[2] + 5]); d.advance(60); const swing = { a: S().doorAngle, free: B('door').free };
    d.drag([dr.pos[0] - 10, dr.pos[1] + 5, dr.pos[2] + 40]); d.advance(60); const off = B('door').free; d.release();
    const dm = B('drum'); d.grab('drum', 3); d.drag([dm.pos[0], dm.pos[1] + 30, dm.pos[2]]); d.advance(60); const drum = B('drum'), towel = B('cloth1'); d.release();
    d.advance(120); const high = Math.max(...[0, 1, 2, 3, 4].map((i) => B('cloth' + i).pos[1]));
    return { held, upFree: up.free, upY: up.pos[1], joints: s1.jointsAlive, popped: s1.screwsPopped, downY: down.pos[1], swing, off, drumY: drum.pos[1], drumFree: drum.free, towel: towel.free, high, faults: d.bus.faults.length }; });
  ok(hands.held && hands.upFree && hands.joints === 34 && hands.popped === 4 && Math.abs(hands.upY - 59.35) < 1.5 && hands.downY < 2,
    `the top plate holds against a short pull, comes off with its 4 screws on a long one, is carried to y=${hands.upY.toFixed(1)} and falls to the floor (y=${hands.downY.toFixed(1)}) when let go`);
  ok(hands.swing.a > 0.1 && !hands.swing.free && hands.off, `the door swings on its hinge when pulled (${hands.swing.a.toFixed(2)} rad) and comes off when pulled further`);
  ok(hands.drumFree && hands.drumY > 40 && hands.towel && hands.high < 8 && hands.faults === 3, `the drum lifts out (y=${hands.drumY.toFixed(1)}), the laundry drops out with it and stays down (highest piece y=${hands.high.toFixed(1)}), and each removal is logged`);
  const dial = await D(() => { const d = window.__dryer, S = () => d.getStats(); d.command('reset'); d.advance(150); const out = [];
    for (const w of [0.3, 0.6, 0.9]) { d.setWear(w); d.advance(160); const s = S(); out.push({ popped: s.screwsPopped, door: s.doorAngle, sparks: s.sparkCount, stage: s.stage }); }
    d.setWear(1); d.advance(60); const s = S(); return { out, stage: s.stage, mode: s.blastMode, joints: s.jointsAlive }; });
  ok(dial.out[0].popped > 0 && dial.out[0].popped < dial.out[1].popped && dial.out[1].popped < dial.out[2].popped && dial.out[0].door < 0.05 && dial.out[1].door > 0.2 && dial.out.every((o) => o.stage === 'run'),
    `the wear dial brings on the failures in order: ${dial.out.map((o) => o.popped).join(' -> ')} screws popped at 30 / 60 / 90%, the latch lets go in between`);
  ok(dial.stage === 'blast' && dial.mode === 'explode' && dial.joints === 1, 'the dial at 100% is the blast');
  const apart = await D(() => { const d = window.__dryer, B = (n) => d.getBody(n), S = () => d.getStats(); d.advance(480); const settled = S().settled, camD = d.camera.get().D;
    const m0 = B('motor'); d.grab('motor'); d.drag([m0.pos[0] + 40, m0.pos[1] + 30, m0.pos[2] + 20]); d.advance(60); const m1 = B('motor'), r1 = B('rotor'); d.release(); d.advance(150); const m2 = B('motor');
    d.command('gravity'); const t0 = B('top'); d.grab('top'); d.drag([t0.pos[0] - 30, t0.pos[1] + 5, t0.pos[2] + 30]); d.advance(60); d.release(); d.advance(140); const f = B('top'); d.command('gravity'); d.advance(240); const g = B('top');
    d.command('explode'); d.advance(420); const back = S();
    d.command('drop'); d.advance(360); const ys = d.bodyNames().map((n) => B(n).pos[1]), ok = d.bodyNames().every((n) => B(n).pos.every(isFinite));
    d.command('frame'); d.advance(80); const framed = d.camera.get(); d.camera.frame(); d.advance(5);
    return { settled, camD, framed, carried: Math.hypot(m1.pos[0] - m0.pos[0] - 40, m1.pos[1] - m0.pos[1] - 30, m1.pos[2] - m0.pos[2] - 20), rotor: Math.hypot(r1.pos[0] - m1.pos[0], r1.pos[1] - m1.pos[1], r1.pos[2] - m1.pos[2]), fellY: m2.pos[1],
      floatY: f.pos[1] - t0.pos[1], afterY: g.pos[1], back: back.settled, loose: back.loose, pile: { ok, low: Math.min(...ys), mean: ys.reduce((a, b) => a + b, 0) / ys.length } }; });
  ok(apart.settled > 0.85 && Math.abs(apart.camD - home.D) < 0.5 && apart.framed.k > 0.99 && Math.hypot(apart.framed.yaw - home.yaw, apart.framed.pitch - home.pitch) > 0.1,
    `the parts settle into the exploded view (${(apart.settled * 100).toFixed(0)}%) with the camera left where it was; F frames the exploded view on request`);
  ok(apart.carried < 1.5 && apart.rotor < 0.2 && apart.fellY < 9, `a part is carried out of the exploded view (${apart.carried.toFixed(2)} units from the cursor, rotor still on its shaft) and falls when let go (y=${apart.fellY.toFixed(1)})`);
  ok(Math.abs(apart.floatY - 5) < 1 && apart.afterY < apart.floatY + 30, `with gravity off a part stays where it is left; with gravity back on it falls`);
  ok(apart.back > 0.85 && apart.loose === 0, `E calls the strays back into the exploded view (${(apart.back * 100).toFixed(0)}% in place)`);
  ok(apart.pile.ok && apart.pile.low > -0.5 && apart.pile.mean < 8, `X drops the exploded view on the floor, the parts colliding with each other: mean height ${apart.pile.mean.toFixed(1)}, lowest y=${apart.pile.low.toFixed(2)}`);
  const whole = await D(() => { const d = window.__dryer, S = () => d.getStats(); d.command('reassemble'); d.advance(330); const a = S(); d.advance(60); const b = S(); return { err: a.targetError, mode: a.blastMode, stage: b.stage, joints: b.jointsAlive, loose: b.loose, frame: b.frame }; });
  ok(whole.mode === 'reassemble' && whole.err < 0.5 && whole.stage === 'run' && whole.joints === 39 && whole.loose === 0 && whole.frame < 60, `A puts the pile back together (worst error ${whole.err.toFixed(3)} units) and the machine returns to service whole`);
  const dens = await D(() => { const d = window.__dryer, a = d.getStats(), b = d.setDensity(Math.max(3, a.cell[0] - 2)), c = d.setDensity(0); return { a: a.cols, b: b.cols, k: b.hudK, c: c.cols }; });
  ok(dens.b > dens.a && dens.c === dens.a && dens.k >= 1, `character density is adjustable: ${dens.a} -> ${dens.b} columns (HUD cell x${dens.k}) and back`);
  const again = await D(() => { const d = window.__dryer; d.setMode('show'); const s = d.stepFrame(1500); return { digest: s.digest, mode: s.mode, free: s.cameraFree, T: d.TL.T_BOOM }; });
  ok(again.digest === base && again.mode === 'show' && !again.free && again.T === T.T_BOOM, 'back in the show, the timeline is restored and frame 1500 is the same frame as before');
  // the operator's setup survives a reload
  await D(() => { const d = window.__dryer; d.setMode('play'); d.camera.set({ D: 700, yaw: 0.4, pitch: 0.2, tg: [3, 25, -2] }); d.command('gravity'); d.command('time'); d.command('time'); });
  const loaded = () => page.waitForFunction(() => window.__dryer && window.__dryer.ready, null, { timeout: 60000 });
  await page.goto(server.url); await loaded(); const kept = await D(() => window.__dryer.getStats());
  await page.goto(server.url + '?fresh'); await loaded(); const fresh = await D(() => window.__dryer.getStats());
  ok(kept.mode === 'play' && Math.abs(kept.camera.D - 700) < 1 && Math.abs(kept.camera.yaw - 0.4) < 0.01 && kept.gravity === false && kept.timeScale === 0.25,
    `a reload keeps the operator's view, gravity and speed (distance ${kept.camera.D.toFixed(0)}, gravity ${kept.gravity ? 'on' : 'off'}, time x${kept.timeScale})`);
  ok(fresh.gravity === true && fresh.timeScale === 1 && Math.abs(fresh.camera.D - home.D) < 1 && Math.abs(fresh.camera.yaw - home.yaw) < 0.01, '?fresh opens with the defaults: the home view, gravity on, full speed');
  ok(errors.length === 0, 'no console errors or shader warnings ' + JSON.stringify(errors.slice(0, 3)));
  await page.close();
}
await browser.close(); server.close();
console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
process.exit(fails.length ? 1 : 0);
