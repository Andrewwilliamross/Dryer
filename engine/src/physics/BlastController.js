// The explosion and what follows it. At the blast every body becomes dynamic and gets a radial impulse and a
// spin; gravity and the floor act on it. A damped spring then fades in and carries each part to its place in the
// exploded view, and at reassembly a stiffer one carries it home.
//
// A part the operator has picked up (p.hand) is left alone by the exploded-view spring until it is called back.
//
// While the machine is apart, force fields can play on the floating parts (update's `fields`, which the director
// fills from the music, frame by frame). They never take a part out of the spring's keeping, so nothing leaves:
//
//   radial   { s, gain, reach, parts }              a push away from the middle of the exploded view (s < 0: toward it).
//                                                   It fades to nothing as a part gets `reach` from its place.
//   swirl    { s, speed, parts }                    the parts' places turn about the drum's axis, s * speed rad/s; when
//                                                   the field stops they come back the short way round
//   wave     { s, amp, wavelength, speed, heading, parts }   a sine wave travelling through the places, up and down
//   grip     0..1                                   how firmly the spring holds while fields play (a soft spring lags a beat)
//
// `parts` is a group spec (see parts/Groups.js) or nothing for every part.
import { sm, lerp, clamp, hash, sh, TAU, quatRotate, quatErrorVec } from '../core/math.js';
import { DIM } from '../parts/MeshFactory.js';

const held = (p, keep) => !!keep && (p === keep || p.axleTo === keep.name);   // what is in the operator's hand stays there

export class BlastController {
  constructor(R, bodies, freeBody, resolve = null) {
    this.R = R; this.bodies = bodies; this.freeBody = freeBody; this.mode = 'idle'; this.age = 0;
    this.resolve = resolve; this.sets = new Map();   // group spec -> Set of parts
    this.theta = 0; this.clock = 0; this.springAt = 0; this.contain = null;                  // how far the swirl has turned, and the wave's own time
    this.centre = [0, 22, 0];                        // of the exploded view: where radial pushes point from
  }
  members(spec) {
    if (spec === undefined || spec === null || !this.resolve) return null;
    const key = JSON.stringify(spec); let s = this.sets.get(key);
    if (!s) this.sets.set(key, (s = new Set(this.resolve(spec))));
    return s;
  }
  // the middle of the exploded layout (it changes with the shape of the window)
  survey() {
    const c = [0, 0, 0]; let n = 0;
    for (const p of this.bodies) if (!p.screw) { c[0] += p.tg[0]; c[1] += p.tg[1]; c[2] += p.tg[2]; n++; }
    this.centre = [c[0] / n, c[1] / n, c[2] / n];
    const d = this.bodies.find((p) => p.name === 'drum');
    this.axis = d ? quatRotate(d.tq, [0, 0, 1]) : [0, 0, 1]; this.hub = d ? d.tg : this.centre;
  }
  // where a part's place is while the swirl and the wave play
  place(p, F) {
    let tg = p.tg;
    const wv = F.wave;
    if (this.theta !== 0 && (!this.swirlSet || this.swirlSet.has(p))) {
      const a = this.axis, h = this.hub, v = [tg[0] - h[0], tg[1] - h[1], tg[2] - h[2]], al = v[0] * a[0] + v[1] * a[1] + v[2] * a[2];
      const r = [v[0] - al * a[0], v[1] - al * a[1], v[2] - al * a[2]], rl = Math.hypot(r[0], r[1], r[2]);
      if (rl > 1e-6) {
        // a place far from the axis would be swung through the floor: its orbit is drawn in as the swirl turns
        const lim = Math.max(4, h[1] - 3), k = rl > lim ? lerp(1, lim / rl, sm(0, 0.6, Math.abs(this.theta))) : 1;
        const c = Math.cos(this.theta), s = Math.sin(this.theta), x = [a[1] * r[2] - a[2] * r[1], a[2] * r[0] - a[0] * r[2], a[0] * r[1] - a[1] * r[0]];
        tg = [h[0] + al * a[0] + k * (r[0] * c + x[0] * s), h[1] + al * a[1] + k * (r[1] * c + x[1] * s), h[2] + al * a[2] + k * (r[2] * c + x[2] * s)];
      }
    }
    if (wv && wv.s && (!this.waveSet || this.waveSet.has(p))) {
      const hd = wv.heading ?? 0, along = p.tg[2] * Math.cos(hd) + p.tg[0] * Math.sin(hd);
      tg = [tg[0], Math.max(1.2, tg[1] + wv.s * (wv.amp ?? 5) * Math.sin((TAU * along) / (wv.wavelength ?? 60) - (wv.speed ?? 4) * this.clock)), tg[2]];
    }
    return tg;
  }

  // opts.free: no spring at all, the parts fly and fall as thrown until form() or reassemble() is called;
  // opts.springDelay: the spring that gathers them into the exploded view waits this many seconds (of the parts'
  // own time, so slow motion stretches it). Without either, the spring starts to take hold after a third of a second.
  trigger(chassis, keep, opts = null) {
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
    this.springAt = opts && opts.free ? Infinity : opts && opts.springDelay > 0 ? +opts.springDelay : 0;
    this.setContain(opts && opts.contain);
  }
  // A held explosion: a soft wall, a sphere of `radius` round `centre`, that the debris of a blast cannot leave, and air
  // thick enough (`drag`, per second) that what the blast throws slows and hangs. A part that reaches the wall is eased
  // back without a bounce, so with gravity low or off the cloud stays where the camera can hold it.
  // contain: a radius, or { radius, centre: [x, y, z], drag }; nothing takes the wall away.
  setContain(c) {
    if (!c) { this.contain = null; return; }
    const o = typeof c === 'number' ? { radius: c } : c;
    this.contain = { r: Math.max(8, +o.radius || 60), c: Array.isArray(o.centre) ? o.centre.slice(0, 3) : [0, 34, 0], drag: Math.max(0, o.drag ?? 1.2) };
  }
  // A further explosion in a machine that is already apart: every loose part is pushed away from `origin` (the middle
  // of the cloud unless given), on top of whatever it was doing, harder the nearer it is. Nothing is reset: not the
  // spring, not the spins, not the age. power: 1 is about a third of the first blast. Returns the origin.
  shock({ power = 0.5, origin = null, reach = 90, spin = 0.5, contain } = {}, keep = null) {
    if (this.mode !== 'explode') return null;
    if (contain !== undefined) this.setContain(contain);
    let o = Array.isArray(origin) ? origin : null;
    if (!o) { o = [0, 0, 0]; let n = 0; for (const p of this.bodies) if (!p.screw) { const t = p.body.translation(); o[0] += t.x; o[1] += t.y; o[2] += t.z; n++; } o = o.map((x) => x / Math.max(1, n)); }
    for (const p of this.bodies) {
      if (held(p, keep) || p.hand) continue;
      const b = p.body, t = b.translation(), v = b.linvel(); let d = [t.x - o[0], t.y - o[1], t.z - o[2]], dl = Math.hypot(d[0], d[1], d[2]);
      if (dl < 2) { d = p.v0; dl = Math.hypot(d[0], d[1], d[2]) || 1; }   // at the heart of it: the way the first blast threw it
      const k = (power * (p.screw ? 34 : 24) * (0.7 + 0.6 * hash(p.seed + 21)) * clamp(1 - dl / (reach * 1.6), 0.25, 1)) / dl;
      b.setLinvel({ x: v.x + d[0] * k, y: v.y + d[1] * k, z: v.z + d[2] * k }, true);
      if (!p.spin && !p.axleTo && spin) { const w = b.angvel(), a = power * spin * 2.5; b.setAngvel({ x: w.x + sh(p.seed + 22) * a, y: w.y + sh(p.seed + 23) * a, z: w.z + sh(p.seed + 24) * a }, true); }
      b.wakeUp();
    }
    return o;
  }
  // how far the exploded view's spring has taken hold, 0..1 (1 while reassembling or whole)
  engaged() { return this.mode === 'explode' ? sm(0.35, 2.2, this.age - (this.springAt || 0)) : 1; }

  // The exploded view without the explosion: everything is let go and floats out to its place. When the machine
  // is already apart, this calls back whatever was carried off or dropped.
  form(keep) {
    for (const p of this.bodies) {
      if (held(p, keep)) continue;
      this.freeBody(p); p.hand = p.solid = false; p.body.setLinearDamping(0.45); p.body.setAngularDamping(0.05);
    }
    if (this.mode !== 'explode') { this.mode = 'explode'; this.age = 0.35; this.springAt = 0; }
    else if (this.age - (this.springAt || 0) < 0.35) this.springAt = this.age - 0.35;   // parts still in free flight: the spring takes hold now
  }

  reassemble() {
    for (const p of this.bodies) { p.hand = p.solid = false; p.body.setGravityScale(0, true); p.body.setLinearDamping(0); p.body.setAngularDamping(0.05); this.freeBody(p, false); }
    this.mode = 'reassemble'; this.age = 0; this.contain = null;
  }

  update(dt, chassis, fields = null) {
    if (this.mode === 'idle') return;
    this.age += dt;
    const explode = this.mode === 'explode';
    const gAll = explode ? sm(0.35, 2.2, this.age - (this.springAt || 0)) : 1;
    // --- force fields on the exploded view
    const F = explode && fields ? fields : null, sw = F && F.swirl, turning = sw && sw.s ? sw.s * (sw.speed ?? 0.6) : 0;
    if (turning) this.theta += turning * dt;
    else if (this.theta !== 0) {                              // let go: back to where the places really are, the short way
      this.theta -= TAU * Math.round(this.theta / TAU); this.theta *= Math.exp(-dt * 2.2);
      if (Math.abs(this.theta) < 1e-3) this.theta = 0;
    }
    const live = F || (explode && this.theta !== 0);
    if (live) {
      this.clock += dt; this.survey();
      if (sw && sw.parts !== undefined) this.swirlSet = this.members(sw.parts); else if (F) this.swirlSet = this.members('fasteners');
      this.waveSet = F && F.wave ? this.members(F.wave.parts) : null;
    }
    const FX = live ? F || {} : null, rad = F && F.radial && F.radial.s ? F.radial : null, radSet = rad ? this.members(rad.parts) : null, grip = F ? clamp(F.grip ?? 0, 0, 1) : 0;
    const wall = explode ? this.contain : null;
    for (const p of this.bodies) {
      if (p.hand) continue;
      const b = p.body;
      let g = gAll, wn = 2.4, zeta = 0.8, tg = p.tg, tq = p.tq;
      if (FX) { tg = this.place(p, FX); if (grip > 0) { wn = lerp(2.4, 7.5, grip * g); zeta = lerp(0.8, 0.7, grip * g); } }
      if (explode) b.setGravityScale(1 - g, true);
      else { g = sm(0, 0.5, this.age - p.stag); wn = 5; zeta = 1; tg = p.homePos; tq = p.homeQuat; if (g <= 0) continue; }
      // linear spring-damper, applied as a velocity change
      const x = b.translation(), v = b.linvel(), k = g * dt;
      let px = 0, py = 0, pz = 0;
      if (wall && g < 1) {
        // a held explosion: thick air everywhere, and past the wall a critically damped pull back in
        const c = wall.c, d = [x.x - c[0], x.y - c[1], x.z - c[2]], dl = Math.hypot(d[0], d[1], d[2]), over = dl - wall.r * 0.8, q = -wall.drag * (1 - g) * dt;
        px += v.x * q; py += v.y * q; pz += v.z * q;
        if (over > 0 && dl > 1e-3) {
          const n = [d[0] / dl, d[1] / dl, d[2] / dl], vo = v.x * n[0] + v.y * n[1] + v.z * n[2], a = -(22 * Math.min(over, wall.r) + 9.4 * vo) * (1 - g) * dt;
          px += n[0] * a; py += n[1] * a; pz += n[2] * a;
        }
      }
      if (rad && (!radSet || radSet.has(p))) {
        // straight away from the middle of the exploded view; nothing once the part is `reach` out of its place
        const c = this.centre, d = [p.tg[0] - c[0], p.tg[1] - c[1], p.tg[2] - c[2]], dl = Math.hypot(d[0], d[1], d[2]);
        if (dl > 1e-3) {
          const out = ((x.x - tg[0]) * d[0] + (x.y - tg[1]) * d[1] + (x.z - tg[2]) * d[2]) / dl, reach = rad.reach ?? 12;
          const a = (rad.gain ?? 900) * rad.s * clamp(1 - (rad.s > 0 ? out : -out) / reach, 0, 1) * g * dt / dl;
          px = d[0] * a; py = d[1] * a; pz = d[2] * a;
        }
      }
      b.setLinvel({
        x: v.x + k * (wn * wn * (tg[0] - x.x) - 2 * zeta * wn * v.x) + px,
        y: v.y + k * (wn * wn * (tg[1] - x.y) - 2 * zeta * wn * v.y) + py,
        z: v.z + k * (wn * wn * (tg[2] - x.z) - 2 * zeta * wn * v.z) + pz,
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
