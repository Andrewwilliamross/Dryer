// The explosion and what follows it. At the blast every body becomes dynamic and gets a radial impulse and a
// spin; gravity and the floor act on it. A damped spring then fades in and carries each part to its place in the
// exploded view, and at reassembly a stiffer one carries it home.
//
// A part the operator has picked up (p.hand) is left alone by the exploded-view spring until it is called back.
import { sm, quatRotate, quatErrorVec } from '../core/math.js';
import { DIM } from '../parts/MeshFactory.js';

const held = (p, keep) => !!keep && (p === keep || p.axleTo === keep.name);   // what is in the operator's hand stays there

export class BlastController {
  constructor(R, bodies, freeBody) { this.R = R; this.bodies = bodies; this.freeBody = freeBody; this.mode = 'idle'; this.age = 0; }

  trigger(chassis, keep) {
    for (const p of this.bodies) {
      if (held(p, keep)) continue;
      const b = p.body;
      this.freeBody(p); p.hand = p.solid = false;
      const v = b.linvel();
      b.setLinvel({ x: v.x * 0.3 + chassis.vel[0] + p.v0[0], y: Math.max(0, v.y * 0.3) + p.v0[1], z: v.z * 0.3 + chassis.vel[2] + p.v0[2] }, true);
      if (!p.spin) b.setAngvel({ x: p.w0[0], y: p.w0[1], z: p.w0[2] }, true);
      b.setLinearDamping(0.45); b.setAngularDamping(0.05);
    }
    this.mode = 'explode'; this.age = 0;
  }

  // The exploded view without the explosion: everything is let go and floats out to its place. When the machine
  // is already apart, this calls back whatever was carried off or dropped.
  form(keep) {
    for (const p of this.bodies) {
      if (held(p, keep)) continue;
      this.freeBody(p); p.hand = p.solid = false; p.body.setLinearDamping(0.45); p.body.setAngularDamping(0.05);
    }
    if (this.mode !== 'explode') { this.mode = 'explode'; this.age = 0.35; }
  }

  reassemble() {
    for (const p of this.bodies) { p.hand = p.solid = false; p.body.setGravityScale(0, true); p.body.setLinearDamping(0); p.body.setAngularDamping(0.05); this.freeBody(p, false); }
    this.mode = 'reassemble'; this.age = 0;
  }

  update(dt, chassis) {
    if (this.mode === 'idle') return;
    this.age += dt;
    const explode = this.mode === 'explode';
    const gAll = explode ? sm(0.35, 2.2, this.age) : 1;
    for (const p of this.bodies) {
      if (p.hand) continue;
      const b = p.body;
      let g = gAll, wn = 2.4, zeta = 0.8, tg = p.tg, tq = p.tq;
      if (explode) b.setGravityScale(1 - g, true);
      else { g = sm(0, 0.5, this.age - p.stag); wn = 5; zeta = 1; tg = p.homePos; tq = p.homeQuat; if (g <= 0) continue; }
      // linear spring-damper, applied as a velocity change
      const x = b.translation(), v = b.linvel(), k = g * dt;
      b.setLinvel({
        x: v.x + k * (wn * wn * (tg[0] - x.x) - 2 * zeta * wn * v.x),
        y: v.y + k * (wn * wn * (tg[1] - x.y) - 2 * zeta * wn * v.y),
        z: v.z + k * (wn * wn * (tg[2] - x.z) - 2 * zeta * wn * v.z),
      }, true);
      if (p.axleTo) continue; // the rotor's orientation belongs to its shaft joint
      // angular spring-damper
      const r = b.rotation(), q = [r.x, r.y, r.z, r.w], w = b.angvel(), wa = explode ? 3 : 5;
      let e, wx = w.x, wy = w.y, wz = w.z, spinAdd = [0, 0, 0];
      if (p.spin && explode) {
        // parts that turn only have their axis steered; about the axis they keep spinning at the driven rate
        const zc = quatRotate(q, [0, 0, 1]), zt = quatRotate(tq, [0, 0, 1]);
        e = [zc[1] * zt[2] - zc[2] * zt[1], zc[2] * zt[0] - zc[0] * zt[2], zc[0] * zt[1] - zc[1] * zt[0]];
        const along = wx * zc[0] + wy * zc[1] + wz * zc[2];
        const rate = p.spin === 'drum' ? chassis.drumW : p.spin === 'roller' ? -chassis.drumW * DIM.DR / 1.5 * 0.35 : chassis.motorW;
        wx -= along * zc[0]; wy -= along * zc[1]; wz -= along * zc[2];
        const na = along + g * (rate - along) * 3 * dt;
        spinAdd = [zc[0] * na, zc[1] * na, zc[2] * na];
      } else e = quatErrorVec(q, tq);
      b.setAngvel({
        x: wx + k * (wa * wa * e[0] - 2 * wa * wx) + spinAdd[0],
        y: wy + k * (wa * wa * e[1] - 2 * wa * wy) + spinAdd[1],
        z: wz + k * (wa * wa * e[2] - 2 * wa * wz) + spinAdd[2],
      }, true);
    }
  }

  // fraction of parts within half a unit of where the spring is taking them
  settled() {
    let n = 0;
    for (const p of this.bodies) { const x = p.body.translation(), tg = this.mode === 'reassemble' ? p.homePos : p.tg; if (Math.hypot(x.x - tg[0], x.y - tg[1], x.z - tg[2]) < 0.5) n++; }
    return n / this.bodies.length;
  }

  // largest distance of any part from its current target, for tests and the HUD
  error() {
    let m = 0;
    for (const p of this.bodies) {
      const x = p.body.translation(), tg = this.mode === 'reassemble' ? p.homePos : p.tg;
      m = Math.max(m, Math.hypot(x.x - tg[0], x.y - tg[1], x.z - tg[2]));
    }
    return m;
  }
}
