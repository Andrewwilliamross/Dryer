// The Rapier world: floor, gravity, one rigid body and collider per part, stepped at a fixed 1/60 s.
import RAPIER from '@dimforge/rapier3d-compat';
import { DT, FPS } from '../core/timeline.js';
import { clamp, lerp, sm, sh, TAU, mulberry32, quatFromRotVec, quatMul, quatRotate } from '../core/math.js';
import { DIM } from '../parts/MeshFactory.js';
import { resolveParts } from '../parts/Groups.js';
import { Chassis } from './Chassis.js';
import { Constraints, PANELS, AXLES } from './Constraints.js';
import { BlastController } from './BlastController.js';

const G_FLOOR = 0x0001, G_PART = 0x0002, G_HAND = 0x0004;
const groups = (member, filter) => ((member << 16) | filter) >>> 0;
// A mounted part touches nothing. A freed part lands on the floor. A part the operator has handled is also solid
// to every other freed part, but never to mounted ones, which start nested inside one another by design.
const ATTACHED = groups(G_PART, 0), LOOSE = groups(G_PART, G_FLOOR | G_HAND), HAND = groups(G_PART | G_HAND, G_FLOOR | G_PART | G_HAND), LIMP = groups(G_PART, G_FLOOR);
const FREED = groups(G_FLOOR | G_HAND, G_PART);   // as a query filter: every part that is off its mount, and nothing else
export const GRAVITY = -70;
// How a jolt rings: [natural frequency rad/s, damping ratio, peak displacement per unit of starting speed x frequency]
const RING = { jolt: [38, 0.5, 0.546], rattle: [70, 0.18, 0.775], twist: [34, 0.45, 0.58] };
const FREE_KICK = 9;        // a freed part is kicked at this many units/s per unit of amount
const CENTRE = [0, DIM.AX, 0];
const unit = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };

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
    this.gravity = true;          // whether parts the operator has let go of fall, or stay where they were left
    this.onDetach = null;         // (part, point) when a part is pulled off its mount by hand
    this.reset();
  }

  reset() {
    const R = this.R;
    if (this.world) this.world.free();
    const world = this.world = new R.World({ x: 0, y: GRAVITY, z: 0 });
    world.timestep = DT; world.numSolverIterations = 8;
    this.rng = mulberry32(0x5eed);
    this.rngFx = mulberry32(0xbea7);   // directions of rattles; its own stream, so choreography never shifts the machine's dice
    this.jolts = new Map(); this.joltsLeft = false;
    this.gScale = 1;                   // the world's gravity as a multiple of GRAVITY (the director's gravity track)
    this.chassis.reset();
    this.sockOut = false; this.frame = 0; this.hold = null; this.byCollider = new Map();
    this.lag = 0; this.tick = -1;   // how far the simulation clock is behind the song's, and the last rattle tick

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
      p.free = false; p.hand = false; p.solid = false; p.prev = null; this.byCollider.set(p.collider.handle, p);
      p.limp = p.name === 'harness' || p.name === 'belt';   // wire and rubber: their bounding boxes are mostly air, so nothing bumps into them
    }
    // a freed part is dynamic and collides with the floor (parts never collide with each other while mounted:
    // they start interpenetrating by design, as real nested assemblies do)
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
    this.blast = new BlastController(R, this.bodies, freeBody, (spec) => resolveParts(this.machine, spec));
  }

  // Put the machine back together in one step, mid-song: every part at home, all 39 joints and every screw
  // rebuilt, the blast controller idle. The world is rebuilt exactly as reset() builds it; what carries over is
  // what belongs to the run rather than to the machine: the random stream, the clocks and the gravity setting.
  // Parts that are not home yet snap there, so a `reassemble` a few seconds earlier makes it seamless.
  rearm() {
    const keep = { rng: this.rng, rngFx: this.rngFx, frame: this.frame, lag: this.lag, tick: this.tick };
    this.reset(); Object.assign(this, keep);
    return true;
  }

  // --- discrete events, called by the sequencer wiring ---
  breakLatch() { return this.constraints.breakLatch(); }
  popScrew() { return this.chassis.active && this.constraints.popScrew(this.chassis, this.rng); }
  ejectSock() {
    const p = this.machine.byName.cloth0;
    if (this.sockOut || !this.chassis.active || p.free) return false;
    this.sockOut = true; this.freeBody(p);
    const o = quatRotate(this.chassis.quat, [-2, DIM.AX - 2, 9]), c = this.chassis;
    p.body.setTranslation({ x: c.pos[0] + o[0], y: c.pos[1] + o[1], z: c.pos[2] + o[2] }, true);
    p.body.setLinvel({ x: -4, y: 9, z: 24 }, true); p.body.setAngvel({ x: 7, y: 3, z: 1 }, true);
    return true;
  }
  // the blast; fired again once the machine is apart, it kicks the parts out of the exploded view a second time
  // opts: { free, springDelay } for a ballistic blast (see BlastController.trigger)
  triggerBlast(opts) {
    if (this.blast.mode === 'reassemble') return false;
    if (this.chassis.active) { this.constraints.releaseAll(); this.chassis.active = false; }
    this.blast.trigger(this.chassis, this.hold && this.hold.part, opts);
    return true;
  }
  // a further explosion while the machine is apart (see BlastController.shock); false while it is whole or going home
  shock(opts) { return this.blast.mode === 'explode' ? this.blast.shock(opts || {}, this.hold && this.hold.part) : null; }
  // the exploded view without the blast; true when this took the machine apart, false when it only called strays back
  form() {
    if (this.blast.mode === 'reassemble') return false;
    const whole = this.chassis.active;
    if (whole) { this.constraints.releaseAll(); this.chassis.active = false; }
    this.blast.form(this.hold && this.hold.part);
    return whole;
  }
  // let go of the exploded view: every part becomes a loose body, solid to the others, and falls
  dropAll() {
    if (this.blast.mode !== 'explode') return false;
    this.gravity = true;
    for (const p of this.bodies) this.take(p);
    return true;
  }
  // everything goes home, whether the machine was blown apart or only picked at
  reassemble() {
    if (this.blast.mode === 'reassemble') return false;
    this.release();
    if (this.chassis.active) { this.constraints.releaseAll(); this.chassis.active = false; }
    this.blast.reassemble();
    return true;
  }

  // --- choreography: a named group of parts answers a hit ---
  // { group, kind, amount, dir, sign }
  //   kind   'jolt'    a shove along `dir` that springs straight back        amount: how far, in inches
  //          'rattle'  the same, under-damped and in a direction of its own   amount: how far
  //          'twist'   a turn about `dir` and back                            amount: radians
  //          'spin'    a burst of speed on whatever turns (drum, rollers, blower, rotor)   amount: rad/s at the drum
  //   dir    'out' (away from the middle of the machine), 'up', 'random', or [x, y, z]
  // A part still on the machine is moved through what holds it: a part carried by the frame is offset on the frame,
  // a part on a joint has the joint's anchor moved, so it stays attached and the machine stays whole. A part that is
  // loose (blown off, in the exploded view, on the floor) takes a real impulse. Returns how many parts answered.
  groupImpulse({ group = 'all', kind = 'jolt', amount = 1, dir, sign = 1 } = {}) {
    if (this.blast.mode === 'reassemble' || !(amount > 0 || amount < 0)) return 0;
    let n = 0; const a = amount * sign, ring = RING[kind] || RING.jolt, r = this.rngFx;
    for (const p of resolveParts(this.machine, group)) {
      if (!p.body || p.hand) continue;
      if (kind === 'spin') {
        if (!p.spin && p.name !== 'rotor' && p.name !== 'motor') continue;
        if (p.spin === 'drum' || p.spin === 'roller') this.chassis.boostDrum += a; else this.chassis.boostMotor += a * 4.5;
        n++; continue;
      }
      const d = this.direction(p, dir ?? (kind === 'rattle' ? 'random' : kind === 'twist' ? 'up' : 'out'), r);
      if (p.free) {
        const b = p.body, m = b.mass();
        if (kind === 'twist') { const k = a * m * Math.max(1, p.rad * p.rad * 0.2) * 3; b.applyTorqueImpulse({ x: d[0] * k, y: d[1] * k, z: d[2] * k }, true); }
        else {
          const k = a * m * FREE_KICK; b.applyImpulse({ x: d[0] * k, y: d[1] * k, z: d[2] * k }, true);
          if (kind === 'rattle' && !p.spin && !p.axleTo) { const w = a * m * Math.max(1, p.rad * p.rad * 0.2) * 1.2; b.applyTorqueImpulse({ x: (r() * 2 - 1) * w, y: (r() * 2 - 1) * w, z: (r() * 2 - 1) * w }, true); }
        }
        n++; continue;
      }
      if (!this.chassis.active) continue;
      let j = this.jolts.get(p); if (!j) this.jolts.set(p, (j = { x: [0, 0, 0], v: [0, 0, 0], r: [0, 0, 0], w: [0, 0, 0], wn: ring[0], zeta: ring[1] }));
      j.wn = ring[0]; j.zeta = ring[1];
      const k = (a * ring[0]) / ring[2], to = kind === 'twist' ? j.w : j.v;
      for (let i = 0; i < 3; i++) to[i] += d[i] * k;
      n++;
    }
    return n;
  }
  direction(p, dir, r) {
    if (Array.isArray(dir)) return unit(dir);
    if (dir === 'up') return [0, 1, 0];
    if (dir === 'random') { const z = r() * 2 - 1, a = r() * TAU, s = Math.sqrt(1 - z * z); return [s * Math.cos(a), z, s * Math.sin(a)]; }
    if (p.free) { const t = p.body.translation(); return unit([t.x - this.blast.centre[0], t.y - this.blast.centre[1], t.z - this.blast.centre[2]]); }
    if (p.out) return unit(p.out);
    const h = p.homePos || p.home, o = [h[0] + p.c[0] - CENTRE[0], h[1] + p.c[1] - CENTRE[1], h[2] + p.c[2] - CENTRE[2]];
    return Math.hypot(o[0], o[1], o[2]) < 1 ? [0, 1, 0] : unit(o);
  }
  // each jolt is a damped spring back to nothing; one that has died away is forgotten
  stepJolts(dt) {
    const n = Math.max(1, Math.ceil(dt * 240 - 1e-9)), h = dt / n;
    for (const [p, j] of this.jolts) {
      if (p.free) { this.jolts.delete(p); this.joltsLeft = true; continue; }
      const k = j.wn * j.wn, c = 2 * j.zeta * j.wn; let e = 0;
      for (let s = 0; s < n; s++) for (let i = 0; i < 3; i++) {
        j.v[i] += (-k * j.x[i] - c * j.v[i]) * h; j.x[i] += j.v[i] * h;
        j.w[i] += (-k * j.r[i] - c * j.w[i]) * h; j.r[i] += j.w[i] * h;
      }
      for (let i = 0; i < 3; i++) e = Math.max(e, Math.abs(j.x[i]), Math.abs(j.r[i]), Math.abs(j.v[i]) / j.wn, Math.abs(j.w[i]) / j.wn);
      if (e < 2e-4) { this.jolts.delete(p); this.joltsLeft = true; }
    }
  }

  // --- hands on ---
  // A part is taken hold of at a point, and a critically damped spring pulls that point toward the cursor. A part
  // that is still mounted lets go once the spring has been stretched `pull` units; the door first swings on its
  // hinge and comes off later. From then on the part is the operator's: the exploded-view spring leaves it alone
  // and it is solid to every other part that is off its mount, until it is called back or the machine is reassembled.
  mates(p) { return p.name === 'motor' ? [p, this.machine.byName.rotor] : [p]; }   // the rotor rides on the motor's shaft
  canGrab(p) { return !!(p && p.body) && this.blast.mode !== 'reassemble'; }
  grab(p, point, pull = 2.5) {
    if (!this.canGrab(p)) return false;
    this.release();
    const t = p.body.translation(), r = p.body.rotation();
    this.hold = { part: p, local: quatRotate([-r.x, -r.y, -r.z, r.w], [point[0] - t.x, point[1] - t.y, point[2] - t.z]), target: point.slice(), anchor: point.slice(), pull, stretch: 0 };
    if (p.free) this.take(p);
    else if (p.name === 'door') this.constraints.remove(this.constraints.latch);   // unlatched, it swings on its hinge
    return true;
  }
  dragTo(target) { if (this.hold) this.hold.target = target; }
  release() {
    const h = this.hold; if (!h) return null;
    this.hold = null;
    if (h.part.hand) {
      const b = h.part.body, v = b.linvel(), s = Math.hypot(v.x, v.y, v.z);
      if (s > 260) b.setLinvel({ x: (v.x * 260) / s, y: (v.y * 260) / s, z: (v.z * 260) / s }, true);   // a throw, not a launch
      this.tune(h.part);
    }
    return h.part;
  }
  take(p) {
    for (const q of this.mates(p)) {
      if (!q.free) this.freeBody(q);
      if (q.hand) continue;
      q.hand = true; q.solid = q.cloth === undefined;         // the laundry waits (see settle); everything else is solid at once
      q.collider.setCollisionGroups(q.limp || !q.solid ? LIMP : HAND);
    }
    this.tune(p);
  }
  // The laundry is inside the drum when the drum is lifted out, and two solid bodies that begin inside one another
  // are thrown apart. So a towel that has been let loose touches only the floor until it is clear of other parts.
  settle() {
    for (const p of this.bodies) if (p.hand && !p.solid && !this.blocked(p)) { p.solid = true; p.collider.setCollisionGroups(HAND); }
  }
  blocked(p) {
    const co = p.collider; let hit = false;
    this.world.intersectionsWithShape(co.translation(), co.rotation(), co.shape, (other) => {
      const q = this.byCollider.get(other.handle);
      // not in the way: wire and rubber, its own shaft or housing, and a later part that is itself waiting (it waits for this one)
      if (!q || q === p || q.limp || q.axleTo === p.name || p.axleTo === q.name || (q.hand && !q.solid && q.id > p.id)) return true;
      hit = true; return false;
    }, undefined, FREED, co);
    return hit;
  }
  tune(p) {
    const held = !!this.hold && this.hold.part === p, g = this.gravity;
    // (a part left floating goes to sleep, and changing its gravity does not wake it by itself)
    for (const q of this.mates(p)) { q.body.setGravityScale(g ? 1 : 0, true); q.body.setLinearDamping(held ? 0.2 : g ? 0.12 : 2.4); q.body.setAngularDamping(held ? 5 : g ? 0.9 : 2.4); q.body.wakeUp(); }
  }
  setGravity(on) { this.gravity = !!on; for (const p of this.bodies) if (p.hand) this.tune(p); }
  detach(p) {
    if (p.free) return false;
    this.constraints.detach(p, this.chassis, this.rng);
    this.take(p);
    if (p.name === 'drum') for (const c of this.bodies) if (c.cloth !== undefined && !c.free) this.take(c);   // the load drops out with it
    if (this.onDetach) this.onDetach(p, this.hold && this.hold.part === p ? this.hold.anchor : null);
    return true;
  }
  pull() {
    const h = this.hold; if (!h) return;
    const p = h.part, b = p.body, t = b.translation(), r = b.rotation(), a = quatRotate([r.x, r.y, r.z, r.w], h.local);
    const ax = t.x + a[0], ay = t.y + a[1], az = t.z + a[2], dx = h.target[0] - ax, dy = h.target[1] - ay, dz = h.target[2] - az;
    h.anchor = [ax, ay, az]; h.stretch = Math.hypot(dx, dy, dz);
    if (!p.free) {
      const swinging = p.name === 'door' && this.constraints.hinge.alive;
      if (h.stretch > (swinging ? Math.max(6, h.pull * 3) : h.pull)) this.detach(p);
      else if (!swinging) return;                             // still mounted: nothing moves until it lets go
    }
    // spring on the held point, as an impulse there, so a part held off-centre swings from the hand
    const m = b.mass(), c = b.worldCom(), v = b.linvel(), w = b.angvel(), rx = ax - c.x, ry = ay - c.y, rz = az - c.z;
    const vx = v.x + w.y * rz - w.z * ry, vy = v.y + w.z * rx - w.x * rz, vz = v.z + w.x * ry - w.y * rx, wn = 14;
    let fx = wn * wn * dx - 2 * wn * vx, fy = wn * wn * dy - 2 * wn * vy, fz = wn * wn * dz - 2 * wn * vz;
    const f = Math.hypot(fx, fy, fz), cap = 5000; if (f > cap) { fx *= cap / f; fy *= cap / f; fz *= cap / f; }
    b.applyImpulseAtPoint({ x: fx * m * DT, y: fy * m * DT, z: fz * m * DT }, { x: ax, y: ay, z: az }, true);
  }

  // scale: simulation seconds per second of the show. 1 is normal, 0.15 a slow-motion blast, 0 a freeze frame
  // (nothing moves, but events still land and the camera, which is not stepped here, keeps going), above 1 a
  // fast-forward, taken in sub-steps no longer than a normal one. The same scales in the same order always give
  // the same poses.
  step(bus, scale = 1) {
    const frame = this.frame++, n = Math.max(1, Math.ceil(scale - 1e-9)), dt = (DT * scale) / n;
    this.lag += DT - DT * scale;
    // the gravity track: the room's gravity itself changes, and whatever was at rest has to be told
    const gs = bus.gravity ?? 1;
    if (gs !== this.gScale) { this.gScale = gs; this.world.gravity = { x: 0, y: GRAVITY * gs, z: 0 }; for (const p of this.bodies) if (p.free && p.body.isSleeping()) p.body.wakeUp(); }
    if (!(scale > 0)) { for (const p of this.bodies) this.remember(p); return; }
    for (let i = 0; i < n; i++) {
      // the simulation clock; while it has never been dilated it is exactly the song's, frame for frame
      const t = this.lag === 0 ? bus.t : bus.t - this.lag - (n - 1 - i) * dt, tick = this.lag === 0 ? frame : Math.floor(t * FPS + 1e-6);
      const rattle = tick !== this.tick && tick % 2 === 0; this.tick = tick;
      this.advance(bus, dt, t, frame, rattle);
    }
  }
  remember(p) { const t = p.body.translation(), r = p.body.rotation(), a = p.prev || (p.prev = new Float64Array(7)); a[0] = t.x; a[1] = t.y; a[2] = t.z; a[3] = r.x; a[4] = r.y; a[5] = r.z; a[6] = r.w; }
  advance(bus, dt, t, frame, rattle) {
    const c = this.chassis;
    // where everything was before this step, so a frame drawn between two steps can show the pose in between
    for (const p of this.bodies) this.remember(p);
    c.update(bus, dt, this.rng, frame, t, rattle);
    if (this.jolts.size) this.stepJolts(dt);
    if (c.active) {
      this.chassisBody.setNextKinematicTranslation({ x: c.pos[0], y: c.pos[1], z: c.pos[2] });
      this.chassisBody.setNextKinematicRotation({ x: c.quat[0], y: c.quat[1], z: c.quat[2], w: c.quat[3] });
      const on = sm(0.05, 0.45, bus.values.bass);
      for (const p of this.bodies) {
        if (!p.kinematic) continue;
        let lp = p.home, lq = null;
        if (p.cloth !== undefined) { const cl = clothPose(p.cloth, c.drumAngle, on); lp = cl.pos; lq = quatFromRotVec(...cl.rot); }
        const j = this.jolts.size ? this.jolts.get(p) : null;
        if (j) { lp = [lp[0] + j.x[0], lp[1] + j.x[1], lp[2] + j.x[2]]; const jq = quatFromRotVec(j.r[0], j.r[1], j.r[2]); lq = lq ? quatMul(jq, lq) : jq; }
        const w = quatRotate(c.quat, lp), q = lq ? quatMul(c.quat, lq) : c.quat;
        p.body.setNextKinematicTranslation({ x: c.pos[0] + w[0], y: c.pos[1] + w[1], z: c.pos[2] + w[2] });
        p.body.setNextKinematicRotation({ x: q[0], y: q[1], z: q[2], w: q[3] });
      }
    }
    this.constraints.update(bus, c, this.rng, frame, rattle, dt / DT);
    if (c.active && (this.jolts.size || this.joltsLeft)) { this.constraints.applyJolts(this.jolts); this.joltsLeft = false; }
    this.blast.update(dt, c, bus.fields);
    this.settle(); this.pull();
    this.world.timestep = dt; this.world.step();
  }

  // --- read-outs ---
  doorAngle() { const r = this.machine.byName.door.body.rotation(); return 2 * Math.atan2(r.y, r.w); }
  drumRpm() { const b = this.machine.byName.drum.body, w = b.angvel(), r = b.rotation(), z = quatRotate([r.x, r.y, r.z, r.w], [0, 0, 1]); return (w.x * z[0] + w.y * z[1] + w.z * z[2]) * 60 / TAU; }
  loose() { let n = 0; for (const p of this.bodies) if (p.hand) n++; return n; }
  // order-independent digest of every body's pose, for determinism checks
  digest() {
    let h = 0;
    for (const p of this.bodies) { const t = p.body.translation(), r = p.body.rotation(); h += t.x * 1.1 + t.y * 2.3 + t.z * 3.7 + r.x * 5.3 + r.y * 7.9 + r.z * 11.1 + r.w * 13.7; }
    return h;
  }
}
