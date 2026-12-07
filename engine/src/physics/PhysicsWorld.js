// The Rapier world: floor, gravity, one rigid body and collider per part, stepped at a fixed 1/60 s.
import RAPIER from '@dimforge/rapier3d-compat';
import { DT } from '../core/timeline.js';
import { clamp, lerp, sm, sh, TAU, mulberry32, quatFromRotVec, quatMul, quatRotate } from '../core/math.js';
import { DIM } from '../parts/MeshFactory.js';
import { Chassis } from './Chassis.js';
import { Constraints, PANELS, AXLES } from './Constraints.js';
import { BlastController } from './BlastController.js';

const G_FLOOR = 0x0001, G_PART = 0x0002;
const groups = (member, filter) => ((member << 16) | filter) >>> 0;
const ATTACHED = groups(G_PART, 0), LOOSE = groups(G_PART, G_FLOOR);
export const GRAVITY = -70;

let ready = null;
export const initPhysics = () => (ready ||= RAPIER.init().then(() => RAPIER));

// Where a piece of laundry sits inside the turning drum (chassis-local position and rotation vector).
const CL0 = -1.95, CL1 = 0.95;
export function clothPose(i, drumAngle, on) {
  const turns = (drumAngle / TAU) * 0.83 + i * 0.21, u0 = turns + 0.13 * sh(i + Math.floor(turns) * 3.1), u = u0 - Math.floor(u0), r = 8.5 - 0.35 * i;
  const x0 = r * Math.cos(CL0), y0 = r * Math.sin(CL0), x1 = r * Math.cos(CL1), y1 = r * Math.sin(CL1);
  let x, y;
  if (u < 0.6) { const a = lerp(CL0, CL1, u / 0.6); x = r * Math.cos(a); y = r * Math.sin(a); }
  else { const v = (u - 0.6) / 0.4; x = lerp(x1, x0, v); y = y1 + (y0 - y1) * v * v + 2.2 * v * (1 - v); }
  x = lerp(x0 + i * 0.8 - 1.5, x, on); y = lerp(y0 + 0.4 * (i % 2), y, on);
  return { pos: [x, DIM.AX + y, -6.5 + 3.2 * i], rot: [u0 * 5 + i, i * 1.1, u0 * 3] };
}

export class PhysicsWorld {
  constructor(R, machine) {
    this.R = R; this.machine = machine; this.world = null;
    this.bodies = machine.parts.filter((p) => !p.follow);
    this.chassis = new Chassis();
    this.reset();
  }

  reset() {
    const R = this.R;
    if (this.world) this.world.free();
    const world = this.world = new R.World({ x: 0, y: GRAVITY, z: 0 });
    world.timestep = DT; world.numSolverIterations = 8;
    this.rng = mulberry32(0x5eed);
    this.chassis.reset();
    this.sockOut = false; this.frame = 0;

    const floor = world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(0, -1, 0));
    world.createCollider(R.ColliderDesc.cuboid(600, 1, 600).setRestitution(0.5).setFriction(0.7).setCollisionGroups(groups(G_FLOOR, 0xffff)), floor);
    this.chassisBody = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased());

    const jointed = new Set([...PANELS, 'door', ...Object.keys(AXLES)]);
    for (const p of this.bodies) {
      const cl = p.cloth !== undefined ? clothPose(p.cloth, 0, 0) : null;
      p.homePos = cl ? cl.pos : p.home; p.homeQuat = cl ? quatFromRotVec(...cl.rot) : [0, 0, 0, 1];
      p.kinematic = !(jointed.has(p.name) || p.screw);
      const desc = (p.kinematic ? R.RigidBodyDesc.kinematicPositionBased() : R.RigidBodyDesc.dynamic())
        .setTranslation(...p.homePos).setRotation({ x: p.homeQuat[0], y: p.homeQuat[1], z: p.homeQuat[2], w: p.homeQuat[3] })
        .setCcdEnabled(!!p.screw).setAngularDamping(0.05);
      p.body = world.createRigidBody(desc);
      // collider from the part's own bounds: a ball for screws and laundry, a z-axis cylinder for round parts, else a box
      const h = [0, 1, 2].map((k) => Math.max(0.2, (p.hi[k] - p.lo[k]) / 2)), c = [0, 1, 2].map((k) => (p.hi[k] + p.lo[k]) / 2);
      let cd;
      if (p.screw) cd = R.ColliderDesc.ball(0.55).setRestitution(0.55);
      else if (p.cloth !== undefined) cd = R.ColliderDesc.ball(Math.min(h[0], h[1], h[2]) * 1.1).setTranslation(...c).setRestitution(0.1).setFriction(1.2);
      else if (p.round) cd = R.ColliderDesc.cylinder(h[2], Math.max(h[0], h[1])).setTranslation(...c).setRotation({ x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }).setRestitution(0.35);
      else cd = R.ColliderDesc.cuboid(h[0], h[1], h[2]).setTranslation(...c).setRestitution(0.35);
      p.mass = p.screw ? 0.05 : clamp(0.3 + Math.cbrt(h[0] * h[1] * h[2] * 8) * 0.55, 0.3, 9);
      p.collider = world.createCollider(cd.setMass(p.mass).setFriction(0.6).setCollisionGroups(ATTACHED), p.body);
      p.free = false;
    }
    // a freed part is dynamic and collides with the floor (parts never collide with each other: they start
    // interpenetrating by design, as real nested assemblies do)
    const freeBody = (p, collide = true) => {
      if (p.kinematic) { p.body.setBodyType(R.RigidBodyType.Dynamic, true); p.kinematic = false; }
      p.collider.setCollisionGroups(collide ? LOOSE : ATTACHED); p.free = true;
    };
    this.freeBody = freeBody;
    const by = this.machine.byName, cons = this.constraints = new Constraints(R, world, this.chassisBody, this.machine, freeBody);
    for (const n of PANELS) cons.attachPanel(by[n]);
    for (const p of this.bodies) if (p.screw) cons.attachScrew(p);
    cons.attachDoor(by.door);
    for (const n in AXLES) { const a = AXLES[n]; cons.attachAxle(by[n], a.to ? by[a.to] : null, a.ratio, a.gain, !!a.permanent); }
    this.blast = new BlastController(R, this.bodies, freeBody);
  }

  // --- discrete events, called by the sequencer wiring ---
  breakLatch() { return this.constraints.breakLatch(); }
  popScrew() { return this.chassis.active && this.constraints.popScrew(this.chassis, this.rng); }
  ejectSock() {
    const p = this.machine.byName.cloth0;
    if (this.sockOut || !this.chassis.active) return false;
    this.sockOut = true; this.freeBody(p);
    const o = quatRotate(this.chassis.quat, [-2, DIM.AX - 2, 9]), c = this.chassis;
    p.body.setTranslation({ x: c.pos[0] + o[0], y: c.pos[1] + o[1], z: c.pos[2] + o[2] }, true);
    p.body.setLinvel({ x: -4, y: 9, z: 24 }, true); p.body.setAngvel({ x: 7, y: 3, z: 1 }, true);
    return true;
  }
  triggerBlast() {
    if (!this.chassis.active) return false;
    this.constraints.releaseAll(); this.chassis.active = false; this.blast.trigger(this.chassis);
    return true;
  }
  reassemble() { if (this.blast.mode === 'explode') this.blast.reassemble(); }

  step(bus) {
    const c = this.chassis, frame = this.frame++;
    c.update(bus, DT, this.rng, frame);
    if (c.active) {
      this.chassisBody.setNextKinematicTranslation({ x: c.pos[0], y: c.pos[1], z: c.pos[2] });
      this.chassisBody.setNextKinematicRotation({ x: c.quat[0], y: c.quat[1], z: c.quat[2], w: c.quat[3] });
      const on = sm(0.05, 0.45, bus.values.bass);
      for (const p of this.bodies) {
        if (!p.kinematic) continue;
        let lp = p.home, lq = null;
        if (p.cloth !== undefined) { const cl = clothPose(p.cloth, c.drumAngle, on); lp = cl.pos; lq = quatFromRotVec(...cl.rot); }
        const w = quatRotate(c.quat, lp), q = lq ? quatMul(c.quat, lq) : c.quat;
        p.body.setNextKinematicTranslation({ x: c.pos[0] + w[0], y: c.pos[1] + w[1], z: c.pos[2] + w[2] });
        p.body.setNextKinematicRotation({ x: q[0], y: q[1], z: q[2], w: q[3] });
      }
    }
    this.constraints.update(bus, c, this.rng, frame);
    this.blast.update(DT, c);
    this.world.step();
  }

  // --- read-outs ---
  doorAngle() { const r = this.machine.byName.door.body.rotation(); return 2 * Math.atan2(r.y, r.w); }
  drumRpm() { const b = this.machine.byName.drum.body, w = b.angvel(), r = b.rotation(), z = quatRotate([r.x, r.y, r.z, r.w], [0, 0, 1]); return (w.x * z[0] + w.y * z[1] + w.z * z[2]) * 60 / TAU; }
  // order-independent digest of every body's pose, for determinism checks
  digest() {
    let h = 0;
    for (const p of this.bodies) { const t = p.body.translation(), r = p.body.rotation(); h += t.x * 1.1 + t.y * 2.3 + t.z * 3.7 + r.x * 5.3 + r.y * 7.9 + r.z * 11.1 + r.w * 13.7; }
    return h;
  }
}
