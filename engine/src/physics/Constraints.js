// Joints that hold the machine together, and the rules by which they break.
// Rapier has no breakable joint of its own, so each joint here carries a strength and is removed from the world
// when the load on it (stress from the signal bus, plus kicks) exceeds that strength, or when it is told to.
import { sm, quatRotate } from '../core/math.js';
import { TL, wear } from '../core/timeline.js';
import { DIM } from '../parts/MeshFactory.js';

const ID_Q = { x: 0, y: 0, z: 0, w: 1 };
const V = (a) => ({ x: a[0], y: a[1], z: a[2] });

export class Constraints {
  constructor(R, world, chassisBody, machine, freeBody) {
    this.R = R; this.world = world; this.chassisBody = chassisBody; this.machine = machine; this.freeBody = freeBody;
    this.fixed = [];    // panels: rigid, but their anchors are pushed out as the cabinet bulges
    this.screws = [];   // fasteners: snap one at a time under load
    this.axles = [];    // revolute joints with a velocity motor (drum, rollers, blower, rotor)
    this.hinge = null; this.latch = null;
    this.popped = 0; this.offsets = new Map();
  }

  attachPanel(p) {
    const j = this.world.createImpulseJoint(this.R.JointData.fixed(V(p.home), ID_Q, V([0, 0, 0]), ID_Q), this.chassisBody, p.body, true);
    this.fixed.push({ part: p, joint: j, alive: true });
    this.offsets.set(p, [0, 0, 0]);
  }
  attachScrew(p) {
    const j = this.world.createImpulseJoint(this.R.JointData.fixed(V(p.home), ID_Q, V([0, 0, 0]), ID_Q), this.chassisBody, p.body, true);
    // the reference popped each screw at a set moment; the same order is kept as a strength threshold on stress.
    // It is worked out once, on the timeline the machine is built with, and kept on the part: a driver that later
    // retimes the lifecycle (a track with its own phases) changes when the stress arrives, not how much a screw
    // can take. Worked out again after a retime, every screw would give way at almost no stress at all.
    this.screws.push({ part: p, joint: j, alive: true, strength: (p.strength ??= wear(p.pop)) });
  }
  attachDoor(p) {
    const jd = this.R.JointData.revolute(V(p.home), V([0, 0, 0]), V([0, 1, 0]));
    this.hinge = { part: p, joint: this.world.createImpulseJoint(jd, this.chassisBody, p.body, true), alive: true };
    this.hinge.joint.setLimits(-0.01, 2.0);
    const latch = this.R.JointData.fixed(V([p.home[0] - 19.6, p.home[1], p.home[2]]), ID_Q, V([-19.6, 0, 0]), ID_Q);
    this.latch = { part: p, joint: this.world.createImpulseJoint(latch, this.chassisBody, p.body, true), alive: true };
  }
  // revolute joint about the part's local z; `to` is another part or null for the chassis; `permanent` survives the blast
  attachAxle(p, to, ratio, gain, permanent) {
    const body1 = to ? to.body : this.chassisBody;
    const a1 = to ? [p.home[0] - to.home[0], p.home[1] - to.home[1], p.home[2] - to.home[2]] : p.home;
    const j = this.world.createImpulseJoint(this.R.JointData.revolute(V(a1), V([0, 0, 0]), V([0, 0, 1])), body1, p.body, true);
    if (to) j.setContactsEnabled(false);   // a shaft and the housing it turns in never push each other apart
    this.axles.push({ part: p, joint: j, alive: true, ratio, gain, permanent });
  }

  // Take one part off the machine by hand: its own joints go, and a panel takes its screws with it.
  detach(p, chassis, rng) {
    for (const c of this.fixed) if (c.part === p && c.alive) { this.remove(c); for (const s of this.screws) if (s.alive && s.part.panel === p) this.popScrew(chassis, rng, s); }
    for (const c of this.screws) if (c.part === p && c.alive) { this.remove(c); this.popped++; }
    for (const c of this.axles) if (c.part === p && !c.permanent) this.remove(c);
    if (this.hinge && this.hinge.part === p) { this.remove(this.hinge); this.remove(this.latch); }
  }

  remove(c) { if (c && c.alive) { this.world.removeImpulseJoint(c.joint, true); c.alive = false; } }

  breakLatch() {
    if (!this.latch || !this.latch.alive) return false;
    this.remove(this.latch);
    this.latch.part.body.applyTorqueImpulse({ x: 0, y: 220, z: 0 }, true); // the door springs open on its hinge
    return true;
  }

  // snap one screw: weakest first unless a specific one is named
  popScrew(chassis, rng, which) {
    const c = which || this.screws.filter((s) => s.alive).sort((a, b) => a.strength - b.strength)[0];
    if (!c || !c.alive) return false;
    this.remove(c);
    const p = c.part, pv = quatRotate(chassis.quat, p.pv);
    this.freeBody(p);
    p.body.setLinvel({ x: chassis.vel[0] * 0.3 + pv[0], y: Math.max(0, chassis.vel[1] * 0.3) + pv[1], z: chassis.vel[2] * 0.3 + pv[2] }, true);
    p.body.setAngvel({ x: (rng() * 2 - 1) * 14, y: (rng() * 2 - 1) * 14, z: (rng() * 2 - 1) * 14 }, true);
    p.body.setLinearDamping(0.5); p.body.setAngularDamping(1.2);   // a screw on the floor comes to rest, rather than rolling out of the room
    this.popped++;
    return true;
  }

  // rate: this step as a fraction of a normal one (1 unless the physics is being slowed or sped up)
  update(bus, chassis, rng, frame, rattle = frame % 2 === 0, rate = 1) {
    const v = bus.values, s = v.stress;
    // motors
    for (const a of this.axles) if (a.alive) a.joint.configureMotorVelocity((a.ratio.motor ? chassis.motorW : chassis.drumW) * a.ratio.k, a.gain);
    if (!chassis.active) return;
    // screws: load against strength, plus a chance per frame from the percussion channels
    const load = s + 0.06 * v.kick;
    for (const c of this.screws) if (c.alive && load > c.strength) this.popScrew(chassis, rng, c);
    if (s > 0.15 && rng() < 0.03 * rate * v.snare * Math.max(0.3, v.other_perc)) this.popScrew(chassis, rng);
    // panels: the cabinet gaps and rattles as stress rises, then bulges just before it lets go
    if (rattle) {
      for (const c of this.fixed) {
        if (!c.alive) continue;
        const p = c.part, g = p.loose * (0.9 * Math.pow(s, 5) * (0.55 + 0.45 * rng()) + 1.7 * sm(0.93, 1, s));
        const r = p.loose * (0.22 * s * s * s + 0.05 * v.bass * v.kick);
        const o = [p.out[0] * g + (rng() * 2 - 1) * r, p.out[1] * g + (rng() * 2 - 1) * r, p.out[2] * g + (rng() * 2 - 1) * r];
        this.offsets.set(p, o);
        c.joint.setAnchor1({ x: p.home[0] + o[0], y: p.home[1] + o[1], z: p.home[2] + o[2] });
      }
      for (const c of this.screws) {
        if (!c.alive) continue;
        const p = c.part, o = this.offsets.get(p.panel) || [0, 0, 0];
        c.joint.setAnchor1({ x: p.home[0] + o[0], y: p.home[1] + o[1], z: p.home[2] + o[2] });
      }
    }
  }

  // Jolts (see PhysicsWorld.groupImpulse) on parts that hang from a joint: the joint's anchor on the frame is moved,
  // so the part is carried there by the joint itself, on top of whatever the cabinet's own rattle has done to it.
  // jolts: Map(part -> { x: [dx, dy, dz] }), in the frame's coordinates.
  applyJolts(jolts) {
    const at = (p, o, j, dx = 0) => ({ x: p.home[0] + dx + (o ? o[0] : 0) + (j ? j.x[0] : 0), y: p.home[1] + (o ? o[1] : 0) + (j ? j.x[1] : 0), z: p.home[2] + (o ? o[2] : 0) + (j ? j.x[2] : 0) });
    for (const c of this.fixed) if (c.alive) c.joint.setAnchor1(at(c.part, this.offsets.get(c.part), jolts.get(c.part)));
    for (const c of this.screws) {
      if (!c.alive) continue;
      const p = c.part, o = this.offsets.get(p.panel) || [0, 0, 0], a = jolts.get(p.panel), b = jolts.get(p);
      c.joint.setAnchor1({ x: p.home[0] + o[0] + (a ? a.x[0] : 0) + (b ? b.x[0] : 0), y: p.home[1] + o[1] + (a ? a.x[1] : 0) + (b ? b.x[1] : 0), z: p.home[2] + o[2] + (a ? a.x[2] : 0) + (b ? b.x[2] : 0) });
    }
    for (const c of this.axles) if (c.alive && !c.permanent) c.joint.setAnchor1(at(c.part, null, jolts.get(c.part)));
    if (this.hinge && this.hinge.alive) { const p = this.hinge.part, j = jolts.get(p); this.hinge.joint.setAnchor1(at(p, null, j)); if (this.latch.alive) this.latch.joint.setAnchor1(at(p, null, j, -19.6)); }
  }

  // the blast: every structural joint goes; only the rotor stays on its motor shaft
  releaseAll() {
    for (const c of this.fixed) this.remove(c);
    for (const c of this.screws) this.remove(c);
    for (const c of this.axles) if (!c.permanent) this.remove(c);
    this.remove(this.hinge); this.remove(this.latch);
  }

  alive() {
    return this.fixed.filter((c) => c.alive).length + this.screws.filter((c) => c.alive).length + this.axles.filter((c) => c.alive).length
      + (this.hinge && this.hinge.alive ? 1 : 0) + (this.latch && this.latch.alive ? 1 : 0);
  }
}

// which parts get which kind of joint
export const PANELS = ['sideL', 'sideR', 'back', 'top', 'panel', 'cover'];
export const AXLES = {
  drum: { to: null, ratio: { k: 1 }, gain: 9000 },
  rollFL: { to: null, ratio: { k: -DIM.DR / 1.5 }, gain: 60 }, rollFR: { to: null, ratio: { k: -DIM.DR / 1.5 }, gain: 60 },
  rollRL: { to: null, ratio: { k: -DIM.DR / 1.5 }, gain: 60 }, rollRR: { to: null, ratio: { k: -DIM.DR / 1.5 }, gain: 60 },
  blower: { to: null, ratio: { k: 1, motor: true }, gain: 500 },
  rotor: { to: 'motor', ratio: { k: 1, motor: true }, gain: 150, permanent: true },
};
