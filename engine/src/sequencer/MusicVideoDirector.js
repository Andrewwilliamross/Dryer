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
//
// It is a SignalBus driver ({ reset, sample, timeScale }), so stepFrame(i) and seek(t) replay it like any other,
// and it keeps no state between frames: the camera, the density and the rest are looked up from the time alone.
// Rules ("on every rising edge of curves.vocals between 0:11 and 0:30, kick the orbit") are resolved against the
// analysis when the script is compiled, so what they do is fixed before the first frame is drawn.
//
// The schema is described in engine/README.md, and engine/public/demo/mv_script.json is a worked example.
import { TL, FPS } from '../core/timeline.js';
import { clamp, lerp, sm, TAU } from '../core/math.js';
import { CHANNELS } from './SignalBus.js';

const FAR = 1e6, LAB = 5.4, IDLE_BASS = 0.08;
const BUS_ACTIONS = ['blast', 'form', 'drop', 'reassemble', 'rearm', 'spark', 'screw', 'latch', 'sock', 'fault'];
const ACTIONS = [...BUS_ACTIONS, 'camera_cut', 'camera_orbit_kick', 'time_scale_dip', 'density_pulse'];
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
    const known = ['version', 'title', 'meta', 'duration', 'markers', 'events', 'camera', 'tracks', 'rules', 'channels', 'mods', 'phases', 'hud', 'lab_delay', '$schema', 'notes'];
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
    const ev = [], cuts = [], kicks = [], dips = [], pulses = [];
    const push = (t, type, data, where) => {
      if (!ACTIONS.includes(type)) throw new Error(`${where}: unknown action "${type}" (one of ${ACTIONS.join(', ')})`);
      if (!(t >= 0) || t > this.duration) { W(`${where}: ${type} at ${(+t).toFixed(2)} s is outside the song and was dropped`); return; }
      if (type === 'camera_cut') cuts.push({ t, ...data });
      else if (type === 'camera_orbit_kick') kicks.push({ t, dyaw: 0, dpitch: 0, zoom: 1, dur: 0.4, ...data });
      else if (type === 'time_scale_dip') dips.push({ t, to: 0.2, attack: 0.05, hold: 0.25, release: 0.5, ...data });
      else if (type === 'density_pulse') pulses.push({ t, attack: 0.03, hold: 0.05, release: 0.4, ...data });
      else {
        ev.push({ t, type, ...data });
        if (type === 'rearm' && data.reassemble > 0) ev.push({ t: Math.max(0, t - data.reassemble), type: 'reassemble' });   // springs first, then the snap
      }
      if (data.blast === true && type !== 'blast') ev.push({ t, type: 'blast' });
    };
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
    if (S.hud && !['full', 'minimal', undefined].includes(S.hud.telemetry)) W('hud.telemetry is "full" or "minimal"');

    // --- stress, then the nine channels
    const tr = S.tracks || {};
    for (const k in tr) if (!['timeScale', 'asciiDensity', 'stress'].includes(k)) W(`unknown track "${k}" (timeScale, asciiDensity, stress)`);
    // a stress track replaces the wear the cycles work out for themselves, unless it says "base": "auto", in which
    // case its keys, lfo and mod are laid over that wear (to push a build-up harder with the music, say)
    const stress = tr.stress ? this.curve(tr.stress, 0, 'tracks.stress', 0, 1, tr.stress.base === 'auto' ? this.autoStress() : null) : own && this.cycles.length === 1 && this.has('track.stress') ? this.signal('track.stress') : this.autoStress();
    this.ch = this.buildChannels(stress);
    this.signals.clear();   // "channels.*" was not answerable until now

    // --- time scale and character density
    this.ts = this.curve(tr.timeScale, 1, 'tracks.timeScale', 0, 4);
    for (const d of dips) this.envelope(d, (i, e) => { this.ts[i] *= lerp(1, clamp(+d.to, 0, 4), e); });
    for (let i = 0; i < N; i++) if (this.ts[i] < 1e-3) this.ts[i] = 0;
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

    // --- index the events by the frame they land on
    ev.sort((a, b) => a.t - b.t || (order[a.type] ?? 2) - (order[b.type] ?? 2));
    this.events = ev; this.byFrame = new Map();
    for (const e of ev) { e.frame = clamp(Math.round(e.t * FPS), 0, N - 1); const l = this.byFrame.get(e.frame); if (l) l.push(e); else this.byFrame.set(e.frame, [e]); }

    // --- camera: the scripted cues in order, the rules' cuts laid over them, the rules' kicks added on top
    this.cues = (S.camera || []).map((c, i) => {
      const where = `camera[${i}]`, start = this.time(c.start ?? c.at ?? 0, where + '.start'), end = c.end === undefined || c.cut ? start : this.time(c.end, where + '.end');
      if (end < start) throw new Error(`${where}: it ends (${end.toFixed(2)} s) before it starts (${start.toFixed(2)} s)`);
      if (c.to === undefined) throw new Error(`${where}: a camera cue needs a "to" (a preset name, a pose, or "auto")`);
      return { start, end, from: c.from, to: c.to, orbit: +c.orbitSpeed || 0, ease: ease(c.ease), where };
    }).sort((a, b) => a.start - b.start);
    const next = (t) => { const c = this.cues.find((x) => x.start > t + 1e-9); return c ? c.start : this.duration + 1; };
    this.cuts = cuts.sort((a, b) => a.t - b.t).map((c, i, all) => {
      const shots = Array.isArray(c.shots) && c.shots.length ? c.shots : [c.to ?? { yaw: '+1.1' }], until = Math.min(next(c.t), i + 1 < all.length ? all[i + 1].t : Infinity);
      const hold = c.hold !== undefined ? this.span(c.hold, 'camera_cut.hold') : 0;
      return { start: c.t, end: hold > 0 ? Math.min(c.t + hold, until) : until, to: shots[(c.index || 0) % shots.length], orbit: +c.orbitSpeed || 0 };
    });
    this.kicks = kicks.sort((a, b) => a.t - b.t).map((k) => ({ ...k, sign: k.alternate && (k.index || 0) % 2 ? -1 : 1, until: k.decay > 0 ? k.t + k.dur + k.decay : next(k.t) }));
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
    if ((kind === 'track' || kind === 'curves') && T && T.frames && T.frames.length && typeof T.frames[0][key] === 'number') return { a: T.frames.map((f) => f[key]), fps: T.fps || FPS };
    return null;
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
    } else if (src === 'grid.beats' || src === 'grid.downbeats') {
      const list = src === 'grid.beats' ? this.beats : this.downbeats, every = Math.max(1, Math.round(g.every || 1)), off = Math.round(g.offset || 0);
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
    } else throw new Error(`${where}: trigger.source ${JSON.stringify(src)} is not in the analysis (curves.*, tag_curves.*, channels.*, novelty_events, grid.beats, grid.downbeats)`);
    out = out.filter((f) => f.t >= t0 && f.t <= t1).sort((a, b) => a.t - b.t);
    if (g.when) { const w = this.signal(g.when.source), lo = g.when.min ?? -Infinity, hi = g.when.max ?? Infinity; out = out.filter((f) => { const v = w[clamp(Math.round(f.t * FPS), 0, N - 1)]; return v >= lo && v <= hi; }); }
    if (g.quantize) { const list = /bar|down/.test(g.quantize) ? this.downbeats : this.beats; if (list.length) out = out.map((f) => ({ ...f, t: list.reduce((b, x) => (Math.abs(x - f.t) < Math.abs(b - f.t) ? x : b), list[0]) })); }
    if (g.delay) out = out.map((f) => ({ ...f, t: f.t + this.span(g.delay, where + '.trigger.delay') }));
    const cool = g.cooldown ? this.span(g.cooldown, where + '.trigger.cooldown') : 0, kept = []; let last = -Infinity;
    for (const f of out) if (f.t - last >= cool - 1e-9) { kept.push(f); last = f.t; }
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
    if (keys.length) for (let i = 0, j = 0; i < N; i++) {
      const t = i / FPS; while (j < keys.length - 1 && t >= keys[j + 1].t) j++;
      const a = keys[j], b = keys[j + 1];
      o[i] = t <= a.t || !b ? a.v : lerp(a.v, b.v, b.e(clamp((t - a.t) / Math.max(1e-9, b.t - a.t), 0, 1)));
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
  sample(t, frame, bus) {
    const i = clamp(frame, 0, this.frames - 1), v = {};
    Object.assign(TL, this.cycleAt(t).TL);
    for (const e of this.byFrame.get(frame) || []) {
      if (e.type === 'fault') bus.pushFault(e.label ?? 'OPERATOR ALARM');
      else if (e.type === 'spark') bus.triggerSpark(e.n > 0 ? Math.round(e.n) : Math.round(8 + 16 * (e.intensity ?? 0.5)));
      else if (e.type === 'screw') bus.popScrew();
      else if (e.type === 'latch') bus.breakLatch();
      else if (e.type === 'sock') bus.ejectSock();
      else if (e.type === 'blast') bus.triggerBlast();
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
  look(t) { const m = this.mods; return { gain: this.at(m.gain, t) + this.at(m.bloom, t), fill: this.at(m.fill, t), glitch: this.at(m.glitch, t), shake: this.at(m.shake, t) }; }

  // --- camera -------------------------------------------------------------------------------------
  preset(name, rig) {
    if (name === 'asm' || name === 'exp' || name === 'home') return rig.stock(name);
    const p = PRESETS[name]; if (!p) { this.warnings.push(`unknown camera preset "${name}" (${['asm', 'exp', 'home', ...Object.keys(PRESETS)].join(', ')})`); return rig.stock('asm'); }
    return { tg: p.tg.slice(), D: rig.dist(p.fit), yaw: p.yaw, pitch: p.pitch, k: p.k };
  }
  // A pose is a preset name, "auto" (the engine's own lifecycle camera), or { preset?, tg?, D?, fit?, zoom?, yaw?,
  // pitch?, k? }. What is left out is taken from `base`; a number written as a signed string ("+0.6") is added to it.
  pose(spec, base, rig) {
    if (spec === 'auto') return { auto: true };
    const b = base && !base.auto ? base : rig.stock('asm');
    if (typeof spec === 'string') return this.preset(spec, rig);
    const p = spec.preset ? this.preset(spec.preset, rig) : { tg: b.tg.slice(), D: b.D, yaw: b.yaw, pitch: b.pitch, k: b.k };
    const num = (v, cur) => (typeof v === 'string' && /^[+-]/.test(v.trim()) ? cur + +v : +v);
    if (Array.isArray(spec.tg)) p.tg = spec.tg.map((v, i) => num(v, p.tg[i]));
    if (spec.fit !== undefined) p.D = rig.dist(+spec.fit);
    if (spec.D !== undefined) p.D = num(spec.D, p.D);
    if (spec.zoom !== undefined) p.D /= Math.max(1e-3, +spec.zoom);
    for (const k of ['yaw', 'pitch', 'k']) if (spec[k] !== undefined) p[k] = num(spec[k], p[k]);
    for (const k of ['D', 'yaw', 'pitch', 'k', ...[0, 1, 2].map((i) => 'tg' + i)]) { const v = k.startsWith('tg') ? p.tg[+k[2]] : p[k]; if (!Number.isFinite(v)) throw new Error(`camera: ${JSON.stringify(spec)} does not give a finite ${k}`); }
    return p;
  }
  mix(a, b, u, t, rig, bus) {
    const A = a.auto ? rig.directed(t, bus || NEUTRAL) : a, B = b.auto ? rig.directed(t, bus || NEUTRAL) : b;
    if (u >= 1) return { tg: B.tg.slice(), D: B.D, yaw: B.yaw, pitch: B.pitch, k: B.k };
    return { tg: [0, 1, 2].map((i) => lerp(A.tg[i], B.tg[i], u)), D: Math.exp(lerp(Math.log(A.D), Math.log(B.D), u)), yaw: lerp(A.yaw, B.yaw, u), pitch: lerp(A.pitch, B.pitch, u), k: lerp(A.k, B.k, u) };
  }
  cue(i, t, rig, bus) {
    const c = this.cues[i], r = this.poses[i], u = c.end > c.start ? c.ease(clamp((t - c.start) / (c.end - c.start), 0, 1)) : 1;
    const p = this.mix(r.from, r.to, u, t, rig, bus); p.yaw += c.orbit * (t - c.start);
    return p;
  }
  scripted(t, rig, bus) {
    let i = -1; while (i + 1 < this.cues.length && this.cues[i + 1].start <= t) i++;
    return i < 0 ? null : this.cue(i, t, rig, bus);
  }
  // Poses depend on the picture's proportions (a preset is a framing, not a distance), so they are resolved against
  // the rig, once per grid.
  resolve(rig) {
    this.poses = []; this.posesFor = rig.grid;
    this.cues.forEach((c, i) => {
      const prev = i ? (this.poses[i - 1].to.auto ? { auto: true } : this.cue(i - 1, c.start, rig, null)) : { auto: true };
      const from = c.from !== undefined ? this.pose(c.from, prev, rig) : prev;
      const to = this.pose(c.to, from, rig);
      // an absolute heading is reached the short way round; only a relative one ("+6.2832") asks for whole turns
      if (!from.auto && !to.auto && !(c.to && typeof c.to === 'object' && typeof c.to.yaw === 'string')) to.yaw = from.yaw + (to.yaw - from.yaw) - TAU * Math.round((to.yaw - from.yaw) / TAU);
      this.poses.push({ from, to });
    });
    for (const c of this.cuts) { const base = this.scripted(c.start, rig, null) || rig.stock('asm'); c.pose = this.pose(c.to, base, rig); if (c.pose.auto) c.pose = base; }
  }
  // The camera at time t: { tg, D, yaw, pitch, k }, or null when the script has no camera of its own (the engine's
  // lifecycle camera then plays). A function of t only.
  camera(t, rig, bus) {
    if (!this.cues.length && !this.cuts.length && !this.kicks.length) return null;
    if (this.posesFor !== rig.grid) this.resolve(rig);
    let p = this.scripted(t, rig, bus) || this.mix({ auto: true }, { auto: true }, 1, t, rig, bus);
    for (let i = this.cuts.length - 1; i >= 0; i--) { const c = this.cuts[i]; if (c.start <= t) { if (t < c.end) { p = { ...c.pose, tg: c.pose.tg.slice() }; p.yaw += c.orbit * (t - c.start); } break; } }
    for (const k of this.kicks) {
      if (k.t > t) break; if (t >= k.until) continue;
      const u = EASE.out(clamp((t - k.t) / Math.max(1e-6, k.dur), 0, 1)) * (k.decay > 0 ? 1 - EASE.smooth(clamp((t - k.t - k.dur) / k.decay, 0, 1)) : 1), g = (k.scale_by_intensity ? k.intensity ?? 1 : 1) * u;
      p.yaw += k.sign * k.dyaw * g; p.pitch += k.dpitch * g; p.D *= Math.pow(k.zoom > 0 ? 1 / k.zoom : 1, g);
    }
    p.yaw += this.at(this.mods.sway, t);
    p.pitch = clamp(p.pitch, -1.45, 1.5); p.D = clamp(p.D, 12, 3000);
    return p;
  }

  // what was compiled, for the page, the scripts and the curious
  summary() {
    const n = {}; for (const e of this.events) n[e.type] = (n[e.type] || 0) + 1;
    let tmin = 9; for (const v of this.ts) tmin = Math.min(tmin, v);
    return { title: this.script.title || null, duration: this.duration, frames: this.frames, bpm: this.bpm, phases: this.phases,
      cycles: this.cycles.map((c) => ({ arm: c.arm, boom: c.boom, reassemble: c.re, end: c.end })), booms: this.booms.slice(), events: n,
      rules: this.ruleReport, cameraCues: this.cues.length, cameraCuts: this.cuts.length, orbitKicks: this.kicks.length,
      timeScale: { min: tmin }, density: { min: this.minDensity, max: this.maxDensity }, warnings: this.warnings.slice() };
  }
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
