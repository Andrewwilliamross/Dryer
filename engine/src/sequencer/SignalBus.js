// The one control surface of the engine. Physics, effects, camera and HUD read nothing but this.
//
//   continuous channels (0..1)      what they move
//   kick                            chassis hop, camera shake, drum torque
//   snare, other_perc               sparks, HUD glitch, chance of a screw popping
//   bass                            drum and motor speed, panel rattle
//   vocals, other_harm, air         smoke emission, camera sway, contrast
//   brightness                      overall picture gain (0.5 is neutral)
//   stress                          wear: how loose the cabinet is, how hot, how close to failure
//   phase                           0..5, index into the lifecycle (read-only convenience)
//
//   discrete triggers               triggerSpark(n) popScrew() triggerBlast() pushFault(label)
//                                   breakLatch() ejectSock() reassemble()
//                                   fire('form') fire('drop') fire('rearm'): the exploded view without a blast, the
//                                   exploded view let fall, and the machine whole again mid-song
//   timeScale                       simulation seconds per second of the show (1 unless a director scripts it)
//   gravity                         how hard things fall this frame, as a multiple of normal (1 unless a director scripts it)
//   fields                          force fields playing on the exploded view this frame (null unless a director scripts them)
//   fire('group_impulse', {...})    a jolt, rattle, twist or spin burst on a named group of parts
//
// A driver fills the channels every frame. The default TimelineDriver plays the whole 50-second lifecycle from
// the clock alone. An external audio system replaces it with setDriver({ reset(), sample(t, frame, bus) }) or
// loadTrack(json), or just pokes values in with setSignals(); nothing else in the engine has to change.
import { TL, FPS, wear, phaseOf } from '../core/timeline.js';
import { clamp, sm, TAU, mulberry32 } from '../core/math.js';

export const CHANNELS = ['kick', 'snare', 'bass', 'vocals', 'other_perc', 'other_harm', 'air', 'brightness', 'stress'];
export const FAULTS = [[13.0, 'W01 ROLLER BEARING NOISE'], [14.4, 'W02 BELT GLAZING / SLIP 4%'], [15.5, 'E11 EXHAUST RESTRICTED: LINT'], [16.4, 'E23 IDLER SPRING FATIGUE'],
  [17.2, 'E31 DOOR LATCH FAILURE'], [18.0, 'E40 MOTOR OVERCURRENT 9.8 A'], [18.6, 'E44 LOAD LOSS: 1 SOCK'], [19.2, 'E52 HI-LIMIT THERMOSTAT OPEN'],
  [19.8, 'E60 BELT SEPARATION'], [20.3, 'E77 FLAME SENSE LOST'], [20.7, 'E99 STRUCTURAL'], [21.0, '*** CONTAINMENT LOST ***']];
export const ARCS = [15.2, 16.3, 17.25, 17.9, 18.6, 19.1, 19.5, 19.9, 20.2, 20.45, 20.65, 20.82, 20.93];

// Default standalone driver: every channel is a function of time, and lifecycle events fire as the clock
// crosses their timestamps.
export class TimelineDriver {
  reset() { this.kickPhase = 0; this.rng = mulberry32(0xd1ce); this.prev = -1; }
  sample(t, frame, bus) {
    const w = wear(t), pre = t < TL.T_BOOM, on = sm(0.8, TL.T_RUN, t), dt = 1 / FPS, v = {};
    v.stress = pre ? w : 1 - sm(TL.T_RE + 0.5, TL.T_RE + 3, t);
    v.bass = pre ? on * (0.5 + 0.45 * w) : (0.1 + 1.0 * Math.exp(-(t - TL.T_BOOM) * 1.1)) * (1 - sm(TL.T_RE, TL.T_RE + 1.5, t));
    // an out-of-balance drum thumps three times a turn, harder as it wears
    this.kickPhase += 10.8 * v.bass * 3 * dt;
    v.kick = pre ? Math.pow(Math.max(0, Math.sin(this.kickPhase)), 6) * w * w * w : 0;
    v.snare = 0; for (const a of ARCS) if (t >= a && t < a + 0.1) v.snare = 1;
    v.other_perc = pre ? (this.rng() < 0.25 * w * w ? 1 : 0) * w : 0;
    v.air = pre ? sm(14.2, TL.T_BOOM, t) * (0.35 + 0.65 * w) : Math.exp(-(t - TL.T_BOOM) * 1.2) * (t < TL.T_RE ? 1 : 0);
    v.other_harm = pre ? w : 0;
    v.vocals = 0.5 + 0.5 * Math.sin((TAU * 2 * t) / TL.T_END);
    v.brightness = 0.5;
    // lifecycle events, fired once as time passes them
    const crossed = (x) => this.prev < x && t >= x;
    for (const f of FAULTS) if (crossed(f[0])) bus.pushFault(f[1]);
    for (const a of ARCS) if (crossed(a)) bus.triggerSpark(16);
    if (crossed(TL.T_LATCH)) bus.breakLatch();
    if (crossed(TL.T_SOCK)) bus.ejectSock();
    if (crossed(TL.T_BOOM)) bus.triggerBlast();
    if (crossed(TL.T_RE)) bus.reassemble();
    this.prev = t;
    return v;
  }
}

// Driver for pre-computed data: { fps, frames: [{kick, snare, ...}], events: [{t, type, label?, n?}], phases: {T_BOOM: ...} }.
// Missing channels fall back to the timeline driver, so a partial track still plays the full lifecycle.
export class TrackDriver {
  constructor(track) { this.track = track; this.base = new TimelineDriver(); }
  reset() { this.base.reset(); this.prev = -1; }
  sample(t, frame, bus) {
    const tr = this.track, own = !!tr.events, v = this.base.sample(t, frame, own ? MUTE : bus);
    const f = tr.frames && tr.frames[Math.min(tr.frames.length - 1, Math.floor(t * (tr.fps || FPS)))];
    if (f) for (const k of CHANNELS) if (typeof f[k] === 'number') v[k] = f[k];
    // a fault goes through pushFault, which is what puts it in the log the HUD draws; the rest are plain triggers
    if (own) for (const e of tr.events) if (this.prev < e.t && t >= e.t) { if (e.type === 'fault') bus.pushFault(e.label ?? 'FAULT'); else bus.fire(e.type, e); }
    this.prev = t;
    return v;
  }
}
const MUTE = { pushFault() {}, triggerSpark() {}, breakLatch() {}, ejectSock() {}, triggerBlast() {}, reassemble() {} };

export class SignalBus {
  constructor() {
    this.values = {}; this.override = {}; this.listeners = {}; this.driver = new TimelineDriver();
    this.reset();
  }
  reset() {
    for (const k of CHANNELS) this.values[k] = k === 'brightness' ? 0.5 : 0;
    this.values.phase = 0; this.t = 0; this.frame = 0; this.faults = []; this.prevSnare = 0; this.timeScale = 1; this.fields = null; this.gravity = 1;
    this.driver.reset();
  }

  // --- configuration ---
  // `keep` hands over to a driver that has already picked up the machine's state (see SandboxDriver.adopt), so it
  // is not reset. A driver that moved the phase timestamps gets to put them back when it is replaced.
  setDriver(driver, keep = false) {
    const next = driver || new TimelineDriver();
    if (next !== this.driver && this.driver && this.driver.release) this.driver.release();
    this.driver = next; if (!keep) this.driver.reset();
  }
  loadTrack(track) { this.setDriver(new TrackDriver(track)); if (track.phases) this.setTimeline(track.phases); }
  setTimeline(phases) { for (const k in phases) if (k in TL && typeof phases[k] === 'number') TL[k] = phases[k]; }
  // Pin channels to fixed values on top of the driver; pass null for a channel to release it, or nothing to release all.
  setSignals(obj) {
    if (!obj) { this.override = {}; return; }
    for (const k in obj) { if (obj[k] === null) delete this.override[k]; else if (CHANNELS.includes(k)) this.override[k] = clamp(+obj[k], 0, 1); }
  }

  // --- per frame ---
  update(frame) {
    this.frame = frame; this.t = frame / FPS;
    const v = this.driver.sample(this.t, frame, this);
    // simulation seconds per second of the show for this frame; only a director's driver scripts it
    this.timeScale = this.driver.timeScale ? this.driver.timeScale(frame) : 1;
    // force fields on the exploded view for this frame (see BlastController); likewise only a director's
    this.fields = this.driver.fields ? this.driver.fields(frame) : null;
    // gravity as a multiple of the room's own: 0 floats, 1 is normal, 2 slams (1 unless a director scripts it)
    this.gravity = this.driver.gravity ? this.driver.gravity(frame) : 1;
    for (const k of CHANNELS) this.values[k] = clamp(k in this.override ? this.override[k] : v[k] ?? 0, 0, 1);
    this.values.phase = phaseOf(this.t);
    // a snare hit is also a spark trigger, so percussion works with no explicit events
    if (this.values.snare > 0.6 && this.prevSnare <= 0.6 && 'snare' in this.override) this.triggerSpark(16);
    this.prevSnare = this.values.snare;
  }

  // --- discrete triggers ---
  on(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type, data) { for (const fn of this.listeners[type] || []) fn(data || {}); }
  triggerSpark(n = 16) { this.fire('spark', { n }); }
  popScrew() { this.fire('screw'); }
  triggerBlast() { this.fire('blast'); }
  pushFault(label) { this.faults.push({ t: this.t, label: String(label) }); this.fire('fault', { label }); }
  breakLatch() { this.fire('latch'); }
  ejectSock() { this.fire('sock'); }
  reassemble() { this.fire('reassemble'); }
}
