// The music-video director: a declarative script (mv_script.json) compiled against a song's analysis
// (audio_data.json from dryer-audio-encoder, and optionally its --engine-track) into everything the engine needs
// to play the song as a video, as pure functions of the frame number:
//
//   the nine SignalBus channels      one value per frame each, always; nothing falls back to the 50-second default
//   lifecycle events                 latch, sock, blast, form, drop, reassemble, rearm, spark, screw, fault
//   the phase timestamps in TL       one set per build-up -> blast -> reassembly cycle, so the HUD, the effects and
//                                    the stock camera follow whichever cycle the song is in
//   timeScale                        simulation seconds per second of the song: slow motion, freezes, speed ramps
//   asciiDensity                     how fine the character grid is, relative to the page's stock grid
//   the camera                       cuts, interpolated and orbiting moves, and what the rules add to them
//   small modulations                picture gain, fill, HUD glitch, camera sway and shake from the extended curves
//   the light rig                    key, rim, core and strobe lights, each a value per frame (see renderer/LightRig.js)
//   the look                         contrast, gamma, invert, tear and tint for the shaders; lens and roll for the camera
//   emissive parts                   a glow per part per frame, for highlights and chases
//   force fields                     what plays on the exploded view: radial pulse, orbital swirl, vertical wave
//   group impulses                   jolts, rattles, twists and spin bursts on named groups of parts
//
// The last five are the "instruments" the hit chart is played on. The analysis's hit_chart holds every kick, snare,
// hi-hat, bass note, vocal chop and stab of the song to the millisecond; a rule whose trigger is "hit_chart.<lane>"
// fires on each of them, and its action lands on the frame the hit falls in.
//
// It is a SignalBus driver ({ reset, sample, timeScale }), so stepFrame(i) and seek(t) replay it like any other,
// and it keeps no state between frames: the camera, the density and the rest are looked up from the time alone.
// Rules ("on every rising edge of curves.vocals between 0:11 and 0:30, kick the orbit") are resolved against the
// analysis when the script is compiled, so what they do is fixed before the first frame is drawn.
//
// The schema is described in engine/README.md, and engine/public/demo/mv_script.json is a worked example.
import { TL, FPS } from '../core/timeline.js';
import { clamp, lerp, sm, hash, TAU } from '../core/math.js';
import { CHANNELS } from './SignalBus.js';
import { groupParts, partNames, GROUP_NAMES } from '../parts/Groups.js';
import { STOCK as RIG, KEY_DIR } from '../renderer/LightRig.js';
import { MARGIN, partAlias } from './CameraRig.js';

const FAR = 1e6, LAB = 5.4, IDLE_BASS = 0.08;
const BUS_ACTIONS = ['blast', 'shock', 'form', 'drop', 'reassemble', 'rearm', 'spark', 'screw', 'latch', 'sock', 'fault', 'group_impulse'];
// compiled into per-frame envelopes rather than fired: what they do is a function of the frame number alone
const FX_ACTIONS = ['tint_flash', 'light_pulse', 'highlight_group', 'highlight_part', 'force_field_pulse', 'camera_roll_kick', 'invert_flash', 'glitch_pulse', 'fov_kick'];
const ACTIONS = [...BUS_ACTIONS, 'camera_cut', 'camera_orbit_kick', 'time_scale_dip', 'density_pulse', 'gravity_pulse', ...FX_ACTIONS];
const LANES = ['kick', 'snare', 'hihat', 'bass_note', 'vocal_chop', 'perc_stab'];
const FIELDS = ['radial_pulse', 'orbital_swirl', 'vertical_wave'];
const LIGHTS = ['strobe', 'key', 'rim', 'core', 'ambient', 'azimuth', 'elevation'];
// the keyframed looks: name -> [neutral, least, most]
const LOOKS = { contrast: [1, 0.2, 4], gamma: [1, 0.3, 3], fov: [1, 0.3, 3], roll: [0, -6.3, 6.3], tintAmount: [0, 0, 1], invert: [0, 0, 1], glitch: [0, 0, 1], fade: [1, 0, 1] };
const TINTS = { amber: [1, 0.72, 0.22], red: [1, 0.3, 0.2], cyan: [0.55, 0.95, 1], blue: [0.5, 0.7, 1], green: [0.55, 1, 0.6], white: [1, 1, 1],
  magenta: [1, 0.25, 0.9], lime: [0.65, 1, 0.2], aqua: [0.2, 0.9, 1], yellow: [1, 0.95, 0.25], violet: [0.6, 0.35, 1] };
// pools of shots for camera_cut: { "pool": "macro" } takes them in turn, one per firing
const POOLS = { macro: ['macro_motor', 'macro_blower', 'macro_burner', 'macro_sock', 'macro_screws'], closeups: ['closeup_drum', 'closeup_door', 'closeup_panel'],
  angles: ['hero', 'low_angle', 'side', 'rear', 'top_down'] };
const EASE = { linear: (u) => u, smooth: (u) => u * u * (3 - 2 * u), in: (u) => u * u, out: (u) => 1 - (1 - u) * (1 - u),
  inout: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2), step: (u) => (u < 1 ? 0 : 1) };
const ease = (name) => EASE[name] || EASE.smooth;
// what each kind of sound reads as on the dryer's fault log (as in the encoder's engine track)
const FAULT_TEXT = { kick: 'DRUM IMPACT', snare: 'BELT SLAP', hihat: 'BEARING CHATTER', transient: 'FASTENER STRESS', impact: 'STRUCTURAL SHOCK',
  sub_boom: 'MOTOR STALL', metallic_transient: 'PANEL STRIKE', noisy_burst: 'EXHAUST BLOWBACK', synth_stab: 'HARMONIC RESONANCE',
  harmonic_pad: 'RESONANCE BUILD-UP', high_riser: 'THERMAL RUNAWAY', vocal_chop: 'OPERATOR ALARM' };
// Subtle by default; each can be retuned or switched off (false) under "mods" in the script.
const MODS = {
  gain: { source: 'curves.onset_flux', amount: 0.1 },                 // picture gain flickers with spectral flux
  bloom: { source: 'tag_curves.riser', amount: 0.25 },                // exposure climbs with a riser
  fill: { source: 'tag_curves.harmonic', amount: 0.06 },              // more ink in the faces while harmony sustains
  glitch: { source: 'curves.snare_transient', amount: 0.22 },         // HUD read-outs scramble on snares
  sway: { source: 'curves.pitch_norm', gate: 'curves.pitch_confidence', amount: 0.05 },   // the orbit leans with the melody (radians)
  shake: { source: 'curves.kick_transient', amount: 0.003 },          // extra camera shake, as a fraction of the picture height
  shimmer: { source: 'curves.hihat', amount: 0 },                     // character density flutter with the hi-hat (off unless asked for)
  sparks: { source: 'curves.snare_transient', threshold: 0.6, min_stress: 0.3, cooldown: 0.25 },   // arcs from the worn machine
  faults: { min_intensity: 0.6, min_stress: 0.2, cooldown: 1.2 },     // novelty events become lines in the fault log
};
// Camera presets. `fit` is the radius of the sphere that fills the short side of the picture, so a preset frames
// the same thing at any window size.
const PRESETS = {
  closeup_drum: { tg: [0, 21, 12], fit: 10.5, yaw: -0.3, pitch: 0.1, k: 0 },       // through the door at the turning load
  closeup_door: { tg: [-2, 21, 17], fit: 12, yaw: 0.5, pitch: 0.06, k: 0 },      // the door, from its hinge side
  closeup_panel: { tg: [0, 38, 12], fit: 9, yaw: -0.2, pitch: 0.3, k: 0 },       // the control panel and the top screws
  hero: { tg: [0, 21, 0], fit: 27, yaw: -0.55, pitch: 0.2, k: 0 },
  low_angle: { tg: [0, 25, 0], fit: 24, yaw: -0.85, pitch: -0.1, k: 0 },         // from the floor, looking up
  top_down: { tg: [0, 18, 0], fit: 42, yaw: -0.4, pitch: 1.25, k: 0 },
  side: { tg: [0, 20, 0], fit: 30, yaw: -1.5, pitch: 0.12, k: 0 },
  rear: { tg: [0, 22, 0], fit: 32, yaw: 2.6, pitch: 0.22, k: 0 },
  wide: { tg: [0, 30, 0], fit: 78, yaw: -0.6, pitch: 0.16, k: 0 },
  debris: { tg: [0, 30, 0], fit: 44, yaw: -0.9, pitch: 0.3, k: 0 },              // room for what the blast throws up
  // Macros: tight on one part, wherever it is (on the machine, in the air, in the exploded view). `follow` keeps the
  // part in the middle of the picture; `slab` cuts away what stands in front of it while the machine is whole.
  macro_motor: { follow: 'motor', tg: [-4.5, 4.3, -0.5], fit: 6.5, yaw: -1.0, pitch: 0.22, k: 0, slab: 9 },
  macro_blower: { follow: 'blower', tg: [-4.5, 4.3, 8.6], fit: 6, yaw: -0.3, pitch: 0.2, k: 0, slab: 8 },
  macro_burner: { follow: 'burner', tg: [8.2, 4.2, 5.5], fit: 5.5, yaw: 0.9, pitch: 0.25, k: 0, slab: 8 },
  macro_sock: { follow: 'cloth0', tg: [0, 19.5, 0], fit: 4.5, yaw: -0.4, pitch: 0.15, k: 0, slab: 7 },
  macro_screws: { follow: 'screw7', tg: [-12.5, 37.75, 13.5], fit: 5, yaw: -0.6, pitch: 0.5, k: 0, slab: 7 },
};
const NEUTRAL = { values: { vocals: 0.5, air: 0 } };

export class MusicVideoDirector {
  // src: { audioData?, track?, script? }, each a parsed object. Throws on a script that cannot be compiled (an
  // anchor that names nothing, a rule with no action); things it can play around are collected in `warnings`.
  constructor({ audioData = null, track = null, script = null } = {}) {
    this.audio = audioData; this.track = track; this.script = script || {};
    this.warnings = []; this.saved = null; this.poses = null; this.posesFor = null;
    this.compile();
  }

  // ------------------------------------------------------------------------------------------ compile
  compile() {
    const A = this.audio, T = this.track, S = this.script, W = (m) => this.warnings.push(m);
    const known = ['version', 'title', 'meta', 'duration', 'markers', 'events', 'camera', 'tracks', 'rules', 'channels', 'mods', 'phases', 'hud', 'lab_delay', '$schema', 'notes', 'lights', 'fields', 'tint', 'floor', 'framing'];
    for (const k in S) if (!known.includes(k)) W(`unknown key "${k}" in the script`);
    this.phases = { ...((A && A.phases) || (T && T.phases) || {}), ...(S.phases || {}) };   // the script may move any of them
    this.bpm = (A && ((A.grid && A.grid.bpm) || (A.meta && A.meta.bpm))) || (T && T.meta && T.meta.bpm) || 120;
    this.beats = (A && A.grid && A.grid.beats) || []; this.downbeats = (A && A.grid && A.grid.downbeats) || [];
    this.sections = (A && A.sections) || [];
    const dataEnd = (A && A.meta && A.meta.duration) || (T && T.frames ? T.frames.length / (T.fps || FPS) : 0) || this.phases.T_END || 50;
    this.duration = dataEnd; this.markers = {};
    for (const k in S.markers || {}) this.markers[k] = this.time(S.markers[k], 'markers.' + k);
    if (S.duration !== undefined) this.duration = clamp(this.time(S.duration, 'duration'), 1 / FPS, 3600);
    const N = this.frames = Math.max(1, Math.ceil(this.duration * FPS - 1e-6));
    this.signals = new Map();

    // --- events: the script's own, then whatever the rules fire
    const ev = [], cuts = [], kicks = [], dips = [], pulses = [], fx = [], gravs = [];
    this.chartSignals = new Map();
    const push = (t, type, data, where) => {
      if (!ACTIONS.includes(type)) throw new Error(`${where}: unknown action "${type}" (one of ${ACTIONS.join(', ')})`);
      if (!(t >= 0) || t > this.duration) { W(`${where}: ${type} at ${(+t).toFixed(2)} s is outside the song and was dropped`); return; }
      if (type === 'camera_cut') cuts.push({ t, ...data });
      else if (type === 'camera_orbit_kick') kicks.push({ t, dyaw: 0, dpitch: 0, zoom: 1, dur: 0.4, ...data });
      else if (type === 'time_scale_dip') dips.push({ t, to: 0.2, attack: 0.05, hold: 0.25, release: 0.5, ...data });
      else if (type === 'density_pulse') pulses.push({ t, attack: 0.03, hold: 0.05, release: 0.4, ...data });
      else if (type === 'gravity_pulse') gravs.push({ t, to: 0, attack: 0.05, hold: 0.3, release: 0.4, ...data });
      else if (FX_ACTIONS.includes(type)) fx.push({ t, type, where, ...data });
      else if (type === 'group_impulse') {
        // settled here, so the event that reaches the physics says exactly what to do: which parts, how hard, which way
        let group = data.group ?? data.part ?? 'all'; const names = groupParts(group);
        if (!names) throw new Error(`${where}: group_impulse: ${JSON.stringify(group)} names no part or group (${GROUP_NAMES.join(', ')}, a part name, "all")`);
        if (!['jolt', 'rattle', 'twist', 'spin', undefined].includes(data.kind)) throw new Error(`${where}: group_impulse: kind is jolt, rattle, twist or spin`);
        if (data.chase) group = chase(names, data);
        ev.push({ t, type, group, kind: data.kind || 'jolt', dir: data.dir, amount: (data.amount ?? 1) * touch(data), sign: data.alternate && (data.index || 0) % 2 ? -1 : 1, rule: data.rule });
      }
      else if (type === 'shock') ev.push({ t, type, ...data, power: (data.power ?? 0.5) * touch(data) });
      else {
        ev.push({ t, type, ...data });
        if (type === 'rearm' && data.reassemble > 0) ev.push({ t: Math.max(0, t - data.reassemble), type: 'reassemble' });   // springs first, then the snap
      }
      if (data.blast === true && type !== 'blast') ev.push({ t, type: 'blast' });
    };
    // how hard a hit lands: `sensitivity` 0 ignores the velocity, 1 follows it all the way (0.6 unless said)
    const touch = (d) => lerp(1, clamp(d.intensity ?? 1, 0, 1), clamp(d.sensitivity ?? (d.scale_by_intensity ? 1 : 0.6), 0, 1));
    // a chase: each firing takes the next `width` parts of the group, `step` further on
    const chase = (names, d) => { const w = Math.max(1, Math.round(d.width || 1)), st = Math.max(1, Math.round(d.step || (d.chase === true ? 1 : +d.chase || 1))), i0 = (d.index || 0) * st; return Array.from({ length: Math.min(w, names.length) }, (_, k) => names[(i0 + k) % names.length]); };
    // with nothing but an engine track, the track's own events are the lifecycle
    const own = !A && T && Array.isArray(T.events) && S.events === undefined;
    const list = own ? T.events.map(({ t, ...e }) => ({ ...e, at: t })) : S.events === undefined || S.events === 'phases' ? this.stockEvents() : S.events;
    if (!Array.isArray(list)) throw new Error('events: expected a list, or "phases" for the analysis\'s own lifecycle');
    list.forEach((e, i) => { const { at, type, ...data } = e; push(this.time(at, `events[${i}].at`), type, data, `events[${i}]`); });
    this.ruleReport = [];
    (S.rules || []).forEach((r, i) => {
      const where = `rules[${i}]`, a = r.action;
      if (!a || !a.type) throw new Error(`${where}: a rule needs an action with a type`);
      const fires = this.fires(r, where), { type, ...data } = a;
      fires.forEach((f, n) => push(f.t, type, { ...data, n: data.n, intensity: f.intensity, index: n, rule: i }, where));
      this.ruleReport.push({ rule: i, action: type, fired: fires.length, first: fires.length ? +fires[0].t.toFixed(3) : null, last: fires.length ? +fires[fires.length - 1].t.toFixed(3) : null });
      if (!fires.length) W(`${where}: the trigger never fires in its range`);
    });

    // --- cycles: each runs from the machine being whole (the start, or a rearm) to the next rearm
    const order = { reassemble: 0, rearm: 1 };
    ev.sort((a, b) => a.t - b.t || (order[a.type] ?? 2) - (order[b.type] ?? 2));
    const arms = [0, ...ev.filter((e) => e.type === 'rearm').map((e) => e.t)], lab = S.lab_delay ?? LAB;
    this.cycles = arms.map((a, i) => {
      const end = i + 1 < arms.length ? arms[i + 1] : this.duration, mine = ev.filter((e) => e.t >= a && e.t < end && (i === 0 || e.t > a || e.type !== 'reassemble'));
      const first = (type) => { const e = mine.find((x) => x.type === type); return e ? e.t : null; };
      const apart = mine.find((e) => e.type === 'blast' || e.type === 'form' || e.type === 'reassemble'), re = first('reassemble');
      const boom = apart ? apart.t : null, formed = !!apart && apart.type !== 'blast';
      const P = this.phases, c = { arm: a, end, boom, re, formed, index: i };
      c.run = i === 0 ? Math.min(P.T_RUN ?? 2.5, (boom ?? end) * 0.5) : a;
      c.fail = boom === null ? null : i === 0 && P.T_FAIL > c.run && P.T_FAIL < boom ? P.T_FAIL : c.run + 0.55 * (boom - c.run);
      const tl = { T_RUN: c.run, T_FAIL: c.fail ?? FAR, T_LATCH: first('latch') ?? FAR, T_SOCK: first('sock') ?? FAR, T_BOOM: boom ?? FAR };
      tl.T_LAB = boom === null ? FAR + LAB : Math.min(boom + (formed ? Math.min(lab, 1.5) : lab), re ?? FAR);
      tl.T_TOUR = re ?? FAR + 11; tl.T_RE = re ?? FAR + 23; tl.T_END = tl.T_RE + 6;
      c.TL = tl;
      return c;
    });
    if (!own) for (const c of this.cycles) if (c.boom !== null) ev.push({ t: Math.max(0, c.boom - 1 / FPS), type: 'fault', label: c.formed ? 'SERVICE MODE: PANELS RELEASED' : '*** CONTAINMENT LOST ***', auto: true });
    this.booms = ev.filter((e) => e.type === 'blast').map((e) => e.t);
    // "hud": { "telemetry": "minimal" } leaves the telemetry lines out; the title, the act and phase, the fault log,
    // the callouts and the timeline stay
    this.minimal = !!S.hud && S.hud.telemetry === 'minimal';
    // "floor": { "grid": false, "scorch": false, "ring": false } takes the floor's tick marks, the blast's scorch and its
    // shock ring out of the picture; the floor itself stays where it is for the parts to land on
    const fl = S.floor || {}; this.floor = { grid: fl.grid !== false, scorch: fl.scorch !== false, ring: fl.ring !== false };
    for (const k in fl) if (!['grid', 'scorch', 'ring'].includes(k)) W(`unknown key "${k}" under floor (grid, scorch, ring)`);
    // "framing": { "margin": 0.1 } is the safe margin poses with a "frame" or a "trackPart" keep from every edge
    this.margin = clamp((S.framing && S.framing.margin) ?? MARGIN, 0, 0.4);
    // "hud": { "mode": "labels_only" } draws nothing but part callouts, and those only inside the windows it lists:
    // "labels": [ { "range": [a, b], "parts": [names], "fade": 0.5 } ] (parts left out: every callout)
    this.hudOnly = !!S.hud && S.hud.mode === 'labels_only';
    this.hudScale = S.hud && S.hud.scale > 1 ? Math.min(4, Math.round(S.hud.scale)) : 1;   // HUD cells this many picture cells on a side
    if (S.hud && !['full', 'labels_only', undefined].includes(S.hud.mode)) W('hud.mode is "full" or "labels_only"');
    this.labelWindows = ((S.hud && S.hud.labels) || []).map((w, i) => {
      const r = Array.isArray(w) ? w : w.range, where = `hud.labels[${i}]`; if (!Array.isArray(r)) throw new Error(`${where}: a label window needs a range, [from, to]`);
      const parts = !Array.isArray(w) && w.parts ? partNames(w.parts) : null; if (!Array.isArray(w) && w.parts && !parts) throw new Error(`${where}.parts names no part or group`);
      return { a: this.time(r[0], where), b: this.time(r[1], where), fade: Math.max(1e-3, (!Array.isArray(w) && w.fade) || 0.5), only: parts ? new Set(parts) : null };
    });
    if (S.hud && !['full', 'minimal', undefined].includes(S.hud.telemetry)) W('hud.telemetry is "full" or "minimal"');

    // --- stress, then the nine channels
    const tr = S.tracks || {};
    for (const k in tr) if (!['timeScale', 'asciiDensity', 'stress', 'gravity', ...Object.keys(LOOKS)].includes(k)) W(`unknown track "${k}" (timeScale, asciiDensity, stress, gravity, ${Object.keys(LOOKS).join(', ')})`);
    // a stress track replaces the wear the cycles work out for themselves, unless it says "base": "auto", in which
    // case its keys, lfo and mod are laid over that wear (to push a build-up harder with the music, say)
    const stress = tr.stress ? this.curve(tr.stress, 0, 'tracks.stress', 0, 1, tr.stress.base === 'auto' ? this.autoStress() : null) : own && this.cycles.length === 1 && this.has('track.stress') ? this.signal('track.stress') : this.autoStress();
    this.ch = this.buildChannels(stress);
    this.signals.clear();   // "channels.*" was not answerable until now

    // --- time scale and character density
    this.ts = this.curve(tr.timeScale, 1, 'tracks.timeScale', 0, 4);
    for (const d of dips) this.envelope(d, (i, e) => { this.ts[i] *= lerp(1, clamp(+d.to, 0, 4), e); });
    for (let i = 0; i < N; i++) if (this.ts[i] < 1e-3) this.ts[i] = 0;
    this.compileSteps(tr.timeScale);
    // gravity, as a multiple of normal: 0 is weightless, 1 normal, 1.5 to 2 a slam
    this.grav = this.curve(tr.gravity, 1, 'tracks.gravity', 0, 4);
    for (const g of gravs) this.envelope(g, (i, e) => { this.grav[i] = lerp(this.grav[i], clamp(+g.to, 0, 4), e); });
    this.dens = this.curve(tr.asciiDensity, 1, 'tracks.asciiDensity', 0.05, 4);
    for (const p of pulses) this.envelope(p, (i, e) => { this.dens[i] = p.to !== undefined ? lerp(this.dens[i], +p.to, e) : this.dens[i] * lerp(1, p.amount ?? 0.4, e); });
    const M = this.modSpec = {}; for (const k in MODS) { const m = (S.mods || {})[k]; M[k] = m === false ? null : { ...MODS[k], ...(m && typeof m === 'object' ? m : {}) }; }
    for (const k in S.mods || {}) if (!(k in MODS)) W(`unknown mod "${k}" (${Object.keys(MODS).join(', ')})`);
    const mod = (m) => { if (!m || !m.amount || !this.has(m.source)) return null; const a = this.signal(m.source), g = m.gate && this.has(m.gate) ? this.signal(m.gate) : null, o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = a[i] * (g ? clamp(g[i] * 4, 0, 1) : 1) * m.amount; return o; };
    if (M.shimmer && M.shimmer.amount && this.has(M.shimmer.source)) { const a = this.signal(M.shimmer.source); for (let i = 0; i < N; i++) this.dens[i] *= 1 + M.shimmer.amount * (a[i] - 0.5); }
    let dmax = 0, dmin = 9; for (let i = 0; i < N; i++) { this.dens[i] = clamp(this.dens[i], 0.05, 4); dmax = Math.max(dmax, this.dens[i]); dmin = Math.min(dmin, this.dens[i]); }
    this.maxDensity = dmax; this.minDensity = dmin;
    this.mods = { gain: mod(M.gain), bloom: mod(M.bloom), fill: mod(M.fill), glitch: mod(M.glitch), shake: mod(M.shake), sway: null };
    if (M.sway && M.sway.amount && this.has(M.sway.source)) {
      const p = this.signal(M.sway.source), g = M.sway.gate && this.has(M.sway.gate) ? smooth(this.signal(M.sway.gate).map((x) => (x > 0.05 ? 1 : 0)), 30) : null, o = this.mods.sway = new Float32Array(N);
      for (let i = 0; i < N; i++) o[i] = (p[i] - 0.5) * 2 * (g ? clamp(g[i] * 1.5, 0, 1) : 1) * M.sway.amount;
      this.mods.sway = smooth(o, 9);
    }

    // --- what the worn machine does by itself: arcs on snares, fault lines from events that stand out
    const intact = (t) => { const c = this.cycleAt(t); return c.boom === null || t < c.boom; }, at = (a, t) => a[clamp(Math.round(t * FPS), 0, N - 1)];
    if (M.sparks && this.has(M.sparks.source)) {
      const a = this.signal(M.sparks.source); let last = -9;
      for (let i = 1; i < N; i++) { const t = i / FPS; if (a[i] >= M.sparks.threshold && a[i - 1] < M.sparks.threshold && t - last >= M.sparks.cooldown && intact(t) && stress[i] >= M.sparks.min_stress) { last = t; ev.push({ t, type: 'spark', n: Math.round(6 + 14 * stress[i] * a[i]), auto: true }); } }
    }
    if (M.faults && A && Array.isArray(A.novelty_events)) {
      let last = -9, code = 10;
      for (const e of A.novelty_events) {
        if (!(e.t <= this.duration) || e.intensity < M.faults.min_intensity || e.t - last < M.faults.cooldown || !intact(e.t) || at(stress, e.t) < M.faults.min_stress) continue;
        last = e.t; code += Math.max(1, Math.round(9 * e.intensity));
        ev.push({ t: e.t, type: 'fault', label: `E${String(Math.min(code, 98)).padStart(2, '0')} ${FAULT_TEXT[e.label] || String(e.label).replace(/_/g, ' ').toUpperCase()}`, auto: true });
        if (code >= 98) code = 10;
      }
    }

    // --- the looks, the light rig, the emissives and the force fields: a value per frame each, then the rules' pulses
    this.compileLooks(tr, fx, ev, touch, chase);

    // --- index the events by the frame they land on
    ev.sort((a, b) => a.t - b.t || (order[a.type] ?? 2) - (order[b.type] ?? 2));
    this.events = ev; this.byFrame = new Map();
    for (const e of ev) { e.frame = clamp(Math.round(e.t * FPS), 0, N - 1); const l = this.byFrame.get(e.frame); if (l) l.push(e); else this.byFrame.set(e.frame, [e]); }

    // --- camera: the scripted cues in order, the rules' cuts laid over them, the rules' kicks added on top
    this.cues = (S.camera || []).map((c, i) => {
      const where = `camera[${i}]`, start = this.time(c.start ?? c.at ?? 0, where + '.start'), end = c.end === undefined || c.cut ? start : this.time(c.end, where + '.end');
      if (end < start) throw new Error(`${where}: it ends (${end.toFixed(2)} s) before it starts (${start.toFixed(2)} s)`);
      if (c.to === undefined) throw new Error(`${where}: a camera cue needs a "to" (a preset name, a pose, or "auto")`);
      return { start, end, from: c.from, to: c.to, orbit: +c.orbitSpeed || 0, ease: ease(c.ease), where, portrait: c.portrait, landscape: c.landscape, subject: c.subject, crop: !!c.crop, note: c.note, label: !!c.label };
    }).sort((a, b) => a.start - b.start);
    const next = (t) => { const c = this.cues.find((x) => x.start > t + 1e-9); return c ? c.start : this.duration + 1; };
    this.cuts = cuts.sort((a, b) => a.t - b.t).map((c, i, all) => {
      if (c.pool !== undefined && !POOLS[c.pool]) throw new Error(`camera_cut: unknown pool "${c.pool}" (${Object.keys(POOLS).join(', ')})`);
      const shots = Array.isArray(c.shots) && c.shots.length ? c.shots : c.pool ? POOLS[c.pool] : [c.to ?? { yaw: '+1.1' }], until = Math.min(next(c.t), i + 1 < all.length ? all[i + 1].t : Infinity);
      const hold = c.hold !== undefined ? this.span(c.hold, 'camera_cut.hold') : 0, n = shots.length, k = (c.index || 0) * Math.max(1, Math.round(c.step || 1)) + Math.round(c.offset || 0);
      // in turn (`step` shots further each firing, starting `offset` in, so two rules can interleave through one pool),
      // or ("order": "shuffle") in an order that looks random and is the same every time
      const pick = c.order === 'shuffle' ? Math.floor(hash(k * 7.31 + 1.7) * n) % n : ((k % n) + n) % n;
      return { start: c.t, end: hold > 0 ? Math.min(c.t + hold, until) : until, to: shots[pick], orbit: +c.orbitSpeed || 0 };
    });
    this.kicks = kicks.sort((a, b) => a.t - b.t).map((k) => ({ ...k, sign: k.alternate && (k.index || 0) % 2 ? -1 : 1, until: k.decay > 0 ? k.t + k.dur + k.decay : next(k.t) }));
  }

  // Beat-stepped time. "timeScale": { "keys": [...], "step": [ { "range": [a, b], "on": "8th" } ] } holds the simulation
  // still between the steps of a cadence and lets it take, on each step, all the time the scale gave it since the last:
  // slow motion as stop-motion, every jump on the beat. `on` is a lane of the hit chart ("kick", "snare", ..., with
  // min_vel / cooldown / every / offset as in a rule's trigger) or a division of the grid ("bar", "beat", "8th", "16th");
  // `spread` shares a step over that many frames (1: one crisp jump). The camera is not held; it never is.
  compileSteps(spec) {
    const N = this.frames, list = spec && typeof spec === 'object' && !Array.isArray(spec) ? [].concat(spec.step || []) : [];
    this.tsBase = this.ts.slice(); this.stepOn = new Uint8Array(N); this.stepWindows = [];
    list.forEach((w, n) => {
      const where = `tracks.timeScale.step[${n}]`; if (!Array.isArray(w.range)) throw new Error(`${where}: a stepped stretch needs a range, [from, to]`);
      const { range, on = '8th', spread = 1, ...trig } = w, src = LANES.includes(on) ? 'hit_chart.' + on : { bar: 'grid.downbeats', beat: 'grid.beats', '8th': 'grid.8th', '16th': 'grid.16th' }[on] || on;
      const ia = clamp(Math.round(this.time(range[0], where) * FPS), 0, N), ib = clamp(Math.round(this.time(range[1], where) * FPS), 0, N), sp = Math.max(1, Math.round(spread));
      const hits = [...new Set(this.fires({ range, trigger: { ...trig, source: src } }, where).map((f) => Math.round(f.t * FPS)).filter((f) => f > ia && f < ib))].sort((x, y) => x - y), edges = [ia, ...hits, ib];
      for (let k = 0; k + 1 < edges.length; k++) {
        const f0 = edges[k], f1 = edges[k + 1]; let sum = 0; for (let i = f0; i < f1; i++) sum += this.ts[i];
        const m = Math.min(sp, f1 - f0); for (let i = f0; i < f1; i++) { this.ts[i] = i < f0 + m ? sum / m : 0; this.stepOn[i] = i < f0 + m ? 2 : 1; }
      }
      this.stepWindows.push({ a: ia / FPS, b: ib / FPS, on, steps: hits.length + 1 });
      if (hits.length < 2) this.warnings.push(`${where}: the cadence "${on}" has ${hits.length} step(s) in its range`);
    });
  }

  // One pulse of an instrument: up over `attack`, held, gone over `decay`, handed to fn(frame, 0..1). A hit lands on
  // the frame it falls in (the nearest one, so never more than half a frame early or late), at full strength there
  // unless it has an attack.
  pulse(t0, attack, hold, decay, fn) {
    const a = Math.max(0, +attack || 0), h = Math.max(0, +hold || 0), d = Math.max(0, +decay || 0), N = this.frames, i0 = clamp(Math.round(t0 * FPS), 0, N - 1), n = Math.ceil((a + h + d) * FPS);
    for (let i = i0; i <= i0 + n && i < N; i++) {
      const x = i === i0 ? 0 : Math.max(0, i / FPS - t0), u = d > 0 ? clamp((x - a - h) / d, 0, 1) : 1, e = x < a ? x / a : x <= a + h ? 1 : (1 - u) * (1 - u);
      if (e > 0) fn(i, e);
    }
  }
  color(c, where) {
    if (Array.isArray(c) && c.length === 3 && c.every(Number.isFinite)) return c.map((x) => clamp(x, 0, 1));
    if (typeof c === 'string' && TINTS[c]) return TINTS[c];
    const m = typeof c === 'string' && /^#([0-9a-f]{6})$/i.exec(c);
    if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255);
    throw new Error(`${where}: ${JSON.stringify(c)} is not a colour ([r, g, b] from 0 to 1, "#rrggbb", or ${Object.keys(TINTS).join(', ')})`);
  }

  // tr: the script's tracks; fx: the pulses the rules asked for; ev: the events so far (the core light flares on
  // blasts and sparks)
  compileLooks(tr, fx, ev, touch, chase) {
    const S = this.script, N = this.frames, W = (m) => this.warnings.push(m);
    // --- keyframed looks
    const L = this.fx = {};
    for (const k in LOOKS) L[k] = this.curve(tr[k], LOOKS[k][0], 'tracks.' + k, LOOKS[k][1], LOOKS[k][2]);
    // "fov": { ..., "dolly": 1 } moves the camera with the lens so the subject keeps its size: a dolly zoom
    const dolly = this.dolly = new Float32Array(N).fill(1), share = tr.fov && typeof tr.fov === 'object' && !Array.isArray(tr.fov) ? clamp(+tr.fov.dolly || 0, 0, 1) : 0;
    if (share) for (let i = 0; i < N; i++) dolly[i] = Math.pow(1 / L.fov[i], share);
    this.pivot = clamp(typeof tr.contrast === 'object' && tr.contrast && !Array.isArray(tr.contrast) ? tr.contrast.pivot ?? 0.35 : 0.35, 0.05, 0.9);
    // --- tint: one colour, or colours keyed to times; how much of it shows is the tintAmount track
    const tint = S.tint;
    this.tints = tint === undefined ? [{ t: 0, c: TINTS.amber }] : tint && typeof tint === 'object' && !Array.isArray(tint) && Array.isArray(tint.keys)
      ? tint.keys.map((k, i) => ({ t: this.time(k.t ?? k.at ?? 0, `tint.keys[${i}].t`), c: this.color(k.color, `tint.keys[${i}].color`) })).sort((a, b) => a.t - b.t) : [{ t: 0, c: this.color(tint, 'tint') }];
    if (!this.tints.length) this.tints = [{ t: 0, c: TINTS.amber }];

    // --- the light rig
    const Ls = S.lights || {}, lk = Ls.key || {}, lr = Ls.rim || {}, lc = Ls.core === false ? null : { bass: 0.3, vocals: 0.2, blast: 1.6, spark: 0.7, ...(Ls.core || {}) }, lsb = Ls.strobe || {};
    for (const k in Ls) if (!['key', 'rim', 'core', 'strobe', 'ambient'].includes(k)) W(`unknown light "${k}" (key, rim, core, strobe, ambient)`);
    const T = this.lt = {
      key: this.curve(lk.intensity, 1, 'lights.key.intensity', 0, 4), az: this.curve(lk.azimuth, RIG.key.azimuth, 'lights.key.azimuth', -1e4, 1e4), el: this.curve(lk.elevation, RIG.key.elevation, 'lights.key.elevation', -1.5, 1.57),
      ambient: this.curve(Ls.ambient, RIG.ambient, 'lights.ambient', 0, 1), rim: this.curve(lr.intensity, 0, 'lights.rim.intensity', 0, 4),
      core: this.curve(lc ? lc.intensity : 0, 0, 'lights.core.intensity', 0, 8), strobe: this.curve(lsb.intensity, 0, 'lights.strobe.intensity', 0, 8) };
    // the key light's orbit: radians a second, everywhere or inside ranges; where a range ends the light stays
    [].concat(lk.orbit ?? []).forEach((o, n) => {
      const sp = typeof o === 'number' ? o : +o.speed || 0, w = `lights.key.orbit[${n}]`, a = o.range ? this.time(o.range[0], w) : 0, b = o.range ? this.time(o.range[1], w) : this.duration;
      for (let i = 0; i < N; i++) T.az[i] += sp * (clamp(i / FPS, a, b) - a);
    });
    this.keyStock = lk.azimuth === undefined && lk.elevation === undefined && lk.orbit === undefined;   // then it is exactly the engine's own light
    this.rimCfg = { azimuth: lr.azimuth ?? RIG.rim.azimuth, elevation: lr.elevation ?? RIG.rim.elevation, power: lr.power ?? RIG.rim.power };
    this.strobeCfg = { azimuth: lsb.azimuth ?? null, elevation: lsb.elevation ?? null, ambient: lsb.ambient ?? RIG.strobe.ambient };
    this.coreCfg = lc ? { at: lc.at ?? RIG.core.at, offset: Array.isArray(lc.offset) ? lc.offset : [0, 0, 0], radius: lc.radius ?? RIG.core.radius, glow: lc.glow ?? RIG.core.glow } : null;
    if (lc && typeof lc.at === 'string' && !groupParts(lc.at)) throw new Error(`lights.core.at: "${lc.at}" is not a part (or give a point, [x, y, z])`);
    if (lc) {
      // the firebox breathes with the bass and the voice, and flares when the machine arcs or blows
      const bass = lc.bass && this.has('curves.bass') ? this.signal('curves.bass') : null, vox = lc.vocals && this.has('curves.vocals') ? this.signal('curves.vocals') : null;
      if (bass || vox) for (let i = 0; i < N; i++) T.core[i] += (bass ? lc.bass * bass[i] : 0) + (vox ? lc.vocals * vox[i] : 0);
      for (const e of ev) {
        if (e.type === 'blast' && lc.blast) this.pulse(e.t, 0, 0.06, lc.blast_decay ?? 0.9, (i, k) => { T.core[i] += lc.blast * k; });
        else if (e.type === 'spark' && lc.spark) this.pulse(e.t, 0, 0.02, lc.spark_decay ?? 0.16, (i, k) => { T.core[i] += lc.spark * clamp((e.n > 0 ? e.n : 12) / 14, 0.4, 1.2) * k; });
      }
    }

    // --- force fields on the exploded view
    const Fs = S.fields || {}; this.fieldS = {}; this.fieldCfg = {};
    for (const k in Fs) if (!FIELDS.includes(k) && k !== 'grip') W(`unknown field "${k}" (${FIELDS.join(', ')})`);
    for (const k of FIELDS) {
      const c = typeof Fs[k] === 'number' ? { strength: Fs[k] } : Fs[k] || {}, { strength, group, ...rest } = c;
      if (group !== undefined && group !== null && !groupParts(group)) throw new Error(`fields.${k}.group: ${JSON.stringify(group)} names no part or group`);
      this.fieldS[k] = this.curve(strength, 0, `fields.${k}.strength`, -4, 4);
      this.fieldCfg[k] = group === undefined ? rest : { ...rest, parts: group };
    }

    // --- emissive parts
    this.glow = new Map();
    const glow = (name) => { let a = this.glow.get(name); if (!a) this.glow.set(name, (a = new Float32Array(N))); return a; };

    // --- the rules' pulses, in time order
    const count = this.fxCount = {}; let swept = false; this.tintOver = null;
    for (const p of fx.sort((a, b) => a.t - b.t)) {
      count[p.type] = (count[p.type] || 0) + 1;
      const k = touch(p), flip = p.alternate && (p.index || 0) % 2 ? -1 : 1;
      if (p.type === 'light_pulse') {
        const which = p.light || 'strobe'; if (!LIGHTS.includes(which)) throw new Error(`${p.where}: light_pulse: light is one of ${LIGHTS.join(', ')}`);
        const a = (p.amount ?? 1) * k * (which === 'azimuth' || which === 'elevation' ? flip : 1), arr = which === 'azimuth' ? T.az : which === 'elevation' ? T.el : T[which];
        if (which === 'azimuth' || which === 'elevation') swept = true;
        this.pulse(p.t, p.attack ?? 0, p.hold ?? 0.017, p.decay ?? 0.12, (i, e) => { arr[i] += a * e; });
      } else if (p.type === 'highlight_group' || p.type === 'highlight_part') {
        const spec = p.group ?? p.part ?? 'all', all = p.type === 'highlight_part' && p.part !== undefined ? partNames(spec) : groupParts(spec);
        if (!all) throw new Error(`${p.where}: ${p.type}: ${JSON.stringify(spec)} names no part or group (${GROUP_NAMES.join(', ')}, a part name, "all")`);
        const a = clamp((p.amount ?? 1) * k, 0, 1);
        for (const name of p.chase ? chase(all, p) : all) { const arr = glow(name); this.pulse(p.t, p.attack ?? 0, p.hold ?? 0.03, p.decay ?? 0.22, (i, e) => { arr[i] = Math.max(arr[i], a * e); }); }
      } else if (p.type === 'force_field_pulse') {
        const f = p.field || 'radial_pulse'; if (!FIELDS.includes(f)) throw new Error(`${p.where}: force_field_pulse: field is one of ${FIELDS.join(', ')}`);
        const a = (p.amount ?? 1) * k * flip * (p.direction === 'in' ? -1 : 1), arr = this.fieldS[f];
        this.pulse(p.t, p.attack ?? 0, p.hold ?? 0.05, p.decay ?? 0.1, (i, e) => { arr[i] += a * e; });
      } else if (p.type === 'camera_roll_kick') {
        const a = (p.angle ?? p.amount ?? 0.1) * k * (p.alternate === false ? 1 : (p.index || 0) % 2 ? -1 : 1);   // left, right, left... unless told not to
        this.pulse(p.t, p.attack ?? 0.02, p.hold ?? 0, p.decay ?? 0.35, (i, e) => { L.roll[i] += a * e; });
      } else if (p.type === 'invert_flash') {
        const n = clamp(Math.round(p.frames ?? 2), 1, 30), i0 = clamp(Math.round(p.t * FPS), 0, N - 1), a = clamp(p.amount ?? 1, 0, 1);
        for (let i = i0; i < Math.min(N, i0 + n); i++) L.invert[i] = Math.max(L.invert[i], a);
      } else if (p.type === 'glitch_pulse') {
        const a = clamp((p.amount ?? 0.7) * k, 0, 1);
        this.pulse(p.t, p.attack ?? 0, p.hold ?? 0.034, p.decay ?? 0.1, (i, e) => { L.glitch[i] = Math.max(L.glitch[i], a * e); });
      } else if (p.type === 'tint_flash') {
        // the picture in one colour for a moment: "color", or "colors" taken in turn, one per firing
        const list = Array.isArray(p.colors) && p.colors.length ? p.colors : [p.color ?? 'amber'], col = this.color(list[(p.index || 0) % list.length], p.where), a = clamp(p.amount ?? 0.8, 0, 1), O = this.tintOver || (this.tintOver = new Float32Array(N * 4));
        this.pulse(p.t, 0, p.hold ?? 0.1, p.decay ?? 0, (i, e) => { O[i * 4] = col[0]; O[i * 4 + 1] = col[1]; O[i * 4 + 2] = col[2]; O[i * 4 + 3] = Math.max(e * a, 1e-4); });
      } else if (p.type === 'fov_kick') {
        const a = lerp(1, p.amount ?? 1.25, k), dz = clamp(+p.dolly || 0, 0, 1); if (!(a > 0)) throw new Error(`${p.where}: fov_kick: amount is a factor above 0 (1.3 is 30% wider)`);
        this.pulse(p.t, p.attack ?? 0.02, p.hold ?? 0, p.decay ?? 0.3, (i, e) => { const f = Math.pow(a, e); L.fov[i] *= f; if (dz) dolly[i] *= Math.pow(1 / f, dz); });
      }
    }
    if (this.tintOver) for (let i = 0; i < N; i++) L.tintAmount[i] = Math.max(L.tintAmount[i], this.tintOver[i * 4 + 3]);
    for (const k in LOOKS) for (let i = 0; i < N; i++) L[k][i] = clamp(L[k][i], LOOKS[k][1], LOOKS[k][2]);
    for (const k of ['key', 'rim', 'core', 'strobe']) for (let i = 0; i < N; i++) T[k][i] = clamp(T[k][i], 0, 8);
    for (let i = 0; i < N; i++) T.ambient[i] = clamp(T.ambient[i], 0, 1);
    if (swept) this.keyStock = false;
    // is the lens or the tilt ever off neutral? then the director has a camera even with no cue of its own
    this.lensed = L.fov.some((x) => x !== 1) || L.roll.some((x) => x !== 0) || dolly.some((x) => x !== 1);
    // the spring that holds the exploded view firms up round the stretches where a field plays, and lets go between
    const on = new Float32Array(N); let any = false;
    for (const k of FIELDS) { const a = this.fieldS[k]; for (let i = 0; i < N; i++) { a[i] = clamp(a[i], -4, 4); if (Math.abs(a[i]) > 1e-3) { on[i] = 1; any = true; } } }
    this.fielded = any; const g = clamp(Fs.grip ?? 1, 0, 1);
    this.grip = any ? smooth(on, 61).map((x) => clamp(x * 4, 0, 1) * g) : on;
  }

  // The lifecycle the analysis itself proposes: one build-up, one blast, one reassembly, on its phases.
  stockEvents() {
    const P = this.phases, out = [];
    for (const [k, type] of [['T_LATCH', 'latch'], ['T_SOCK', 'sock'], ['T_BOOM', 'blast'], ['T_RE', 'reassemble']]) if (typeof P[k] === 'number') out.push({ at: P[k], type });
    return out;
  }

  // --- time anchors -----------------------------------------------------------------------------
  // seconds (12.5, "12.5", "1:02.5"), a phase of the analysis ("T_BOOM"), a marker of the script, "start", "end",
  // a bar or a beat of the grid counted from 0 ("bar:8", "beat:32", fractions allowed), a section ("section:drop",
  // "section:drop:1" for its second occurrence, "section:3" by position), each optionally followed by an offset in
  // seconds, beats or bars, or by several ("T_BOOM - 1.5", "bar:16 + 2b", "end - 1bar", "drop2 + 2bar - 0.3").
  time(a, where = 'time') {
    if (typeof a === 'number' && Number.isFinite(a)) return a;
    const m = typeof a === 'string' && /^\s*(.+?)((?:\s*[+-]\s*\d[\d.]*\s*[a-z]*)*)\s*$/i.exec(a);
    if (!m) throw new Error(`${where}: cannot read ${JSON.stringify(a)} as a time`);
    let t = this.anchor(m[1], where);
    for (const o of m[2].matchAll(/([+-])\s*(\d[\d.]*\s*[a-z]*)/gi)) t += (o[1] === '-' ? -1 : 1) * this.span(o[2], where);
    return t;
  }
  span(s, where = 'span') {
    if (typeof s === 'number') return s;
    const m = /^\s*(\d[\d.]*)\s*(s|sec|b|beat|beats|bar|bars)?\s*$/i.exec(String(s));
    if (!m) throw new Error(`${where}: cannot read ${JSON.stringify(s)} as a length of time (seconds, "2b" for beats, "1bar")`);
    const u = (m[2] || 's').toLowerCase(), beat = 60 / this.bpm;
    return +m[1] * (u[0] === 's' ? 1 : u.startsWith('bar') ? beat * 4 : beat);
  }
  anchor(s, where) {
    const beat = 60 / this.bpm, on = (list, x, step) => {
      if (!list.length) return x * step;
      const n = list.length - 1; if (x <= 0) return list[0] + x * step; if (x >= n) return list[n] + (x - n) * step;
      const i = Math.floor(x); return lerp(list[i], list[i + 1], x - i);
    };
    let m;
    if ((m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(s))) return +m[1] * 60 + +m[2];
    if (/^\d+(\.\d+)?$/.test(s)) return +s;
    if (s in this.markers) return this.markers[s];
    if (typeof this.phases[s] === 'number') return this.phases[s];
    if (s === 'start') return 0;
    if (s === 'end') return this.duration;
    if ((m = /^bar:(\d+(?:\.\d+)?)$/i.exec(s))) return on(this.downbeats, +m[1], beat * 4);
    if ((m = /^beat:(\d+(?:\.\d+)?)$/i.exec(s))) return on(this.beats, +m[1], beat);
    if ((m = /^section:([a-z_]+|\d+)(?::(\d+))?$/i.exec(s))) {
      const hit = /^\d+$/.test(m[1]) ? this.sections[+m[1]] : this.sections.filter((x) => x.label === m[1])[+(m[2] || 0)];
      if (hit) return hit.start;
    }
    throw new Error(`${where}: "${s}" names no time in this song (seconds, m:ss, a phase such as T_BOOM, a marker, bar:N, beat:N, section:label, start, end)`);
  }

  // --- signals: any array of the analysis, at the engine's frame rate ------------------------------
  // "curves.vocals", "tag_curves.vocal", "channels.kick" (what the bus is fed), "track.kick" (the engine track's)
  has(name) { try { return !!this.raw(name); } catch { return false; } }
  raw(name) {
    const [kind, key] = String(name).split('.'), A = this.audio, T = this.track, fps = (A && A.meta && A.meta.fps) || FPS;
    if (kind === 'curves' && A && A.curves && A.curves[key]) return { a: A.curves[key], fps };
    if (kind === 'tag_curves' && A && A.tag_curves && A.tag_curves[key]) return { a: A.tag_curves[key], fps };
    if (kind === 'channels' && this.ch && this.ch[key]) return { a: this.ch[key], fps: FPS };
    if (kind === 'hit_chart' && A && A.hit_chart && Array.isArray(A.hit_chart[key])) return { a: this.lane(key), fps: FPS };
    if ((kind === 'track' || kind === 'curves') && T && T.frames && T.frames.length && typeof T.frames[0][key] === 'number') return { a: T.frames.map((f) => f[key]), fps: T.fps || FPS };
    return null;
  }
  // the hits of one lane of the analysis's chart
  chart(lane, where) {
    const hc = this.audio && this.audio.hit_chart;
    if (!hc) throw new Error(`${where}: this analysis has no hit_chart (encode the song again with dryer-audio-encoder 2.1 or later)`);
    if (!Array.isArray(hc[lane])) throw new Error(`${where}: the hit chart has no lane "${lane}" (${Object.keys(hc).join(', ')})`);
    return hc[lane];
  }
  // ...and the lane as a curve: each hit at its velocity on the frame it falls in, dying away over 80 ms, so a lane
  // can feed a track's "mod" or a field's strength as well as trigger a rule
  lane(key) {
    let o = this.chartSignals.get(key); if (o) return o;
    o = new Float32Array(this.frames);
    for (const h of this.audio.hit_chart[key]) this.pulse(h.t, 0, 0, 0.08, (i, e) => { o[i] = Math.max(o[i], h.vel * e); });
    this.chartSignals.set(key, o); return o;
  }
  signal(name) {
    let o = this.signals.get(name); if (o) return o;
    const r = this.raw(name), N = this.frames; o = new Float32Array(N);
    if (r) { const k = r.fps / FPS, n = r.a.length; for (let i = 0; i < N; i++) o[i] = +r.a[Math.min(n - 1, Math.floor(i * k + 1e-6))] || 0; }
    else this.warnings.push(`"${name}" is not in the analysis; it reads as silence`);
    this.signals.set(name, o); return o;
  }

  // --- rules: when does a trigger fire? ------------------------------------------------------------
  fires(rule, where) {
    const g = rule.trigger || {}, src = g.source, N = this.frames;
    const [t0, t1] = rule.range ? [this.time(rule.range[0], where + '.range[0]'), this.time(rule.range[1], where + '.range[1]')] : [0, this.duration];
    let out = [];
    if (src === 'novelty_events') {
      const labels = g.labels || (g.label ? [g.label] : null);
      for (const e of (this.audio && this.audio.novelty_events) || []) {
        if (labels && !labels.includes(e.label)) continue;
        if (g.bands && !g.bands.includes(e.band)) continue;
        if (e.intensity < (g.min_intensity ?? 0) || (e.confidence ?? 1) < (g.min_confidence ?? 0)) continue;
        out.push({ t: e.t, intensity: e.intensity });
      }
    } else if (typeof src === 'string' && src.startsWith('hit_chart.')) {
      // every hit of the lane inside the range whose velocity passes; "every" and "offset" then count what the cooldown leaves
      const lo = g.min_vel ?? 0, hi = g.max_vel ?? 1, minDur = g.min_dur ?? 0;
      for (const h of this.chart(src.slice(10), where)) if (h.vel >= lo && h.vel <= hi && h.dur >= minDur) out.push({ t: h.t, intensity: h.vel, dur: h.dur });
    } else if (src === 'grid.beats' || src === 'grid.downbeats' || src === 'grid.8th' || src === 'grid.16th') {
      const div = src === 'grid.8th' ? 2 : src === 'grid.16th' ? 4 : 1, B = this.beats;
      const list = src === 'grid.downbeats' ? this.downbeats : div === 1 ? B : B.flatMap((t, i) => Array.from({ length: div }, (_, k) => t + ((i + 1 < B.length ? B[i + 1] - t : 60 / this.bpm) * k) / div)), every = Math.max(1, Math.round(g.every || 1)), off = Math.round(g.offset || 0);
      list.forEach((t, i) => { if ((((i - off) % every) + every) % every === 0) out.push({ t, intensity: 1 }); });
    } else if (typeof src === 'string' && this.has(src)) {
      const a = this.signal(src), thr = g.threshold ?? 0.5, hy = g.hysteresis ?? 0.05, edge = g.edge || 'rising', i0 = clamp(Math.ceil(t0 * FPS), 0, N - 1), i1 = clamp(Math.floor(t1 * FPS), 0, N - 1);
      // armed once the signal is clearly on the other side of the threshold, so a value hovering at it fires once
      let up = a[i0] < thr, down = a[i0] > thr;
      for (let i = i0 + 1; i <= i1; i++) {
        const v = a[i];
        if (v >= thr) { if (up && edge !== 'falling') { let pk = v; for (let j = i; j < Math.min(N, i + 6); j++) pk = Math.max(pk, a[j]); out.push({ t: i / FPS, intensity: pk }); } up = false; if (v > thr + hy) down = true; }
        if (v < thr) { if (down && edge !== 'rising') out.push({ t: i / FPS, intensity: 1 - v }); down = false; if (v < thr - hy) up = true; }
      }
    } else throw new Error(`${where}: trigger.source ${JSON.stringify(src)} is not in the analysis (curves.*, tag_curves.*, channels.*, hit_chart.<${LANES.join('|')}>, novelty_events, grid.beats, grid.downbeats, grid.8th, grid.16th)`);
    out = out.filter((f) => f.t >= t0 && f.t <= t1).sort((a, b) => a.t - b.t);
    if (g.when) { const w = this.signal(g.when.source), lo = g.when.min ?? -Infinity, hi = g.when.max ?? Infinity; out = out.filter((f) => { const v = w[clamp(Math.round(f.t * FPS), 0, N - 1)]; return v >= lo && v <= hi; }); }
    if (g.quantize) { const list = /bar|down/.test(g.quantize) ? this.downbeats : this.beats; if (list.length) out = out.map((f) => ({ ...f, t: list.reduce((b, x) => (Math.abs(x - f.t) < Math.abs(b - f.t) ? x : b), list[0]) })); }
    if (g.delay) out = out.map((f) => ({ ...f, t: f.t + this.span(g.delay, where + '.trigger.delay') }));
    const cool = g.cooldown ? this.span(g.cooldown, where + '.trigger.cooldown') : 0, kept = []; let last = -Infinity;
    for (const f of out) if (f.t - last >= cool - 1e-9) { kept.push(f); last = f.t; }
    if (typeof src === 'string' && src.startsWith('hit_chart.') && (g.every > 1 || g.offset)) {
      const every = Math.max(1, Math.round(g.every || 1)), off = Math.round(g.offset || 0), all = kept.splice(0);
      all.forEach((f, i) => { if ((((i - off) % every) + every) % every === 0) kept.push(f); });
    }
    return g.max > 0 ? kept.slice(0, g.max) : kept;
  }

  // --- keyframed, oscillating and audio-modulated tracks ---------------------------------------------
  // spec: a number, a list of keys, or { keys: [{ t, v, ease }], lfo: [{ range, period, min, max, phase, fade }],
  //       mod: [{ source, amount, range, fade }] }. A key's ease shapes the move that arrives at it.
  curve(spec, def, where, lo, hi, base = null) {
    const N = this.frames, o = base || new Float32Array(N).fill(def);
    if (spec === undefined || spec === null) return o;
    if (typeof spec === 'number') return o.fill(clamp(spec, lo, hi));
    const keys = (Array.isArray(spec) ? spec : spec.keys || []).map((k, i) => ({ t: this.time(k.t ?? k.at, `${where}.keys[${i}].t`), v: +k.v, e: ease(k.ease || 'smooth') })).sort((a, b) => a.t - b.t);
    for (const k of keys) if (!Number.isFinite(k.v)) throw new Error(`${where}: every key needs a numeric "v"`);
    // "interp": "log" moves between keys by ratio, not by difference: a density that halves and halves again at an even
    // pace, where a straight line from fine to coarse crawls at first and snaps at the end
    const logI = !Array.isArray(spec) && spec.interp === 'log' && keys.every((k) => k.v > 0), mixv = logI ? (a, b, u) => Math.exp(lerp(Math.log(a), Math.log(b), u)) : lerp;
    if (keys.length) for (let i = 0, j = 0; i < N; i++) {
      const t = i / FPS; while (j < keys.length - 1 && t >= keys[j + 1].t) j++;
      const a = keys[j], b = keys[j + 1];
      o[i] = t <= a.t || !b ? a.v : mixv(a.v, b.v, b.e(clamp((t - a.t) / Math.max(1e-9, b.t - a.t), 0, 1)));
    }
    const window = (r, fade, w) => { const a = r ? this.time(r[0], w) : 0, b = r ? this.time(r[1], w) : this.duration, f = Math.max(1e-6, fade ?? 0.5); return (t) => sm(a, a + f, t) * (1 - sm(b - f, b, t)) * (t >= a && t <= b ? 1 : 0); };
    (Array.isArray(spec) ? [] : [].concat(spec.lfo || [])).forEach((l, n) => {
      const w = `${where}.lfo[${n}]`, win = window(l.range, l.fade, w), per = this.span(l.period ?? '2bar', w + '.period'), a = l.range ? this.time(l.range[0], w) : 0, ph = (l.phase || 0) * TAU;
      for (let i = 0; i < N; i++) { const t = i / FPS, g = win(t); if (g > 0) o[i] = lerp(o[i], lerp(l.min ?? 0.4, l.max ?? 1, 0.5 - 0.5 * Math.cos((TAU * (t - a)) / per + ph)), g); }
    });
    (Array.isArray(spec) ? [] : [].concat(spec.mod || [])).forEach((m, n) => {
      const w = `${where}.mod[${n}]`, win = window(m.range, m.fade ?? 0.2, w), a = this.signal(m.source);
      for (let i = 0; i < N; i++) { const g = win(i / FPS); if (g > 0) o[i] += g * (m.amount ?? 0) * a[i]; }
    });
    for (let i = 0; i < N; i++) o[i] = clamp(o[i], lo, hi);
    return o;
  }
  // attack / hold / release envelope of one dip or pulse, handed to fn(frame, 0..1)
  envelope(p, fn) {
    const a = Math.max(0, +p.attack || 0), h = Math.max(0, +p.hold || 0), r = Math.max(0, +p.release || 0), i0 = Math.round(p.t * FPS), n = Math.ceil((a + h + r) * FPS);
    for (let i = Math.max(0, i0); i <= i0 + n && i < this.frames; i++) {
      const x = i / FPS - p.t, e = x < a ? EASE.out(x / a) : x <= a + h ? 1 : r > 0 ? 1 - EASE.smooth(clamp((x - a - h) / r, 0, 1)) : 0;
      if (e > 0) fn(i, e);
    }
  }

  // --- the channels -----------------------------------------------------------------------------------
  cycleAt(t) { const c = this.cycles; let i = c.length - 1; while (i > 0 && t < c[i].arm) i--; return c[i]; }
  // Wear, cycle by cycle: slow up to the cycle's failure point, accelerating to exactly 1 at its blast, held while
  // the machine is apart, let go as it is reassembled, and back to nothing when it is whole again.
  autoStress() {
    const o = new Float32Array(this.frames);
    for (let i = 0; i < this.frames; i++) {
      const t = i / FPS, c = this.cycleAt(t);
      if (c.boom === null) o[i] = 0.18 * sm(c.run, c.run + 8, t);
      else if (c.formed && t < c.boom) o[i] = 0.22 * sm(c.run, c.boom, t);   // taken apart on purpose: it was never failing
      else if (t < c.boom) o[i] = t < c.run ? 0 : 0.2 * sm(c.run, c.fail, t) + 0.8 * Math.pow(sm(c.fail, c.boom, t), 1.5);
      else o[i] = c.re === null ? 1 : 1 - sm(c.re + 0.5, c.re + 3, t);
    }
    return o;
  }
  // The engine's nine channels mean specific things to the dryer, so the curves are shaped to its story, as the
  // encoder's engine track shapes them, but for whichever cycle the song is in: kicks and sparks grow with wear,
  // the drum never stops once running, the freed drum coasts on the bass and stops for reassembly.
  buildChannels(stress) {
    const N = this.frames, S = this.script.channels || {}, out = {};
    const get = (k) => (this.has('curves.' + k) ? this.signal('curves.' + k) : null), zero = new Float32Array(N);
    const kt = get('kick_transient') || get('kick') || zero, st = get('snare_transient') || get('snare') || zero, pt = get('perc_transient') || get('other_perc') || zero;
    const bass = smooth(get('bass') || zero, 24), harm = get('other_harm') || zero, air = get('air') || zero, bright = get('brightness'), pn = get('pitch_norm') || get('vocals');
    const conf = get('pitch_confidence'), voiced = conf ? smooth(conf.map((x) => (x > 0.05 ? 1 : 0)), 30) : null, fromTrack = !this.audio && this.track;
    for (const k of CHANNELS) out[k] = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const t = (i + 0.5) / FPS, c = this.cycleAt(t), pre = c.boom === null || t < c.boom, s = stress[i], wear = 0.3 + 0.7 * s;
      out.stress[i] = s;
      if (fromTrack) { for (const k of CHANNELS) if (k !== 'stress') out[k][i] = this.signal('track.' + k)[i]; continue; }
      const running = c.index === 0 ? sm(0.3 * c.run, Math.max(c.run, 1e-3), t) : 1;
      out.kick[i] = kt[i] * (pre ? wear : 0.6);
      out.snare[i] = pre ? st[i] * s : 0;
      out.bass[i] = pre ? Math.max(running * (0.35 + 0.65 * bass[i]), IDLE_BASS) : (0.1 + 0.9 * bass[i]) * (c.re === null ? 1 : 1 - sm(c.re, c.re + 1.5, t));
      out.vocals[i] = pn ? 0.5 + (pn[i] - 0.5) * (voiced ? clamp(voiced[i] * 1.5, 0, 1) : 1) : 0.5;
      out.other_perc[i] = pt[i] * wear;
      out.other_harm[i] = harm[i];
      out.air[i] = air[i] * (pre ? sm(0.25, 0.75, s) : 1);
      out.brightness[i] = bright ? bright[i] : 0.5;
    }
    // a script can feed any channel from any signal instead: { "kick": { "source": "curves.kick", "gain": 1, "bias": 0 } }
    for (const k in S) {
      if (!CHANNELS.includes(k)) { this.warnings.push(`channels.${k} is not one of the engine's channels (${CHANNELS.join(', ')})`); continue; }
      const m = typeof S[k] === 'string' ? { source: S[k] } : S[k], a = this.signal(m.source);
      for (let i = 0; i < N; i++) out[k][i] = a[i] * (m.gain ?? 1) + (m.bias ?? 0);
    }
    for (const k of CHANNELS) for (let i = 0; i < N; i++) out[k][i] = clamp(Number.isFinite(out[k][i]) ? out[k][i] : 0, 0, 1);
    return out;
  }

  // ------------------------------------------------------------------------------------------ driver
  // The phase timestamps are moved to the current cycle on every frame; the ones the page started with are put
  // back by restore(), which the page calls when the show is unloaded.
  reset() { if (!this.saved) this.saved = { ...TL }; }
  restore() { if (this.saved) Object.assign(TL, this.saved); this.saved = null; }
  timeScale(frame) { return this.ts[clamp(frame, 0, this.frames - 1)]; }
  gravity(frame) { return this.grav[clamp(frame, 0, this.frames - 1)]; }
  // the callouts at time t for the labels-only HUD: { age, fade, only }, or null outside every window
  callouts(t) {
    for (const w of this.labelWindows) if (t >= w.a && t <= w.b) return { age: t - w.a, fade: Math.min(1, (w.b - t) / w.fade), only: w.only };
    return null;
  }
  // the force fields for a frame, as BlastController.update takes them, or null while none plays
  fields(frame) {
    if (!this.fielded) return null;
    const i = clamp(frame, 0, this.frames - 1), S = this.fieldS, C = this.fieldCfg, r = S.radial_pulse[i], s = S.orbital_swirl[i], w = S.vertical_wave[i], g = this.grip[i];
    if (!(g > 0) && !r && !s && !w) return null;
    return { grip: g, radial: { ...C.radial_pulse, s: r }, swirl: { ...C.orbital_swirl, s }, wave: { ...C.vertical_wave, s: w } };
  }
  sample(t, frame, bus) {
    const i = clamp(frame, 0, this.frames - 1), v = {};
    Object.assign(TL, this.cycleAt(t).TL);
    for (const e of this.byFrame.get(frame) || []) {
      if (e.type === 'fault') bus.pushFault(e.label ?? 'OPERATOR ALARM');
      else if (e.type === 'spark') bus.triggerSpark(e.n > 0 ? Math.round(e.n) : Math.round(8 + 16 * (e.intensity ?? 0.5)));
      else if (e.type === 'screw') bus.popScrew();
      else if (e.type === 'latch') bus.breakLatch();
      else if (e.type === 'sock') bus.ejectSock();
      else if (e.type === 'blast') { if (e.free || e.springDelay > 0 || e.contain) bus.fire('blast', { free: !!e.free, springDelay: +e.springDelay || 0, contain: e.contain || null }); else bus.triggerBlast(); }
      else if (e.type === 'reassemble') bus.reassemble();
      else bus.fire(e.type, e);                              // form, drop, rearm
    }
    for (const k of CHANNELS) v[k] = this.ch[k][i];
    return v;
  }

  // --------------------------------------------------------------------------------- per-frame reads
  at(a, t) { return a ? a[clamp(Math.floor(t * FPS + 1e-6), 0, this.frames - 1)] : 0; }
  density(t) { return this.at(this.dens, t); }
  // { gain, fill, glitch, shake } to add to the picture and the HUD at time t
  //   and the shader looks: contrast, gamma, pivot, invert (0..1), tear (0..1), tint ([r, g, b]) and tintAmount
  look(t) {
    const m = this.mods, f = this.fx;
    return { gain: this.at(m.gain, t) + this.at(m.bloom, t), fill: this.at(m.fill, t), glitch: this.at(m.glitch, t), shake: this.at(m.shake, t),
      contrast: this.at(f.contrast, t), gamma: this.at(f.gamma, t), pivot: this.pivot, invert: this.at(f.invert, t), tear: this.at(f.glitch, t), tint: this.tintAt(t), tintAmount: this.at(f.tintAmount, t), fade: this.at(f.fade, t) };
  }
  tintAt(t) {
    if (this.tintOver) { const i = clamp(Math.floor(t * FPS + 1e-6), 0, this.frames - 1) * 4; if (this.tintOver[i + 3] > 0) return [this.tintOver[i], this.tintOver[i + 1], this.tintOver[i + 2]]; }
    const K = this.tints; let j = 0; while (j < K.length - 1 && t >= K[j + 1].t) j++;
    const a = K[j], b = K[j + 1]; if (!b || t <= a.t) return a.c;
    const u = clamp((t - a.t) / Math.max(1e-9, b.t - a.t), 0, 1); return [0, 1, 2].map((i) => lerp(a.c[i], b.c[i], u));
  }
  // the light rig at time t, as renderer/LightRig.js takes it
  lights(t) {
    const T = this.lt, c = this.coreCfg;
    return { key: this.keyStock ? { dir: KEY_DIR, intensity: this.at(T.key, t) } : { azimuth: this.at(T.az, t), elevation: this.at(T.el, t), intensity: this.at(T.key, t) },
      ambient: this.at(T.ambient, t), rim: { ...this.rimCfg, intensity: this.at(T.rim, t) }, core: c ? { ...c, intensity: this.at(T.core, t) } : { intensity: 0 }, strobe: { ...this.strobeCfg, intensity: this.at(T.strobe, t) } };
  }
  // how brightly a part glows at time t (0..1)
  glowOf(name, t) { const a = this.glow.get(name); return a ? this.at(a, t) : 0; }

  // --- camera -------------------------------------------------------------------------------------
  preset(name, rig) {
    if (name === 'asm' || name === 'exp' || name === 'home') return rig.stock(name);
    const p = PRESETS[name]; if (!p) { this.warnings.push(`unknown camera preset "${name}" (${['asm', 'exp', 'home', ...Object.keys(PRESETS)].join(', ')})`); return rig.stock('asm'); }
    return { tg: p.tg.slice(), D: rig.dist(p.fit), yaw: p.yaw, pitch: p.pitch, k: p.k, follow: p.follow || null, slab: p.slab || 0 };
  }
  // A pose is a preset name, "auto" (the engine's own lifecycle camera), or { preset?, tg?, D?, fit?, zoom?, yaw?,
  // pitch?, k?, fov?, roll?, follow?, slab?, frame?, fill?, margin?, trackPart? }. What is left out is taken from
  // `base`; a number written as a signed string ("+0.6") is added to it. `fov` scales the field of view, `roll` tilts
  // the camera, `slab` cuts away the foreground.
  //
  //   frame      a subject the camera holds whole, whatever the shape of the picture: "machine", "exploded", "debris"
  //              (every loose part, live), a part or a list of parts, { box: [lo, hi] } or { sphere: [x, y, z, r] }.
  //              The target and the distance are then worked out each frame from the heading, the lens and the
  //              subject, against the picture's width and its height, with `margin` (0.1) left clear at every edge.
  //              `fill` (1) is how much of that safe picture the subject takes: 0.7 stands a little further back.
  //   trackPart  a part ("drum", "motor", "burner", "blower", "sock", any part name) the camera rides on: it looks at
  //              where the part is, eased by a critically damped spring, from the distance that holds a sphere of
  //              radius `fit` (the part's own size unless given) in the safe picture.
  //   follow     the older, unsmoothed form: keeps a part in the middle of the picture at the pose's own distance.
  pose(spec, base, rig) {
    if (spec === 'auto') return { auto: true };
    const b = base && !base.auto ? base : rig.stock('asm');
    if (typeof spec === 'string') return this.preset(spec, rig);
    const p = spec.preset ? this.preset(spec.preset, rig) : { tg: b.tg.slice(), D: b.D, yaw: b.yaw, pitch: b.pitch, k: b.k, follow: b.follow || null, slab: b.slab || 0, frame: b.frame ?? null, fill: b.fill ?? 1, margin: b.margin, track: b.track || null, R: b.R };
    if (!spec.preset) { if (b.fov !== undefined) p.fov = b.fov; if (b.roll !== undefined) p.roll = b.roll; }
    const num = (v, cur) => (typeof v === 'string' && /^[+-]/.test(v.trim()) ? cur + +v : +v);
    if (Array.isArray(spec.tg)) { p.tg = spec.tg.map((v, i) => num(v, p.tg[i])); p.follow = p.frame = p.track = null; }
    if (spec.follow !== undefined) { if (spec.follow !== null && !groupParts(spec.follow)) throw new Error(`camera: follow: "${spec.follow}" is not a part`); p.follow = spec.follow; p.frame = p.track = null; }
    for (const k of ['fov', 'roll', 'slab']) if (spec[k] !== undefined) { p[k] = num(spec[k], p[k] ?? (k === 'fov' ? 1 : 0)); if (!Number.isFinite(p[k])) throw new Error(`camera: ${JSON.stringify(spec)} does not give a finite ${k}`); }
    for (const k of ['yaw', 'pitch', 'k']) if (spec[k] !== undefined) p[k] = num(spec[k], p[k]);
    if ((spec.frame !== undefined || spec.trackPart !== undefined) && spec.slab === undefined) p.slab = 0;   // a cut-away belongs to the shot that asked for it
    if (spec.margin !== undefined) p.margin = clamp(+spec.margin, 0, 0.4);
    if (spec.frame !== undefined) {
      const f = spec.frame, named = typeof f === 'string' || Array.isArray(f);
      if (f !== null && named && !['machine', 'exploded', 'debris'].includes(f) && !groupParts([].concat(f).map(partAlias))) throw new Error(`camera: frame: ${JSON.stringify(f)} is not "machine", "exploded", "debris", a part or a group`);
      p.frame = f; p.follow = p.track = null; p.fill = 1; p.k = spec.k ?? 0;
      if (f === 'debris' && rig.tracker) rig.tracker.useCloud = true;
    }
    if (spec.trackPart !== undefined) {
      const n = spec.trackPart === null ? null : partAlias(spec.trackPart), part = n && rig.machine ? rig.machine.byName[n] : null;
      if (n && !partNames(n)) throw new Error(`camera: trackPart: "${spec.trackPart}" is not a part (drum, motor, burner, blower, sock, ...)`);
      p.track = n; p.follow = p.frame = null; p.k = spec.k ?? 0;
      if (n) { p.R = spec.fit !== undefined ? +spec.fit : (part ? part.rad : 5) * 1.5 + 2; p.D = rig.distSphere(p.R, p.fov ?? 1, p.margin ?? this.margin); if (rig.tracker && part) rig.tracker.watch(n); }
    } else if (spec.fit !== undefined) p.D = rig.dist(+spec.fit);
    if (spec.fill !== undefined) p.fill = clamp(+spec.fill, 0.05, 4);
    if (spec.D !== undefined) p.D = num(spec.D, p.D);
    if (spec.zoom !== undefined) { if (p.frame) p.fill *= Math.max(1e-3, +spec.zoom); else p.D /= Math.max(1e-3, +spec.zoom); }
    for (const k of ['D', 'yaw', 'pitch', 'k', ...[0, 1, 2].map((i) => 'tg' + i)]) { const v = k.startsWith('tg') ? p.tg[+k[2]] : p[k]; if (!Number.isFinite(v)) throw new Error(`camera: ${JSON.stringify(spec)} does not give a finite ${k}`); }
    return p;
  }
  // Where a pose is looking and from how far, this frame: { tg, D }. A framed subject is fitted, a tracked part is
  // found where the tracker has it, a followed one where it is. While poses are being resolved there is no "this
  // frame", and the machine as it stands when whole stands in.
  settle(p, rig, yaw = p.yaw, pitch = p.pitch, fov = p.fov ?? 1) {
    const still = !!this.resolving;
    if (p.frame) { const f = rig.frameOf(rig.subject(p.frame, yaw, still), yaw, pitch, fov, p.margin ?? this.margin); return { tg: f.tg, D: f.D / (p.fill || 1) }; }
    if (p.track) { const part = rig.machine && rig.machine.byName[p.track], w = !still && rig.tracker ? rig.tracker.at(p.track) : part ? rig.homeOf(part) : null; return { tg: (w || p.tg).slice(), D: p.D }; }
    const w = p.follow && !still && rig.locate ? rig.locate(p.follow) : null;
    return { tg: w || p.tg, D: p.D };
  }
  // what a pose must not let out of the picture, as a subject for the rig, or null
  held(p, rig, yaw) {
    if (p.frame) return rig.subject(p.frame, yaw, !!this.resolving);
    if (p.track && rig.tracker && !this.resolving) { const c = rig.tracker.at(p.track); return c ? { pts: [], spheres: [{ c, r: p.R * 0.8 }] } : null; }
    return null;
  }
  mix(a, b, u, t, rig, bus) {
    const A = a.auto ? rig.directed(t, bus || NEUTRAL) : a, B = b.auto ? rig.directed(t, bus || NEUTRAL) : b;
    // a pose that has arrived keeps what it frames, tracks or follows (camera() settles it each frame); on the way
    // there the move runs between where the two poses are looking now
    if (u >= 1) return { tg: B.tg.slice(), D: B.D, yaw: B.yaw, pitch: B.pitch, k: B.k, fov: B.fov ?? 1, roll: B.roll ?? 0, slab: B.slab || 0, follow: B.follow || null, frame: B.frame ?? null, fill: B.fill ?? 1, margin: B.margin, track: B.track || null, R: B.R };
    const sa = this.settle(A, rig), sb = this.settle(B, rig), wholeA = A.frame === 'machine' || A.frame === 'debris', wholeB = B.frame === 'machine' || B.frame === 'debris';
    const same = A.frame && B.frame && JSON.stringify(A.frame) === JSON.stringify(B.frame);
    return { tg: [0, 1, 2].map((i) => lerp(sa.tg[i], sb.tg[i], u)), D: Math.exp(lerp(Math.log(sa.D), Math.log(sb.D), u)), yaw: lerp(A.yaw, B.yaw, u), pitch: lerp(A.pitch, B.pitch, u), k: lerp(A.k, B.k, u),
      fov: Math.exp(lerp(Math.log(A.fov ?? 1), Math.log(B.fov ?? 1), u)), roll: lerp(A.roll ?? 0, B.roll ?? 0, u), slab: lerp(A.slab || 0, B.slab || 0, u), follow: null,
      // a move between two framings of one subject keeps that subject whole all the way
      guard: same ? B.frame : wholeA && wholeB ? 'debris' : null, margin: Math.min(A.margin ?? this.margin, B.margin ?? this.margin) };
  }
  target(p, rig) { return this.settle(p, rig).tg; }
  cue(i, t, rig, bus) {
    const c = this.cues[i], r = this.poses[i], u = c.end > c.start ? c.ease(clamp((t - c.start) / (c.end - c.start), 0, 1)) : 1;
    const p = this.mix(r.from, r.to, u, t, rig, bus); p.yaw += c.orbit * (t - c.start);
    return p;
  }
  cueAt(t) { let i = -1; while (i + 1 < this.cues.length && this.cues[i + 1].start <= t) i++; return i; }
  scripted(t, rig, bus) { const i = this.cueAt(t); return i < 0 ? null : this.cue(i, t, rig, bus); }
  // Poses depend on the picture's proportions (a preset is a framing, not a distance), so they are resolved against
  // the rig, once per grid. A cue may carry "portrait": { ... } and "landscape": { ... }: keys laid over its poses
  // when the picture is that way up.
  resolve(rig) {
    this.poses = []; this.posesFor = rig.grid; this.resolving = true;
    const over = (spec, o) => (!o || spec === undefined || spec === 'auto' ? spec : typeof spec === 'string' ? { preset: spec, ...o } : { ...spec, ...o });
    this.cues.forEach((c, i) => {
      const prev = i ? (this.poses[i - 1].to.auto ? { auto: true } : this.cue(i - 1, c.start, rig, null)) : { auto: true }, o = rig.portrait ? c.portrait : c.landscape;
      const from = c.from !== undefined ? this.pose(over(c.from, o), prev, rig) : prev;
      const to = this.pose(over(c.to, o), from, rig);
      // an absolute heading is reached the short way round; only a relative one ("+6.2832") asks for whole turns
      if (!from.auto && !to.auto && !(c.to && typeof c.to === 'object' && typeof c.to.yaw === 'string')) to.yaw = from.yaw + (to.yaw - from.yaw) - TAU * Math.round((to.yaw - from.yaw) / TAU);
      this.poses.push({ from, to });
    });
    for (const c of this.cuts) { const base = this.scripted(c.start, rig, null) || rig.stock('asm'); c.pose = this.pose(c.to, base, rig); if (c.pose.auto) c.pose = base; }
    this.resolving = false;
  }
  // The camera at time t: { tg, D, yaw, pitch, k }, or null when the script has no camera of its own (the engine's
  // lifecycle camera then plays). A function of t and of where the tracked parts are, which is a function of t.
  camera(t, rig, bus) {
    if (!this.cues.length && !this.cuts.length && !this.kicks.length && !this.lensed) return null;
    if (this.posesFor !== rig.grid) this.resolve(rig);
    let p = this.scripted(t, rig, bus) || this.mix({ auto: true }, { auto: true }, 1, t, rig, bus), zoom = 1;
    for (let i = this.cuts.length - 1; i >= 0; i--) { const c = this.cuts[i]; if (c.start <= t) { if (t < c.end) { p = { ...c.pose, tg: c.pose.tg.slice() }; p.yaw += c.orbit * (t - c.start); } break; } }
    for (const k of this.kicks) {
      if (k.t > t) break; if (t >= k.until) continue;
      const u = EASE.out(clamp((t - k.t) / Math.max(1e-6, k.dur), 0, 1)) * (k.decay > 0 ? 1 - EASE.smooth(clamp((t - k.t - k.dur) / k.decay, 0, 1)) : 1), g = (k.scale_by_intensity ? k.intensity ?? 1 : 1) * u;
      p.yaw += k.sign * k.dyaw * g; p.pitch += k.dpitch * g; zoom *= Math.pow(k.zoom > 0 ? 1 / k.zoom : 1, g);
    }
    p.yaw += this.at(this.mods.sway, t);
    p.pitch = clamp(p.pitch, -1.45, 1.5);
    // the lens and the tilt: the pose's own, times the fov track and its kicks, plus the roll track and its kicks
    p.fov = clamp((p.fov ?? 1) * this.at(this.fx.fov, t), 0.3, 3); p.roll = (p.roll ?? 0) + this.at(this.fx.roll, t);
    if (p.frame || p.track || p.follow) { const f = this.settle(p, rig, p.yaw, p.pitch, p.fov); p.tg = f.tg.slice(); p.D = f.D; }
    p.D *= zoom * this.at(this.dolly, t);
    // whatever the kicks and the lens did, a framed subject stays whole
    const g = p.frame ? this.held(p, rig, p.yaw) : p.guard ? rig.subject(p.guard, p.yaw) : p.track ? this.held(p, rig, p.yaw) : null;
    if (g) p.D = Math.max(p.D, rig.needD(g, p.tg, p.yaw, p.pitch, p.fov, p.frame || p.guard ? p.margin ?? this.margin : 0.02));
    p.D = clamp(p.D, 12, 3000);
    return p;
  }
  // the part whose name a labelled shot shows ("label": true on a cue that tracks a part), once the camera is nearly there
  tagAt(t) { const i = this.cueAt(t); if (i < 0 || !this.poses) return null; const c = this.cues[i], to = this.poses[i].to; return c.label && to && to.track && (c.end <= c.start || t >= c.start + 0.6 * (c.end - c.start)) ? to.track : null; }
  // What the shot at time t is of, for an audit of the framing: { name, kind, sub } with sub a subject for the rig, exact
  // and live. A cue's own "subject" wins; then what its pose frames or tracks; then the whole dryer, part by part.
  // On a move between a detail and a wide shot the detail is the subject until the move is over.
  subjectAt(t, rig) {
    const i = this.cueAt(t); if (i < 0 || !this.poses) return { name: 'dryer', kind: 'whole', sub: rig.dryer() };
    const c = this.cues[i], r = this.poses[i], done = c.end <= c.start || t >= c.end;
    const of = (p) => (p && !p.auto ? (p.track ? p.track : p.follow ? p.follow : p.frame && !['machine', 'exploded', 'debris'].includes(p.frame) ? p.frame : null) : null);
    // travelling from one detail to another, the shot is of neither until it arrives
    if (!done && c.subject === undefined && of(r.to) && of(r.from) && JSON.stringify(of(r.to)) !== JSON.stringify(of(r.from))) return { name: `${of(r.from)} > ${of(r.to)}`, kind: 'transit', sub: rig.subject(of(r.to), 0), crop: true };
    const spec = c.subject ?? (done ? of(r.to) : of(r.to) ?? of(r.from));
    if (spec === undefined || spec === null || ['machine', 'exploded', 'debris', 'dryer'].includes(spec)) return { name: 'dryer', kind: 'whole', sub: rig.dryer(), crop: c.crop };
    return { name: typeof spec === 'string' ? spec : Array.isArray(spec) ? spec.join('+') : spec.sphere ? 'sphere' : 'box', kind: 'detail', sub: rig.subject(spec, 0), crop: c.crop };
  }
  // the cues as resolved for the rig's picture, for the cut sheet
  shots(rig) {
    if (this.posesFor !== rig.grid) this.resolve(rig);
    return this.cues.map((c, i) => { const r = this.poses[i], to = r.to, fr = r.from, moving = !to.auto && !fr.auto && c.end > c.start && (Math.abs(to.yaw - fr.yaw) > 1e-3 || Math.abs(to.pitch - fr.pitch) > 1e-3);
      return { start: c.start, end: c.end, note: c.note || null, mode: to.auto ? 'auto' : to.track ? 'trackPart:' + to.track : to.follow ? 'follow:' + to.follow : c.orbit || moving ? 'orbit' : c.end > c.start ? 'dolly' : 'fixed',
        frames: to.auto ? null : to.frame ? (typeof to.frame === 'string' ? to.frame : JSON.stringify(to.frame)) : null, orbit: c.orbit, override: !!(rig.portrait ? c.portrait : c.landscape) }; });
  }

  // what was compiled, for the page, the scripts and the curious
  summary() {
    const n = {}; for (const e of this.events) n[e.type] = (n[e.type] || 0) + 1;
    let tmin = 9; for (const v of this.ts) tmin = Math.min(tmin, v);
    return { title: this.script.title || null, duration: this.duration, frames: this.frames, bpm: this.bpm, phases: this.phases,
      cycles: this.cycles.map((c) => ({ arm: c.arm, boom: c.boom, reassemble: c.re, end: c.end })), booms: this.booms.slice(), events: n,
      rules: this.ruleReport, cameraCues: this.cues.length, cameraCuts: this.cuts.length, orbitKicks: this.kicks.length,
      timeScale: { min: tmin }, density: { min: this.minDensity, max: this.maxDensity }, warnings: this.warnings.slice(),
      // the hit chart the rules had to work with, and what was compiled for the lights, the looks, the parts and the fields
      hitChart: this.audio && this.audio.hit_chart ? Object.fromEntries(Object.entries(this.audio.hit_chart).map(([k, v]) => [k, v.length])) : null,
      pulses: { ...this.fxCount }, glowing: [...this.glow.keys()], fields: this.fielded, lensed: this.lensed,
      floor: { ...this.floor }, steps: this.stepWindows.map((w) => ({ ...w })), densityRate: this.densityRate() };
  }
  // the fastest the character density ever changes, in octaves (halvings or doublings) a second
  densityRate() { let m = 0; for (let i = 1; i < this.frames; i++) m = Math.max(m, Math.abs(Math.log2(this.dens[i] / this.dens[i - 1])) * FPS); return m; }
  // which cycle the song is in at time t, for the HUD: { act, acts, formed }
  act(t) { const c = this.cycleAt(t); return { act: c.index + 1, acts: this.cycles.length, formed: c.formed }; }
  // the moments worth a tick on the HUD's timeline
  marks() { return this.events.filter((e) => e.type === 'blast' || e.type === 'rearm' || e.type === 'form').map((e) => e.t); }
}

// centred moving average over n frames
function smooth(a, n) {
  const N = a.length, o = new Float32Array(N), h = Math.max(0, Math.floor(n / 2)); let s = 0, c = 0;
  for (let i = 0; i < Math.min(N, h); i++) { s += a[i]; c++; }
  for (let i = 0; i < N; i++) { if (i + h < N) { s += a[i + h]; c++; } if (i - h - 1 >= 0) { s -= a[i - h - 1]; c--; } o[i] = s / Math.max(1, c); }
  return o;
}
