// The machine frame: one kinematic body that every other part is attached to before the blast.
// It hops, rocks, jitters and wanders in response to the signal bus; the joints carry that motion into the panels,
// the door, the screws and the spinning parts.
import { clamp, quatFromRotVec, quatMul } from '../core/math.js';

export class Chassis {
  constructor() { this.reset(); }

  reset() {
    this.y = 0; this.vy = 0;          // hop: a damped spring driven by `kick`
    this.phase = 0;                   // rocking phase, three per drum turn
    this.drumAngle = 0; this.drumW = 0; this.motorW = 0;
    this.jx = 0; this.jy = 0; this.jz = 0;
    this.pos = [0, 0, 0]; this.quat = [0, 0, 0, 1]; this.vel = [0, 0, 0];
    this.accel = 0;                   // vertical acceleration in g-ish units, for the HUD
    this.active = true;               // false once the blast has released everything
    this.boostDrum = 0; this.boostMotor = 0;   // spin bursts (rad/s) on top of the driven speeds; they die away by themselves
  }

  // bass sets drum and motor speed even after the blast, so the freed parts keep turning in the exploded view
  updateDrive(bus, dt, t = bus.t) {
    const v = bus.values;
    this.drumW = 10.8 * v.bass * (1 + 0.3 * v.stress * v.stress * Math.sin(t * 23) * (this.active ? 1 : 0));
    this.motorW = this.drumW * 4.5;
    if (this.boostDrum || this.boostMotor) {
      this.drumW += this.boostDrum; this.motorW += this.boostMotor;
      const d = Math.exp(-dt / 0.16); this.boostDrum *= d; this.boostMotor *= d;
      if (Math.abs(this.boostDrum) < 1e-3) this.boostDrum = 0; if (Math.abs(this.boostMotor) < 1e-3) this.boostMotor = 0;
    }
    this.drumAngle += this.drumW * dt;
    this.phase += this.drumW * 3 * dt;
  }

  // t is the simulation clock and `rattle` says whether the jitter is re-rolled on this step; both default to
  // the song clock, and differ from it only while the director is slowing, freezing or speeding the physics
  update(bus, dt, rng, frame, t = bus.t, rattle = frame % 2 === 0) {
    this.updateDrive(bus, dt, t);
    if (!this.active) { this.vel = [0, 0, 0]; this.accel = 0; return; }
    const v = bus.values, s = v.stress, run = clamp(v.bass * 2.5, 0, 1);
    // hop
    const a = -900 * this.y - 34 * this.vy + 950 * v.kick;
    this.vy += a * dt; this.y += this.vy * dt;
    if (this.y < 0) { this.y = 0; this.vy = Math.abs(this.vy) * 0.3; }
    this.accel = Math.abs(a) / 386;
    // rattle, re-rolled 30 times a second
    if (rattle) {
      const j = 0.015 * run + 0.3 * s * s + 0.12 * v.kick;
      this.jx = (rng() * 2 - 1) * j; this.jy = rng() * j * 0.6; this.jz = (rng() * 2 - 1) * j;
    }
    // rock about the feet, wander across the floor
    const A = 0.0025 * run + 0.07 * s * s * s + 0.03 * v.kick;
    const qz = quatFromRotVec(0, 0, A * Math.sin(this.phase));
    const qx = quatFromRotVec(0.5 * A * Math.sin(this.phase * 1.31 + 1), 0, 0);
    const qy = quatFromRotVec(0, 0.05 * s * s * Math.sin(t * 1.7), 0);
    const pos = [this.jx + 1.6 * s * s * Math.sin(t * 0.9), this.y + this.jy, this.jz];
    this.vel = [(pos[0] - this.pos[0]) / dt, (pos[1] - this.pos[1]) / dt, (pos[2] - this.pos[2]) / dt];
    this.pos = pos; this.quat = quatMul(qz, quatMul(qx, qy));
  }
}
