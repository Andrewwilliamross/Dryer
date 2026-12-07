// App bootstrap: builds the machine, the physics world, the renderer and the sequencer, wires the signal bus
// to them, runs the fixed-timestep loop and exposes window.__dryer for deterministic stepping and audio sync.
import * as THREE from 'three';
import { TL, FPS, DT } from './core/timeline.js';
import { clamp, lerp, sm } from './core/math.js';
import { buildMachine } from './parts/index.js';
import { layoutExploded } from './parts/ExplodedLayout.js';
import { initPhysics, PhysicsWorld } from './physics/PhysicsWorld.js';
import { SignalBus, CHANNELS } from './sequencer/SignalBus.js';
import { CameraRig } from './sequencer/CameraRig.js';
import { AsciiRenderer } from './renderer/AsciiRenderer.js';
import { buildGlyphAtlas } from './renderer/GlyphAtlas.js';
import { buildScene, syncScene } from './renderer/SceneGraph.js';
import { Effects } from './renderer/Effects.js';
import { HudOverlay } from './renderer/HudOverlay.js';

const LIGHT = (() => { const l = [0.5, 0.72, 0.55], n = Math.hypot(...l); return l.map((x) => x / n); })();
const params = new URLSearchParams(location.search);

async function boot() {
  const R = await initPhysics();
  const machine = buildMachine();
  layoutExploded(machine.parts, false);
  const ascii = new AsciiRenderer(document.getElementById('gl'));
  const scene = buildScene(machine, ascii.shared);
  const fx = new Effects(scene, ascii.shared, machine);
  const hud = new HudOverlay(document.getElementById('hud'));
  const camera = new THREE.PerspectiveCamera();
  const bus = new SignalBus(), rig = new CameraRig(), physics = new PhysicsWorld(R, machine);

  // --- the signal bus is the only link between the sequencer and the rest ---
  bus.on('spark', (e) => { if (physics.chassis.active) fx.spark(e.n || 16, physics.chassis); });
  bus.on('screw', () => physics.popScrew());
  bus.on('latch', () => physics.breakLatch());
  bus.on('sock', () => physics.ejectSock());
  bus.on('blast', () => { if (physics.triggerBlast()) { fx.blast(); rig.onBlast(bus.t); } });
  bus.on('reassemble', () => physics.reassemble());

  // --- simulation: state after `frame` steps is the picture at t = frame / 60 ---
  let frame = 0, paused = false, grid = null, atlas = null, stepMs = 0, renderMs = 0, fps = 0;
  const endFrame = () => Math.round(TL.T_END * FPS);
  function resetSim() { frame = 0; bus.reset(); physics.reset(); fx.reset(); rig.reset(); }
  function stepSim() {
    if (frame >= endFrame()) resetSim();
    bus.update(frame); physics.step(bus); fx.step(bus, physics.chassis); frame++;
  }
  // Physics has history, so any frame is reached by replaying from the start; the replay is deterministic.
  function seekFrame(n) {
    n = ((Math.round(n) % endFrame()) + endFrame()) % endFrame();
    if (n < frame) resetSim();
    while (frame < n) stepSim();
  }

  function resize() {
    const W = Math.max(200, innerWidth), H = Math.max(150, innerHeight), small = Math.min(W, H) < 700;
    const dpr = Math.min(small ? 3 : 2, devicePixelRatio || 1, Math.max(1, Math.sqrt(3.4e6 / (W * H))));
    const want = +params.get('cols') || clamp(Math.max(W / (small ? 2.5 : 5), W / (H / 168)), 60, small ? 380 : 340);
    const cwPx = Math.max(3, Math.round((W * dpr) / want)), chPx = cwPx * 2;
    const cols = Math.floor((W * dpr) / cwPx), rows = Math.floor((H * dpr) / chPx);
    grid = { cols, rows, PW: cols * 3, PH: rows * 6, topRows: 3, botRows: 3 };
    atlas = buildGlyphAtlas(cwPx, chPx);
    ascii.resize(grid, atlas); hud.resize(grid, atlas);
    for (const c of document.querySelectorAll('#stage canvas')) { c.style.width = (cols * cwPx) / dpr + 'px'; c.style.height = (rows * chPx) / dpr + 'px'; }
    layoutExploded(machine.parts, rows * 2 > cols * 1.15);
    rig.fit(grid, machine.parts); hud.layout(machine, rig);
  }

  function render() {
    const t0 = performance.now(), t = frame / FPS, v = bus.values;
    syncScene(machine); scene.updateMatrixWorld(true);
    const pose = rig.update(t, frame, bus); rig.apply(camera, pose);
    fx.sync(t);
    const fc = rig.project([0, 16, 0]);
    const fillK = (lerp(lerp(0.62, 0.46, sm(TL.T_BOOM, TL.T_BOOM + 2, t)), 0.3, sm(TL.T_TOUR, TL.T_TOUR + 2, t)) + 0.32 * sm(TL.T_RE + 0.5, TL.T_RE + 3.5, t)) * (1 - 0.2 * v.air);
    ascii.render(scene, camera, { light: LIGHT, fadeA: pose.fadeA, fadeB: pose.fadeB, fillK, gain: 0.75 + 0.5 * v.brightness, flash: [fc.x, fc.y, fx.flash] });
    hud.draw({ t, paused, bus, rig, physics, screwCount: machine.screwCount });
    renderMs = renderMs * 0.9 + (performance.now() - t0) * 0.1;
  }

  function getStats() {
    const c = physics.chassis;
    return { frame, t: frame / FPS, phase: bus.values.phase, paused, cols: grid.cols, rows: grid.rows, cell: [atlas.cwPx, atlas.chPx],
      parts: machine.parts.length, bodies: physics.bodies.length, tris: machine.parts.reduce((a, p) => a + p.tris, 0), lines: machine.parts.reduce((a, p) => a + p.lineCount, 0),
      jointsAlive: physics.constraints.alive(), screwsPopped: physics.constraints.popped, doorAngle: physics.doorAngle(), drumRpm: physics.drumRpm(),
      chassisActive: c.active, chassisY: c.pos[1], chassisPos: c.pos.slice(), camShake: rig.shake || 0, sparks: fx.sparks.length, sparkCount: fx.sparkCount, puffs: fx.puffs.length,
      blastMode: physics.blast.mode, targetError: physics.blast.mode === 'idle' ? null : physics.blast.error(), settled: physics.blast.mode === 'idle' ? null : physics.blast.settled(),
      lowestBody: Math.min(...physics.bodies.map((p) => p.body.translation().y)), digest: physics.digest(),
      signals: { ...bus.values }, stepMs, renderMs, fps };
  }
  // the frame as plain text: picture cells with the HUD on top
  function text() {
    const cells = ascii.readCells(), out = [];
    for (let y = 0; y < grid.rows; y++) { let s = ''; for (let x = 0; x < grid.cols; x++) { const i = y * grid.cols + x; s += String.fromCharCode(hud.ch[i] || cells.ch[i] + 32); } out.push(s); }
    return out;
  }

  // --- loop: fixed 1/60 s steps, rendered as fast as the display asks ---
  let last = 0, acc = 0, fpsT = 0, fpsN = 0;
  const speed = +params.get('speed') || 1;
  function tick(now) {
    const dt = Math.min(0.1, (now - last) / 1000 || 0); last = now;
    if (!paused) {
      acc += dt * speed; let n = 0; const s0 = performance.now();
      while (acc >= DT && n < 8) { stepSim(); acc -= DT; n++; }
      if (acc > DT) acc = 0;
      if (n) stepMs = stepMs * 0.9 + ((performance.now() - s0) / n) * 0.1;
    }
    render();
    fpsN++; if (now - fpsT > 500) { fps = (fpsN * 1000) / (now - fpsT); fpsN = 0; fpsT = now; }
    requestAnimationFrame(tick);
  }

  addEventListener('resize', () => { resize(); render(); });
  addEventListener('keydown', (e) => {
    const step = (e.shiftKey ? 0.1 : 1) * FPS;
    if (e.key === ' ') { paused = !paused; e.preventDefault(); }
    else if (e.key === 'ArrowRight' || e.key === '.' || e.key === '>') seekFrame(frame + step);
    else if (e.key === 'ArrowLeft' || e.key === ',' || e.key === '<') seekFrame(frame - step);
    else if (e.key === 'r' || e.key === 'R') resetSim();
  });
  document.getElementById('stage').addEventListener('pointerdown', () => { paused = !paused; });

  window.__dryer = {
    ready: true, TL, CHANNELS, bus,
    stepFrame(i) { paused = true; seekFrame(i); render(); return getStats(); },   // deterministic: frame i is always the same picture
    seek(t) { paused = true; seekFrame(t * FPS); render(); return getStats(); },
    setSignals(obj) { bus.setSignals(obj); },
    getStats, text,
    // pose and velocity of one part's rigid body, by part name
    getBody(name) { const p = machine.byName[name]; if (!p || !p.body) return null; const x = p.body.translation(), v = p.body.linvel(); return { pos: [x.x, x.y, x.z], vel: [v.x, v.y, v.z], free: p.free, dynamic: p.body.isDynamic() }; },
    bodyNames: () => physics.bodies.map((p) => p.name),
    play() { paused = false; }, pause() { paused = true; },
  };

  resize();
  if (params.has('t')) { paused = true; seekFrame(+params.get('t') * FPS); }
  requestAnimationFrame(tick);
}

boot().catch((e) => {
  console.error(e);
  const el = document.getElementById('err'); el.style.display = 'flex'; el.textContent = 'Could not start: ' + e.message;
});
