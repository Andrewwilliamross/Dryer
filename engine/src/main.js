// App bootstrap: builds the machine, the physics world, the renderer and the sequencer, wires the signal bus
// to them, runs the fixed-timestep loop and exposes window.__dryer for deterministic stepping and audio sync.
//
// The page runs in one of two ways:
//   hands-on (the default)   the operator orbits the camera, pulls parts off and throws them, sets the wear,
//                            and decides when the machine blows, comes apart and goes back together
//   the show (?show, ?t=, P) the 50-second lifecycle played from the clock; this is what stepFrame / seek and the
//                            video export address, and it is deterministic. With a song loaded (drop the files on
//                            the page, press O, or name them in the URL) the show is the music video instead: the
//                            director's script compiled against the song's analysis, locked to the audio's clock
// The camera can be moved by hand in both, and any hands-on command takes over from the show where it stands.
// Hands-on, the camera moves only when the operator moves it, and the operator's setup (the view, gravity, speed,
// density, labels) is kept across reloads.
import * as THREE from 'three';
import { TL, FPS, DT } from './core/timeline.js';
import { clamp, lerp, sm } from './core/math.js';
import { buildMachine } from './parts/index.js';
import { layoutExploded } from './parts/ExplodedLayout.js';
import { initPhysics, PhysicsWorld } from './physics/PhysicsWorld.js';
import { SignalBus, CHANNELS } from './sequencer/SignalBus.js';
import { SandboxDriver } from './sequencer/SandboxDriver.js';
import { MusicVideoDirector } from './sequencer/MusicVideoDirector.js';
import { CameraRig } from './sequencer/CameraRig.js';
import { AsciiRenderer } from './renderer/AsciiRenderer.js';
import { buildGlyphAtlas, cellFont } from './renderer/GlyphAtlas.js';
import { buildScene, syncScene, setEmissive } from './renderer/SceneGraph.js';
import { groupParts } from './parts/Groups.js';
import { Effects } from './renderer/Effects.js';
import { HudOverlay } from './renderer/HudOverlay.js';
import { Interaction } from './interact/Interaction.js';

const params = new URLSearchParams(location.search);
const MAX_PX = 1.6e7;             // canvas pixels beyond which the device pixel ratio is backed off
const CELL_MIN = 3, CELL_MAX = 24; // width of a character in device pixels

const KEYS = { r: 'reset', b: 'blast', e: 'explode', a: 'reassemble', x: 'drop', g: 'gravity', t: 'time', '[': 'wear-', ']': 'wear+',
  '-': 'dens-', _: 'dens-', '=': 'dens+', '+': 'dens+', f: 'frame', l: 'labels', p: 'show', h: 'help', '?': 'help', o: 'open' };
const HELP = ['HANDS-ON CONTROLS', '',
  'DRAG ................ ORBIT THE CAMERA  (ARROW KEYS TOO)',
  'ALT + DRAG .......... ORBIT, EVEN WITH A PART UNDER THE CURSOR',
  'SHIFT / RIGHT DRAG .. PAN',
  'SCROLL / PINCH ...... ZOOM TOWARD THE CURSOR',
  'DRAG A PART ......... PULL IT OFF ITS MOUNT, CARRY IT, THROW IT',
  'SCROLL WHILE HOLDING  PUSH THE PART AWAY / PULL IT CLOSER', '',
  'B  BLAST                   E  EXPLODED VIEW / CALL PARTS BACK',
  'A  REASSEMBLE              X  DROP THE EXPLODED VIEW ON THE FLOOR',
  'R  RESET                   G  GRAVITY FOR LOOSE PARTS',
  '[ ]  WEAR (100% = BLAST)   - +  CHARACTER DENSITY',
  'T  SLOW MOTION             SPACE  FREEZE PHYSICS    .  ONE STEP',
  'F  BACK TO THE HOME VIEW   L  LABELS',
  'P  PLAY THE SCRIPTED SEQUENCE   O  OPEN A SONG (AUDIO + audio_data.json + mv_script.json)',
  '   IN THE SHOW: SPACE PLAY / PAUSE, < > SCRUB; FILES CAN ALSO BE DROPPED ON THE PAGE', '',
  'THE CAMERA ONLY MOVES WHEN YOU MOVE IT.  YOUR VIEW, GRAVITY, SPEED',
  'AND DENSITY ARE KEPT WHEN THE PAGE RELOADS  (?fresh FOR THE DEFAULTS)', '',
  'H OR ESC CLOSES THIS'];
const TIP = 'DRAG: ORBIT (ALT: OVER PARTS TOO)   SHIFT+DRAG: PAN   SCROLL: ZOOM   DRAG A PART: PULL IT OFF, CARRY IT, THROW IT';
const STORE = 'dryer.setup.v1';   // where the operator's setup is kept
const HINT = 'DRAG TO ORBIT  /  SCROLL TO ZOOM  /  DRAG A PART TO PULL IT OFF  /  H FOR HELP';
const HINT_TOUCH = 'DRAG TO ORBIT  /  PINCH TO ZOOM  /  DRAG A PART TO PULL IT OFF';
// what a part is called on its tag
const title = (p) => p.label || (p.screw ? 'FASTENER / ' + p.panel.sl : p.cloth !== undefined ? 'X-27 TOWEL' : p.sl ? 'D-15 ' + p.sl : p.name.toUpperCase());
// progress of the life test (0..1, as the HUD's cycle counter wants it) at a given wear
const runOf = (w) => (w <= 0.2 ? 2.84 * w : 0.568 + 0.432 * Math.sqrt((w - 0.2) / 0.8));

async function boot() {
  const R = await initPhysics();
  const machine = buildMachine();
  layoutExploded(machine.parts, false);
  const stage = document.getElementById('stage');
  const ascii = new AsciiRenderer(document.getElementById('gl'));
  const scene = buildScene(machine, ascii.shared);
  const fx = new Effects(scene, ascii.shared, machine);
  const hudEl = document.getElementById('hud'), hud = new HudOverlay(hudEl);
  const camera = new THREE.PerspectiveCamera();
  const bus = new SignalBus(), rig = new CameraRig(), physics = new PhysicsWorld(R, machine), sandbox = new SandboxDriver();
  const coarse = matchMedia('(pointer: coarse)').matches;

  // --- the signal bus is the only link between the sequencer and the rest ---
  bus.on('spark', (e) => { if (physics.chassis.active) fx.spark(e.n || 16, physics.chassis); });
  bus.on('screw', () => physics.popScrew());
  bus.on('latch', () => physics.breakLatch());
  bus.on('sock', () => physics.ejectSock());
  bus.on('blast', (e) => { if (physics.triggerBlast(e)) { fx.blast(); rig.onBlast(bus.t); } });   // e: { free, springDelay } for a ballistic blast
  bus.on('shock', (e) => { const at = physics.shock(e); if (at) fx.shock((e.power ?? 0.5) * (e.refresh ?? 1), at); });   // a further explosion in the debris
  bus.on('reassemble', () => physics.reassemble());
  bus.on('form', () => { if (physics.form()) fx.form(); });
  bus.on('drop', () => physics.dropAll());
  bus.on('rearm', () => { physics.rearm(); fx.rearm(); bus.faults.length = 0; });   // whole again mid-song, the log wiped
  bus.on('group_impulse', (e) => physics.groupImpulse(e));                           // a named group of parts answers a hit
  let pulls = 0;
  physics.onDetach = (p, at) => { if (at) fx.sparkAt(at); bus.pushFault('U' + String(++pulls).padStart(2, '0') + ' PULLED OFF BY HAND: ' + (p.screw ? 'FASTENER' : p.sl || p.name.toUpperCase())); };

  // --- simulation: state after `frame` steps is the picture at t = frame / 60 ---
  let frame = 0, paused = false, grid = null, atlas = null, view = null, stepMs = 0, renderMs = 0, fps = 0;
  let cell = clamp(+params.get('cell') || 0, 0, CELL_MAX), timeScale = 1, labels = true, help = false, showDriver = bus.driver;
  let director = null, audio = null, show = null, exact = false, glyphs = new Map(), density = null, shown = { look: null, lights: null, lit: [] }, hudMode = ['clean', 'off'].includes(params.get('hud')) ? params.get('hud') : 'full';   // the music video, when one is loaded
  const inPlay = () => bus.driver === sandbox;
  const directing = () => !!director && bus.driver === director;
  const endFrame = () => (directing() ? director.frames : Math.round(TL.T_END * FPS));
  function resetSim() { frame = 0; pulls = 0; bus.reset(); physics.reset(); fx.reset(); rig.reset(); }
  function stepSim() {
    if (frame >= endFrame()) resetSim();
    bus.update(frame); physics.step(bus, bus.timeScale); fx.step(bus, physics.chassis, bus.timeScale); rig.tracker.step(); frame++;
  }
  // Physics has history, so any frame is reached by replaying from the start; the replay is deterministic.
  function seekFrame(n) {
    n = ((Math.round(n) % endFrame()) + endFrame()) % endFrame();
    if (n < frame) resetSim();
    while (frame < n) stepSim();
  }

  // --- the two ways of running ---
  // hands-on picks the machine up exactly as it is; the show always starts from the top
  function enterPlay() {
    if (inPlay()) return;
    if (audio) audio.pause();
    showDriver = bus.driver; sandbox.adopt(frame / FPS, bus, physics); bus.setDriver(sandbox, true);
    rig.takeOver();
  }
  function enterShow() {
    save();
    if (inPlay()) bus.setDriver(showDriver);
    rig.handsOff(); resetSim();
  }

  // --- the operator's setup is kept across reloads ---
  // A reload used to put the camera back in close, turn gravity and full speed back on and drop the chosen density,
  // which made a rebuilt page handle differently from the one that had been open. Only hands-on state is kept.
  let kept = '';
  function save() {
    if (!inPlay() || !view) return;
    const s = JSON.stringify({ camera: rig.heading(), gravity: physics.gravity, timeScale, labels, cell, dpr: view.dpr });
    if (s === kept) return;
    kept = s; try { localStorage.setItem(STORE, s); } catch { /* storage is off: nothing is kept */ }
  }
  function saved() {
    if (params.has('fresh')) return {};
    try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
  }
  function restore(s) {
    if (typeof s.gravity === 'boolean') physics.setGravity(s.gravity);
    if ([1, 0.5, 0.25, 0.1].includes(s.timeScale)) timeScale = s.timeScale;
    if (typeof s.labels === 'boolean') labels = s.labels;
    const c = s.camera;
    if (c && Array.isArray(c.tg) && c.tg.length === 3 && [c.D, c.yaw, c.pitch, ...c.tg].every(Number.isFinite)) rig.set({ tg: c.tg, D: c.D, yaw: c.yaw, pitch: c.pitch, k: 0 });
  }

  function command(id, arg) {
    ui.used = true;
    run(id, arg); save();
  }
  function run(id, arg) {
    switch (id) {
      case 'blast': case 'explode': case 'reassemble': case 'drop': enterPlay(); sandbox.command(id); paused = false; break;
      case 'wear': enterPlay(); sandbox.setWear(arg); break;
      case 'wear-': case 'wear+': enterPlay(); sandbox.setWear(Math.round(sandbox.target * 10 + (id === 'wear+' ? 1 : -1)) / 10); break;
      case 'reset': resetSim(); break;
      case 'gravity': physics.setGravity(!physics.gravity); break;
      case 'time': timeScale = timeScale > 0.6 ? 0.5 : timeScale > 0.3 ? 0.25 : timeScale > 0.15 ? 0.1 : 1; break;
      case 'dens+': case 'dens-': cell = clamp(view.cwPx + (id === 'dens+' ? -1 : 1), CELL_MIN, CELL_MAX); resize(); break;
      case 'frame': if (inPlay()) rig.frame(sandbox.stage === 'blast' ? 'exp' : 'home'); else rig.handsOff(0.7); break;
      case 'labels': labels = !labels; break;
      case 'show': if (inPlay()) enterShow(); else { enterPlay(); restore(saved()); } paused = false; break;   // back from the show: the operator's own view again
      case 'help': help = !help; break;
      case 'open': picker.click(); break;
      case 'pause': if (audio && directing()) { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); } else paused = !paused; break;
      case 'step': if (paused) stepSim(); break;
    }
  }

  // glyph atlases by character width; the director's density track asks for many sizes, over and over
  function glyphsFor(px) { let a = glyphs.get(px); if (!a) glyphs.set(px, (a = buildGlyphAtlas(px, px * 2))); return a; }

  // where a part is in the world right now (the middle of its mesh), for cameras and lights that ride on one
  const WP = new THREE.Vector3();
  function whereIs(name) { const p = machine.byName[name]; if (!p || !p.group) return null; WP.set(p.c[0], p.c[1], p.c[2]); p.group.localToWorld(WP); return [WP.x, WP.y, WP.z]; }
  rig.locate = whereIs; rig.attach(machine);

  function resize() {
    const W = Math.max(200, innerWidth), H = Math.max(150, innerHeight), small = Math.min(W, H) < 700;
    // Native device pixels wherever the display allows it: a canvas that is not a whole number of screen pixels
    // per canvas pixel gets resampled, and resampled glyphs are soft.
    const dpr = +params.get('dpr') || Math.min(small ? 3 : 2, devicePixelRatio || 1, Math.max(1, Math.sqrt(MAX_PX / (W * H))));
    // the stock density, which the HUD is laid out for; the picture itself may be drawn finer
    const stock = clamp(Math.max(W / (small ? 2.5 : 5), W / (H / 168)), 60, small ? 380 : 340), cw0 = Math.max(3, Math.round((W * dpr) / stock));
    const want = !cell && +params.get('cols');
    const cwPx = clamp(want ? Math.round((W * dpr) / want) : cell || (small || dpr < 1.5 ? cw0 : Math.max(4, Math.round(cw0 * 0.6))), CELL_MIN, 40), chPx = cwPx * 2;
    // a HUD cell is k picture cells on a side; on a phone it is at least 2, so the buttons can be hit with a finger
    // (a script may ask for a larger HUD, "hud": { "scale": 2 }, so its labels can be read in a video)
    const k = Math.max(coarse && small ? 2 : 1, Math.round(cw0 / cwPx + 0.15), director && director.hudScale > 1 ? director.hudScale : 1);
    const cols = Math.floor((W * dpr) / cwPx / k) * k, rows = Math.floor((H * dpr) / chPx / k) * k;
    grid = { cols, rows, PW: cols * 3, PH: rows * 6, topRows: 3 * k, botRows: 3 * k, k };
    view = { dpr, cwPx, chPx, k };
    atlas = glyphsFor(cwPx);
    ascii.resize(grid, atlas, director ? director.maxDensity : 1); hud.resize(grid, cellFont(cwPx * k, chPx * k));
    for (const c of stage.querySelectorAll('canvas')) { c.style.width = (cols * cwPx) / dpr + 'px'; c.style.height = (rows * chPx) / dpr + 'px'; }
    layoutExploded(machine.parts, rows * 2 > cols * 1.15);
    rig.fit(grid, machine.parts); hud.layout(machine, rig);
  }

  // --- what the HUD shows of the controls ---
  const seg = (t, id, o) => ({ t, id, ...o });
  function playBar() {
    const s = sandbox.stage, re = s === 'reassemble', apart = s === 'blast', run = s === 'run', n = 10, k = Math.round(sandbox.w * n);
    return [
      [seg('[B]LAST', 'blast', { off: re })],
      [seg(apart ? '[E] REGROUP' : '[E]XPLODE', 'explode', { off: re })],
      [seg(re ? 'ASSEMBLING' : '[A]SSEMBLE', 'reassemble', { off: re })],
      [seg('[X] DROP', 'drop', { off: !apart })],
      [seg('[R]ESET', 'reset')],
      [seg('[G]RAVITY ' + (physics.gravity ? 'ON' : 'OFF'), 'gravity', { on: !physics.gravity })],
      [seg('[T]IME ' + (timeScale === 1 ? '1x' : '1/' + Math.round(1 / timeScale)), 'time', { on: timeScale < 1 })],
      [seg('WEAR '), seg('[-]', 'wear-', { off: !run }), seg('#'.repeat(k) + '.'.repeat(n - k), 'wear', { off: !run }), seg('[+]', 'wear+', { off: !run }), seg(String(Math.round(sandbox.target * 100)).padStart(4) + '%')],
      [seg('DETAIL '), seg('[-]', 'dens-'), seg(' ' + grid.cols + ' '), seg('[+]', 'dens+')],
      [seg('[F]RAME', 'frame')],
      [seg('[L]ABELS', 'labels', { on: !labels })],
      [seg(paused ? 'FROZEN [SPACE]' : '[SPACE] FREEZE', 'pause', { on: paused })],
      [seg('[P] SHOW', 'show')],
      [seg('[H]ELP', 'help', { on: help })],
    ];
  }
  const showBar = () => [[seg(' [O]PEN', 'open')], [seg('[P] HANDS-ON', 'show')], [seg('[H]ELP', 'help', { on: help })]];
  function uiState() {
    const play = inPlay(), h = physics.hold;
    // the margin callouts are laid out for the exploded-view framing; under a director's camera they are shown only there
    const callouts = labels && (!directing() || play || (!!rig.dir && rig.dir.k > 0.95));
    return { play, labels: callouts, over: ui.over, tag: ui.tag(), help: help ? HELP : null, hint: performance.now() < noteUntil ? noteText : play && !ui.used && !help ? (coarse ? HINT_TOUCH : HINT) : null,
      bar: play ? playBar() : hudMode === 'full' ? showBar() : [], tip: TIP,
      status: physics.bodies.length + ' BODIES  ' + physics.constraints.alive() + ' JOINTS  ' + physics.loose() + ' LOOSE' + (h ? '  HOLDING ' + (h.part.sl || 'PART') : '') };
  }

  // the name tag for a part, where it is on the picture now (HUD cells), or null when it is out of frame
  function tagFor(name) {
    const p = name && machine.byName[name], w = p && whereIs(name); if (!w) return null;
    const c = rig.project(w), x = Math.round(c.x / 3 / grid.k), y = Math.round(c.y / 6 / grid.k), hc = grid.cols / grid.k, hr = grid.rows / grid.k;
    return c.z > 1 && x > 1 && y > 3 && x < hc - 2 && y < hr - 3 ? { x, y, text: title(p) } : null;
  }

  // alpha: how far the picture is between the last two steps (1 = exactly the state after the last step)
  function render(alpha = 1) {
    const t0 = performance.now(), t = Math.max(0, (frame - 1 + alpha) / FPS), v = bus.values;
    syncScene(machine, alpha); scene.updateMatrixWorld(true);
    const dir = directing() ? director : null, look = dir ? dir.look(t) : null, lights = dir ? dir.lights(t) : null;
    const pose = rig.update(t, frame, bus, dir ? dir.camera(t, rig, bus) : null, look ? look.shake : 0); rig.apply(camera, pose);
    // the director's instruments: emissive parts, the core light's place and its glow on the picture
    const lit = setEmissive(machine, dir ? (name) => dir.glowOf(name, t) : null), core = lights && lights.core.intensity > 0 ? lights.core : null;
    let corePos = null, coreGlow = null;
    if (core) {
      const at = Array.isArray(core.at) ? core.at : whereIs(core.at) || [0, 19.5, 0], o = core.offset || [0, 0, 0];
      corePos = [at[0] + o[0], at[1] + o[1], at[2] + o[2]];
      const c = rig.project(corePos); if (c.z > 4 && core.glow > 0) coreGlow = [c.x, c.y, (pose.F3 * core.radius * 0.8) / c.z, Math.min(0.7, 0.4 * core.glow * core.intensity)];
    }
    shown = { look, lights, lit };
    if (hudEl.dataset.inv !== (look && look.invert > 0.5 ? '1' : '')) { hudEl.dataset.inv = look && look.invert > 0.5 ? '1' : ''; hudEl.style.filter = hudEl.dataset.inv ? 'invert(1)' : ''; }   // the HUD goes black on white with the picture
    ascii.setDensity(density ?? (dir ? dir.density(t) : 1), glyphsFor);
    const h = physics.hold;
    fx.axis = physics.blast.engaged();                       // the exploded view's centre line belongs to the view, not to parts in flight
    fx.sync(t, alpha, h && h.stretch > 0.5 ? [h.anchor, h.target] : null);
    const fc = rig.project([0, 16, 0]);
    const fillK = (lerp(lerp(0.62, 0.46, sm(TL.T_BOOM, TL.T_BOOM + 2, t)), 0.3, sm(TL.T_TOUR, TL.T_TOUR + 2, t)) + 0.32 * sm(TL.T_RE + 0.5, TL.T_RE + 3.5, t)) * (1 - 0.2 * v.air);
    ascii.render(scene, camera, { lights, corePos, coreGlow, fadeA: pose.fadeA, fadeB: pose.fadeB, fillK: fillK + (look ? look.fill : 0), gain: (0.75 + 0.5 * v.brightness + (look ? look.gain : 0)) * (look ? look.fade : 1), flash: [fc.x, fc.y, fx.flash * (look ? look.fade : 1)],
      tone: look ? [look.contrast, look.gamma, look.pivot] : null, fx: look ? { invert: look.invert, tear: look.tear, seed: frame, tint: look.tint, tintAmount: look.tintAmount } : null });
    const play = inPlay();
    hud.draw({ t, paused, bus, rig, physics, screwCount: machine.screwCount, run: play ? (sandbox.stage === 'run' ? runOf(sandbox.w) : 1) : undefined, ui: uiState(),
      only: dir && dir.hudOnly ? 'labels' : null, callouts: dir ? dir.callouts(t) : null, tag: dir ? tagFor(dir.tagAt(t)) : null, clean: hudMode !== 'full' && !play, glitch: look ? look.glitch : 0, song: dir ? { ...dir.act(t), minimal: dir.minimal, dur: dir.duration, marks: dir.marks(), scale: bus.timeScale, audio: !!audio, behind: audio ? Math.round(audio.currentTime * FPS) - frame : 0 } : null });
    renderMs = renderMs * 0.9 + (performance.now() - t0) * 0.1;
  }

  function getStats() {
    const c = physics.chassis, play = inPlay();
    const vw = ascii.view;
    return { frame, t: frame / FPS, phase: bus.values.phase, paused, cols: grid.cols, rows: grid.rows, cell: [atlas.cwPx, atlas.chPx],
      view: { cols: vw.cols, rows: vw.rows, cell: vw.cw, density: vw.density }, simScale: bus.timeScale, show: director ? director.script.title || 'untitled' : null, directing: directing(),
      audio: audio ? { t: audio.currentTime, paused: audio.paused, duration: audio.duration } : null,
      parts: machine.parts.length, bodies: physics.bodies.length, tris: machine.parts.reduce((a, p) => a + p.tris, 0), lines: machine.parts.reduce((a, p) => a + p.lineCount, 0),
      jointsAlive: physics.constraints.alive(), screwsPopped: physics.constraints.popped, doorAngle: physics.doorAngle(), drumRpm: physics.drumRpm(),
      chassisActive: c.active, chassisY: c.pos[1], chassisPos: c.pos.slice(), camShake: rig.shake || 0, sparks: fx.sparks.length, sparkCount: fx.sparkCount, puffs: fx.puffs.length,
      blastMode: physics.blast.mode, targetError: physics.blast.mode === 'idle' ? null : physics.blast.error(), settled: physics.blast.mode === 'idle' ? null : physics.blast.settled(),
      lowestBody: Math.min(...physics.bodies.map((p) => p.body.translation().y)), digest: physics.digest(),
      signals: { ...bus.values }, stepMs, renderMs, fps,
      mode: play ? 'play' : 'show', stage: play ? sandbox.stage : null, wear: play ? sandbox.w : bus.values.stress, gravity: physics.gravity, timeScale, dpr: view.dpr, hudK: grid.k,
      hold: physics.hold ? physics.hold.part.name : null, loose: physics.loose(), camera: rig.params(), cameraFree: !!rig.free,
      // what the director's instruments are doing on the frame that was last drawn
      gravityScale: physics.gScale, springs: physics.blast.engaged(), hudCells: hud.ch.reduce((n, c) => n + (c ? 1 : 0), 0),
      stepped: directing() && frame > 0 ? director.stepOn[Math.min(director.frames - 1, frame - 1)] : 0, shocks: fx.shocks, contain: physics.blast.contain ? physics.blast.contain.r : 0, floor: { ...fx.show }, portrait: !!rig.portrait,
      look: shown.look, lights: shown.lights, emissive: shown.lit, fields: bus.fields, jolts: physics.jolts.size, spin: [c.boostDrum, c.boostMotor] };
  }
  // the frame as plain text: picture cells, with the HUD on top where the two share a grid
  function text() {
    const cells = ascii.readCells(), out = [], over = grid.k === 1 && ascii.view.stock;   // at another density the two grids do not line up
    for (let y = 0; y < cells.rows; y++) { let s = ''; for (let x = 0; x < cells.cols; x++) { const i = y * cells.cols + x; s += String.fromCharCode((over && hud.ch[i]) || cells.ch[i] + 32); } out.push(s); }
    return out;
  }

  const ui = new Interaction({ stage, camera, rig, hud, physics, machine, grid: () => grid, run: command, title,
    tap() { if (help) help = false; else if (!inPlay()) run('pause'); } });

  // --- loop: fixed 1/60 s steps, rendered as fast as the display asks ---
  let last = 0, acc = 0, fpsT = 0, fpsN = 0, wasPaused = false;
  const speed = +params.get('speed') || 1;
  function tick(now) {
    const dt = Math.min(0.1, (now - last) / 1000 || 0); last = now;
    ui.update(dt);
    if (audio && directing()) {
      // The song's clock is the only clock: the picture is frame round(currentTime * 60), reached by stepping (or,
      // after a scrub backward, by replaying from the top), a few milliseconds' worth per display frame.
      const want = clamp(Math.round(audio.currentTime * FPS), 0, endFrame() - 1), s0 = performance.now();
      if (want < frame && (exact || want < frame - 2)) resetSim();   // a clock that wobbles back a frame or two is not a scrub
      let n = 0; while (frame < want && performance.now() - s0 < 12) { stepSim(); n++; }
      if (frame >= want) exact = false;
      if (n) stepMs = stepMs * 0.9 + ((performance.now() - s0) / n) * 0.1;
      paused = audio.paused; acc = 0; wasPaused = paused;
      render(1);
      fpsN++; if (now - fpsT > 500) { fps = (fpsN * 1000) / (now - fpsT); fpsN = 0; fpsT = now; }
      requestAnimationFrame(tick); return;
    }
    if (!paused) {
      if (wasPaused) acc = DT;                                  // resume from the frozen pose, not from the one before it
      acc += dt * speed * (inPlay() ? timeScale : 1); let n = 0; const s0 = performance.now();   // the hands-on speed is the operator's, and stays out of the show
      while (acc >= DT && n < 8) { stepSim(); acc -= DT; n++; }
      if (acc > DT) acc = 0;
      if (n) stepMs = stepMs * 0.9 + ((performance.now() - s0) / n) * 0.1;
    }
    wasPaused = paused;
    render(paused ? 1 : acc / DT);
    fpsN++; if (now - fpsT > 500) { fps = (fpsN * 1000) / (now - fpsT); fpsN = 0; fpsT = now; }
    requestAnimationFrame(tick);
  }

  addEventListener('resize', () => { resize(); render(); });
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key, play = inPlay(), step = (e.shiftKey ? 0.1 : 1) * FPS;
    const fwd = k === 'ArrowRight' || k === '.' || k === '>', back = k === 'ArrowLeft' || k === ',' || k === '<';
    if (audio && directing() && (k === ' ' || fwd || back)) {       // the song is the transport
      if (k === ' ') { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); }
      else { exact = true; audio.currentTime = clamp(audio.currentTime + ((fwd ? 1 : -1) * step) / FPS, 0, Math.max(0, director.duration - 0.05)); }
      e.preventDefault();
    }
    else if (k === ' ') { command('pause'); e.preventDefault(); }
    else if (k === 'Escape') { help = false; ui.cancel(); }
    else if (!play && fwd) seekFrame(frame + step);
    else if (!play && back) seekFrame(frame - step);
    else if (play && k.startsWith('Arrow')) { rig.orbit(k === 'ArrowLeft' ? 0.12 : k === 'ArrowRight' ? -0.12 : 0, k === 'ArrowUp' ? 0.08 : k === 'ArrowDown' ? -0.08 : 0); e.preventDefault(); }
    else if (play && k === '.') command('step');
    else if (KEYS[k]) command(KEYS[k]);
  });

  // --- the music video: a song's analysis, optionally its engine track, and a director's script ---
  // loadShow({ audioData, track, script }) compiles them and makes the result the show; each is a parsed object and
  // any may be left out (the script alone plays silently; the analysis alone plays its own single lifecycle).
  // It returns what was compiled: duration, cycles, how often each rule fired, warnings. A script that cannot be
  // compiled throws, and the show that was playing stays.
  const TL0 = { ...TL };
  function loadShow(src) {
    const next = src ? new MusicVideoDirector(src) : null;
    if (inPlay()) { bus.setDriver(showDriver); rig.handsOff(); }
    if (director) director.restore();
    Object.assign(TL, TL0);
    director = next; show = src ? { ...src } : null;
    bus.setDriver(director); showDriver = bus.driver; fx.setFloor(director ? director.floor : null);
    resize(); resetSim(); paused = !!audio || paused; render();
    return director ? director.summary() : null;
  }
  // attachAudio(url | HTMLMediaElement | null): the show then follows this audio's clock instead of the display's
  function attachAudio(a) {
    if (audio) audio.pause();
    audio = typeof a === 'string' ? Object.assign(new Audio(), { src: a, preload: 'auto' }) : a || null;
    if (audio) { audio.addEventListener('seeking', () => { exact = true; }); audio.addEventListener('error', () => note('COULD NOT PLAY THAT AUDIO FILE')); paused = true; }
    return audio;
  }
  // Files, however they arrive (the picker, a drop): audio or video is the sound; a JSON file is told apart by what
  // is in it. What was already loaded is kept, so a new script can be dropped on a song that is playing.
  async function openFiles(files) {
    const src = { ...(show || {}) }; let sound = null, n = 0;
    for (const f of files) {
      if (/^(audio|video)\//.test(f.type) || /\.(mp3|wav|flac|ogg|opus|m4a|aac|mp4|webm)$/i.test(f.name)) { sound = f; continue; }
      let j; try { j = JSON.parse(await f.text()); } catch { note('NOT JSON: ' + f.name); continue; }
      if (j && j.curves && j.meta) src.audioData = j; else if (j && Array.isArray(j.frames)) src.track = j; else src.script = j;
      n++;
    }
    try { if (n) { const s = loadShow(src); note(`SHOW LOADED: ${s.duration.toFixed(0)} S, ${s.cycles.length} CYCLE(S), ${s.cameraCues} CAMERA CUES` + (s.warnings.length ? `, ${s.warnings.length} WARNING(S) (SEE CONSOLE)` : '')); s.warnings.forEach((w) => console.warn('mv_script: ' + w)); } }
    catch (e) { console.warn(e); note('SCRIPT ERROR: ' + e.message); return null; }
    if (sound) { attachAudio(URL.createObjectURL(sound)); if (!n) note('AUDIO LOADED: SPACE TO PLAY'); }
    return director ? director.summary() : null;
  }
  let noteText = '', noteUntil = 0;
  function note(s) { noteText = String(s).toUpperCase(); noteUntil = performance.now() + 6000; }
  const picker = Object.assign(document.createElement('input'), { type: 'file', multiple: true, accept: 'audio/*,video/mp4,.json,application/json' });
  picker.addEventListener('change', () => { openFiles([...picker.files]); picker.value = ''; });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer && e.dataTransfer.files.length) openFiles([...e.dataTransfer.files]); });

  // an exact frame, for stepping and export: the transport stops there too, and nothing transient is on screen
  function goTo(n) {
    if (inPlay()) enterShow();
    paused = true; noteUntil = 0; seekFrame(n);
    if (audio) { audio.pause(); exact = true; audio.currentTime = frame / FPS; }
    render(); return getStats();
  }

  window.__dryer = {
    ready: true, TL, CHANNELS, bus,
    stepFrame(i) { return goTo(i); },                           // deterministic: frame i is always the same picture
    seek(t) { return goTo(t * FPS); },
    // the picture's character density for the frames that follow, whatever the script says: 1 is the stock grid, 0.25
    // a quarter of the columns; null gives it back to the script. The framing does not move, and nothing is reset.
    setGridDensity(d) { density = d > 0 ? +d : null; if (density > 1) ascii.resize(grid, atlas, Math.max(density, director ? director.maxDensity : 1)); render(); return getStats(); },
    setHud(mode) { hudMode = ['full', 'clean', 'off'].includes(mode) ? mode : 'full'; document.getElementById('hud').style.display = hudMode === 'off' ? 'none' : ''; render(); return hudMode; },   // 'clean': no transport line or keys; 'off': the picture alone
    setSignals(obj) { bus.setSignals(obj); },
    getStats, text,
    // pose and velocity of one part's rigid body, by part name
    getBody(name) { const p = machine.byName[name]; if (!p || !p.body) return null; const x = p.body.translation(), v = p.body.linvel(); return { pos: [x.x, x.y, x.z], vel: [v.x, v.y, v.z], free: p.free, hand: p.hand, dynamic: p.body.isDynamic(), asleep: p.body.isSleeping() }; },
    bodyNames: () => physics.bodies.map((p) => p.name),
    groupParts,                                                 // the part names a group spec stands for: 'fasteners', 'top', ['drum', 'motor'], 'all'
    impulse(e) { return physics.groupImpulse(e); },              // a jolt / rattle / twist / spin on a group, by hand (see PhysicsWorld.groupImpulse)
    // how the shot that was last drawn holds its subject: { subject, kind, clip, cover: [w, h], box } (see CameraRig.audit).
    // With no argument the subject is the shot's own (the whole dryer, part by part, unless the cue frames or tracks
    // something smaller); 'dryer' asks about the whole dryer whatever the shot is of.
    framing(of) { const t = Math.max(0, (frame - 1) / FPS), s = directing() && of !== 'dryer' ? director.subjectAt(t, rig) : { name: 'dryer', kind: 'whole', sub: rig.dryer() }; return { subject: s.name, kind: s.kind, crop: !!s.crop, ...rig.audit(s.sub) }; },
    shots: () => (director ? director.shots(rig) : []),
    locate: (name) => whereIs(name), project: (p) => rig.project(p),   // a part's place in the world, and a world point's place on the picture (samples: 3 across and 6 down per character)
    play() { paused = false; if (audio && directing()) return audio.play(); }, pause() { paused = true; if (audio) audio.pause(); },
    // --- the music video ---
    loadShow, attachAudio, openFiles,                           // see below; loadShow(null) goes back to the stock 50 seconds
    get director() { return director; }, renderer: ascii,
    // --- hands-on, scriptable ---
    setMode(m) { if (m === 'show') enterShow(); else enterPlay(); return getStats(); },
    command,                                                    // 'blast' | 'explode' | 'reassemble' | 'drop' | 'reset' | 'gravity' | 'time' | 'dens+' | 'dens-' | 'frame' | 'labels' | 'show' | 'help' | 'pause' | 'step'
    setWear(x) { enterPlay(); sandbox.setWear(x); },
    setDensity(px) { cell = px ? clamp(Math.round(px), CELL_MIN, CELL_MAX) : 0; resize(); render(); return getStats(); },   // character width in device pixels; 0 = automatic
    camera: { get: () => rig.params(), set: (p) => rig.set(p), orbit: (yaw, pitch) => rig.orbit(yaw, pitch), pan: (x, y) => rig.pan(x, y), dolly: (f) => rig.dolly(f), frame: (which) => rig.frame(which || 'home', 0.001) },   // 'home' | 'exp' | 'asm'
    pick(x, y) { const h = ui.pick(x, y); return h ? h.part.name : null; },                          // the part under a client position
    grab(name, pull) { const p = machine.byName[name]; if (!p || !p.body) return false; const c = p.group.localToWorld(new THREE.Vector3(...p.c)); return physics.grab(p, [c.x, c.y, c.z], pull); },
    drag(to) { physics.dragTo(to); }, release() { const p = physics.release(); return p ? p.name : null; },
    advance(n = 1) { for (let i = 0; i < n; i++) { stepSim(); rig.tick(DT); } render(); return getStats(); },   // step the live simulation, in whichever mode it is in
  };

  resize();
  if (hudMode === 'off') document.getElementById('hud').style.display = 'none';
  // ?data=audio_data.json&script=mv_script.json&track=engine_track.json&audio=song.mp3 (any of them) opens the page on that show
  const named = ['data', 'track', 'script', 'audio'].some((k) => params.get(k));
  if (named) {
    const get = async (k) => { const u = params.get(k); if (!u) return undefined; const r = await fetch(u); if (!r.ok) throw new Error(`${u}: ${r.status}`); return r.json(); };
    try { const s = loadShow({ audioData: await get('data'), track: await get('track'), script: await get('script') }); s.warnings.forEach((w) => console.warn('mv_script: ' + w)); if (params.get('audio')) { attachAudio(params.get('audio')); note('SPACE TO PLAY'); } }
    catch (e) { console.warn(e); note('COULD NOT LOAD THE SHOW: ' + e.message); }
  }
  if (params.has('t')) { paused = true; seekFrame(+params.get('t') * FPS); }
  else if (!named && !params.has('show') && params.get('mode') !== 'show') {
    enterPlay();
    const s = saved(); restore(s);
    // a chosen density comes back too, unless the URL sets one or the display has changed since
    if (Number.isFinite(s.cell) && s.cell >= CELL_MIN && s.cell <= CELL_MAX && s.dpr === view.dpr && !params.get('cell') && !params.get('cols')) { cell = s.cell; resize(); }
  }
  setInterval(save, 600); addEventListener('pagehide', save);
  render();
  requestAnimationFrame(tick);
}

boot().catch((e) => {
  console.error(e);
  const el = document.getElementById('err'); el.style.display = 'flex'; el.textContent = 'Could not start: ' + e.message;
});
