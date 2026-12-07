// The hands-on driver. It plays the same lifecycle as the timeline driver, but the operator decides when things
// happen: wear is a dial instead of a clock, and the blast, the exploded view and reassembly are commands.
//
// Everything downstream (HUD, effects, the phase read-out, the loop point) reads the phase timestamps in TL, so
// this driver moves those timestamps to wherever the operator put them: "not yet" is a time the clock never
// reaches, and a command stamps the current time. When another driver takes over, the timestamps it found are
// put back.
import { TL, FPS, wear, scriptTimeline } from '../core/timeline.js';
import { clamp, sm, TAU, mulberry32 } from '../core/math.js';
import { FAULTS, ARCS } from './SignalBus.js';

const FAR = 1e6;

export class SandboxDriver {
  constructor() {
    // the wear at which the scripted run logs each fault, throws each arc, and loses the latch and the sock
    this.faultAt = FAULTS.slice(0, -1).map((f) => [wear(f[0]), f[1]]);
    this.arcAt = ARCS.map(wear); this.latchAt = wear(TL.T_LATCH); this.sockAt = wear(TL.T_SOCK);
    this.tRun = TL.T_RUN; this.saved = null; this.queue = [];
    this.fresh();
  }

  fresh() {
    this.stage = 'run';                 // 'run' | 'blast' (apart: flying, or in the exploded view) | 'reassemble'
    this.w = 0; this.target = 0;        // wear now, and where the dial is set
    this.kickPhase = 0; this.rng = mulberry32(0xd1ce); this.arcT = -1;
    this.nFault = 0; this.nArc = 0; this.latch = false; this.sock = false;
    this.tBoom = -1; this.tLab = -1; this.tRe = -1; this.w0 = 0; this.b0 = 0;
    this.queue.length = 0;
  }

  // --- operator ---
  command(name) { this.queue.push(name); }                  // 'blast' | 'explode' | 'reassemble' | 'drop', acted on at the next step
  setWear(x) { this.target = clamp(+x || 0, 0, 1); }

  // --- driver interface ---
  reset() { this.fresh(); this.retime(); }
  release() { if (this.saved) Object.assign(TL, this.saved); this.saved = null; scriptTimeline(null); }

  // Take over from whatever was driving, in whatever state the machine is in.
  adopt(t, bus, physics) {
    this.saved = { ...TL }; scriptTimeline(this.saved); this.tRun = TL.T_RUN; this.fresh();
    if (physics.chassis.active) {
      this.w = this.target = bus.values.stress;
      this.nFault = this.faultAt.filter((f) => f[0] <= this.w).length; this.nArc = this.arcAt.filter((a) => a <= this.w).length;
      this.latch = !physics.constraints.latch.alive; this.sock = physics.sockOut;
    } else if (physics.blast.mode === 'reassemble') {
      const k = 1 - sm(0, 1.5, t - TL.T_RE);
      this.stage = 'reassemble'; this.tBoom = TL.T_BOOM; this.tLab = Math.min(TL.T_LAB, TL.T_RE); this.tRe = TL.T_RE;
      this.w0 = 1; this.b0 = k > 0.05 ? bus.values.bass / k : 0;
    } else { this.stage = 'blast'; this.tBoom = TL.T_BOOM; this.tLab = TL.T_LAB; }
    this.retime();
  }

  // Phase timestamps for the stage the machine is in. The gaps between the far-off ones match the stock timeline,
  // so every expression that compares two of them still sees them in order.
  retime() {
    const run = this.stage === 'run', re = this.stage === 'reassemble';
    TL.T_RUN = run ? this.tRun : Math.min(this.tRun, this.tBoom);
    TL.T_FAIL = run && this.w < 0.2 ? FAR : 0; TL.T_LATCH = TL.T_SOCK = FAR;
    TL.T_BOOM = run ? FAR : this.tBoom; TL.T_LAB = run ? FAR + 5.4 : this.tLab;
    TL.T_TOUR = re ? this.tRe : FAR + 11; TL.T_RE = re ? this.tRe : FAR + 23; TL.T_END = TL.T_RE + 6;
  }

  exec(c, t, bus) {
    const s = this.stage;
    if (s === 'reassemble') return;                           // let it finish: the machine comes back fresh
    if (c === 'blast') {
      if (s === 'run') bus.pushFault(FAULTS[FAULTS.length - 1][1]);
      this.stage = 'blast'; this.tBoom = t; this.tLab = t + 5.4; this.retime(); bus.triggerBlast();
    } else if (c === 'explode') {
      // no explosion: the parts are let go and float out, and the callouts start at once
      if (s === 'run') { this.stage = 'blast'; this.tBoom = t - 5.4; this.tLab = t; this.retime(); }
      bus.fire('form');
    } else if (c === 'reassemble') {
      this.w0 = s === 'run' ? this.w : 1; this.b0 = bus.values.bass;
      if (s === 'run') this.tBoom = t - 6;
      this.stage = 'reassemble'; this.tLab = Math.min(this.tBoom + 5.4, t); this.tRe = t; this.retime(); bus.reassemble();
    } else if (c === 'drop' && s === 'blast') bus.fire('drop');
  }

  arc(t, bus, n) { this.arcT = t; bus.triggerSpark(n); }

  sample(t, frame, bus) {
    const dt = 1 / FPS, v = { kick: 0, snare: 0, other_perc: 0, other_harm: 0, air: 0, brightness: 0.5, vocals: 0.5 + 0.5 * Math.sin((TAU * 2 * t) / 50) };
    for (const c of this.queue.splice(0)) this.exec(c, t, bus);
    if (this.stage === 'run') {
      // the dial is followed at a finite rate, so the failures it passes on the way happen one after another
      const w = this.w = clamp(this.w + clamp(this.target - this.w, -0.6 * dt, 0.3 * dt), 0, 1), on = sm(0.8, TL.T_RUN, t);
      v.stress = w; v.bass = on * (0.5 + 0.45 * w); v.other_harm = w;
      this.kickPhase += 10.8 * v.bass * 3 * dt; v.kick = Math.pow(Math.max(0, Math.sin(this.kickPhase)), 6) * w * w * w;
      v.other_perc = (this.rng() < 0.25 * w * w ? 1 : 0) * w;
      v.air = sm(0.21, 1, w) * (0.35 + 0.65 * w);
      while (this.nFault < this.faultAt.length && w >= this.faultAt[this.nFault][0]) bus.pushFault(this.faultAt[this.nFault++][1]);
      while (this.nArc < this.arcAt.length && w >= this.arcAt[this.nArc]) { this.nArc++; this.arc(t, bus, 16); }
      if (w > 0.45 && this.rng() < 14 * (w - 0.45) * (w - 0.45) * dt) this.arc(t, bus, 10);       // a worn machine keeps arcing
      if (!this.latch && w >= this.latchAt) { this.latch = true; bus.breakLatch(); }
      if (!this.sock && w >= this.sockAt) { this.sock = true; bus.ejectSock(); }
      if (t - this.arcT < 0.1) v.snare = 1;
      TL.T_FAIL = w < 0.2 ? FAR : 0;
      if (w >= 0.999) this.queue.push('blast');                                                   // the dial at 100%: containment lost
    } else if (this.stage === 'blast') {
      const a = Math.max(0, t - this.tBoom);
      v.stress = 1; v.bass = 0.1 + Math.exp(-a * 1.1); v.air = Math.exp(-a * 1.2);
    } else {
      const a = t - this.tRe;
      v.stress = this.w0 * (1 - sm(0.5, 3, a)); v.bass = this.b0 * (1 - sm(0, 1.5, a));
    }
    return v;
  }
}
