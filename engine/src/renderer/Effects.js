// Sparks, smoke, the fireball, the shock ring and the floor scorch.
// Particles live in fixed pools that are stepped at the physics rate with a seeded generator (so a frame is
// reproducible), and are drawn on the GPU: sparks and rings as line segments, smoke and fire as instanced
// camera-facing discs with grain.
import * as THREE from 'three';
import { TL, DT } from '../core/timeline.js';
import { sm, sh, hash, lerp, TAU, mulberry32, quatRotate } from '../core/math.js';
import { lineMaterial, puffMaterial } from './AsciiShader.js';
import { LAYER } from './AsciiRenderer.js';

const MAX_SEG = 2600, MAX_PUFF = 360;
const SRC = [[0, 37, -13], [9, 37, -12], [-13.6, 8, 5], [0, 25.5, 16.5], [-9, 37, -13]];   // where smoke and arcs escape the cabinet
const STACK = ['back', 'ductR', 'bulkR', 'drum', 'bulkF', 'cover', 'gasket', 'door'];       // the exploded view's centre line

export class Effects {
  constructor(scene, shared, machine) {
    this.machine = machine;
    // dynamic line buffer
    const g = this.lineGeo = new THREE.BufferGeometry();
    this.pos = new Float32Array(MAX_SEG * 6); this.lum = new Float32Array(MAX_SEG * 2);
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('lum', new THREE.BufferAttribute(this.lum, 1).setUsage(THREE.DynamicDrawUsage));
    const lines = new THREE.LineSegments(g, lineMaterial(shared)); lines.frustumCulled = false; lines.layers.set(LAYER.LINE); scene.add(lines);
    // floor tick marks, static
    const fp = [], fl = [];
    for (let x = -96; x <= 96; x += 12) for (let z = -96; z <= 96; z += 12) { fp.push(x - 1.4, 0, z, x + 1.4, 0, z, x, 0, z - 1.4, x, 0, z + 1.4); fl.push(0.26, 0.26, 0.26, 0.26); }
    const fg = new THREE.BufferGeometry(); fg.setAttribute('position', new THREE.Float32BufferAttribute(fp, 3)); fg.setAttribute('lum', new THREE.Float32BufferAttribute(fl, 1));
    const floor = this.floor = new THREE.LineSegments(fg, lineMaterial(shared)); floor.layers.set(LAYER.LINE); scene.add(floor);
    this.show = { grid: true, scorch: true, ring: true };
    // puffs
    const pg = this.puffGeo = new THREE.InstancedBufferGeometry();
    pg.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3)); pg.setIndex([0, 1, 2, 0, 2, 3]);
    this.pCenter = new Float32Array(MAX_PUFF * 3); this.pParam = new Float32Array(MAX_PUFF * 3);
    pg.setAttribute('iCenter', new THREE.InstancedBufferAttribute(this.pCenter, 3).setUsage(THREE.DynamicDrawUsage));
    pg.setAttribute('iParam', new THREE.InstancedBufferAttribute(this.pParam, 3).setUsage(THREE.DynamicDrawUsage));
    const puffs = new THREE.Mesh(pg, puffMaterial()); puffs.frustumCulled = false; puffs.layers.set(LAYER.PUFF); scene.add(puffs);
    this.reset();
  }

  reset() { this.rng = mulberry32(0xf1a5e); this.sparks = []; this.puffs = []; this.blastAge = -1; this.formAge = -1; this.flash = 0; this.flashAge = 0; this.smokeAcc = 0; this.arcN = 0; this.sparkCount = 0; this.shocks = 0; }

  // what is drawn on the floor: { grid, scorch, ring }, each true unless false; nothing puts all three back.
  // Only the drawing changes: the floor the parts land on is the physics world's, and stays.
  setFloor(f) { this.show = { grid: !f || f.grid !== false, scorch: !f || f.scorch !== false, ring: !f || f.ring !== false }; this.floor.visible = this.show.grid; }
  // a further explosion in the debris: a smaller fireball and a burst of sparks at `at`, and a share of the flash
  shock(power = 0.5, at = [0, 30, 0]) {
    const r = this.rng, n = Math.round(70 * Math.min(2, power)), m = Math.round(10 * Math.min(2, power)); this.flash = Math.max(this.flash, Math.min(0.4, 0.26 * power)); this.flashAge = Math.max(0, -Math.log(Math.max(this.flash, 0.01)) / 7);
    for (let i = 0; i < n; i++) { const a = r() * TAU, e = (r() * 2 - 1) * 1.4, sp = (40 + 110 * r()) * Math.sqrt(power); this.sparks.push({ p: at.slice(), v: [Math.cos(a) * Math.cos(e) * sp, Math.sin(e) * sp + 12, Math.sin(a) * Math.cos(e) * sp], age: 0, life: 0.4 + 1.1 * r(), drag: 1.8, g: -30 }); }
    for (let i = 0; i < m && this.puffs.length < MAX_PUFF; i++) { const a = r() * TAU, e = (r() * 2 - 1) * 1.2, sp = (18 + 50 * r()) * Math.sqrt(power); this.puffs.push({ p: at.slice(), v: [Math.cos(a) * Math.cos(e) * sp, Math.sin(e) * sp, Math.sin(a) * Math.cos(e) * sp], age: 0, life: 6, fire: true, seed: r() * 64 }); }
    this.sparkCount += n; this.shocks = (this.shocks || 0) + 1;
  }
  // --- emitters ---
  // a few sparks where a part was pulled off its mount
  sparkAt(p, n = 10) {
    const r = this.rng;
    for (let i = 0; i < n; i++) this.sparks.push({ p: p.slice(), v: [(r() * 2 - 1) * 18, 6 + r() * 20, (r() * 2 - 1) * 18], age: 0, life: 0.45, drag: 0, g: -90 });
    this.sparkCount += n;
  }
  // the machine is whole again mid-song: the scorch, the shock ring and the centre line go; sparks and smoke in the air stay
  rearm() { this.blastAge = -1; this.formAge = -1; }
  // the exploded view was formed without a blast: draw its centre line, but no scorch and no shock ring
  form() { this.formAge = 0; }
  spark(n, chassis) {
    const r = this.rng, s = SRC[(this.arcN++ * 2) % 3], o = quatRotate(chassis.quat, s), p = [chassis.pos[0] + o[0], chassis.pos[1] + o[1], chassis.pos[2] + o[2]];
    for (let i = 0; i < n; i++) this.sparks.push({ p: p.slice(), v: [(r() * 2 - 1) * 22, 10 + r() * 26, (r() * 2 - 1) * 22], age: 0, life: 0.55, drag: 0, g: -90 });
    this.sparkCount += n;
  }
  blast() {
    const r = this.rng; this.blastAge = 0; this.flash = 1; this.flashAge = 0;
    for (let i = 0; i < 280; i++) { const a = r() * TAU, e = (r() * 2 - 1) * 1.3, sp = 60 + 170 * r(); this.sparks.push({ p: [0, 14, 0], v: [Math.cos(a) * Math.cos(e) * sp, Math.sin(e) * sp + 45, Math.sin(a) * Math.cos(e) * sp], age: 0, life: 0.5 + 1.9 * r(), drag: 1.6, g: -52 }); }
    for (let i = 0; i < 48; i++) { const a = r() * TAU, e = (r() * 2 - 1) * 1.1, sp = 25 + 80 * r(); this.puffs.push({ p: [0, 14, 0], v: [Math.cos(a) * Math.cos(e) * sp, Math.abs(Math.sin(e)) * sp * 0.9 + 10, Math.sin(a) * Math.cos(e) * sp], age: 0, life: 14, fire: true, seed: r() * 64 }); }
    this.sparkCount += 280;
  }

  // scale: as PhysicsWorld.step. Particles live on the simulation clock, so they slow and freeze with the parts;
  // the white flash of the blast is the camera's, and fades on the song's clock whatever the physics is doing.
  step(bus, chassis, scale = 1) {
    const v = bus.values, r = this.rng, dt = DT * scale;
    if (this.flash > 0) { this.flashAge += DT; this.flash = Math.exp(-this.flashAge * 7); if (this.flash < 0.01) this.flash = 0; }
    if (!(scale > 0)) return;
    // smoke: vocals, harmony and air open the taps; stress makes it thicker
    const smoke = chassis.active ? v.air * (0.5 + 0.25 * v.vocals + 0.25 * v.other_harm) : 0;
    this.smokeAcc += smoke * 34 * dt;
    while (this.smokeAcc >= 1 && this.puffs.length < MAX_PUFF) {
      this.smokeAcc--; const s = SRC[Math.floor(r() * SRC.length)], o = quatRotate(chassis.quat, s);
      this.puffs.push({ p: [chassis.pos[0] + o[0] + (r() * 2 - 1) * 2, chassis.pos[1] + o[1] + 1, chassis.pos[2] + o[2] + (r() * 2 - 1) * 2], v: [0, 7.5, -2], age: 0, life: 2.6, fire: false, k: 0.42 * (0.4 + 0.6 * v.stress), seed: r() * 64, ph: r() * TAU });
    }
    // sparks: a steady crackle while the snare channel is up
    if (chassis.active && r() < 0.35 * scale * v.snare) this.spark(3, chassis);
    for (const s of this.sparks) {
      s.age += dt; s.v[1] += s.g * dt; const d = Math.exp(-s.drag * dt);
      for (let k = 0; k < 3; k++) { s.v[k] *= d; s.p[k] += s.v[k] * dt; }
      if (s.p[1] < 0.1) { s.p[1] = 0.1; s.v[1] = Math.abs(s.v[1]) * 0.5; }
    }
    this.sparks = this.sparks.filter((s) => s.age < s.life);
    for (const p of this.puffs) {
      p.age += dt;
      if (p.fire) { const d = Math.exp(-2.2 * dt); for (let k = 0; k < 3; k++) { p.v[k] *= d; p.p[k] += p.v[k] * dt; } p.p[1] += 2.2 * dt; }
      else { p.p[0] += Math.cos(p.age * 2 + p.ph) * 2.4 * dt; p.p[1] += p.v[1] * dt; p.p[2] += p.v[2] * dt; }
    }
    this.puffs = this.puffs.filter((p) => p.age < p.life);
    if (this.blastAge >= 0) this.blastAge += dt;
    if (this.formAge >= 0) this.formAge += dt;
  }

  // --- write the pools into the GPU buffers ---
  // alpha < 1: the frame falls between two steps, and the particles are drawn that far along their last move.
  // tether: [from, to] world points, the stretched spring between a held part and the cursor.
  sync(t, alpha = 1, tether = null) {
    let n = 0; const P = this.pos, L = this.lum, back = (1 - alpha) * DT;
    const seg = (a, b, c, d, e, f, l) => { if (n >= MAX_SEG) return; P.set([a, b, c, d, e, f], n * 6); L[n * 2] = L[n * 2 + 1] = l; n++; };
    for (const s of this.sparks) {
      const k = 0.035 + (s.drag ? 0.01 : 0), x = s.p[0] - s.v[0] * back, y = back ? Math.max(0.05, s.p[1] - s.v[1] * back) : s.p[1], z = s.p[2] - s.v[2] * back;
      seg(x, y, z, x - s.v[0] * k, Math.max(0.05, y - s.v[1] * k), z - s.v[2] * k, 1 - 0.7 * s.age / s.life);
    }
    if (tether) {
      const [a, b] = tether, len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), m = Math.max(2, Math.min(40, Math.round(len / 0.9)));
      for (let i = 0; i < m; i += 2) { const u = i / m, w = (i + 1) / m; seg(lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u), lerp(a[0], b[0], w), lerp(a[1], b[1], w), lerp(a[2], b[2], w), 0.95); }
    }
    if (this.blastAge >= 0) {
      const a = Math.max(0, this.blastAge - back), f = Math.min(1, a * 8) * (1 - sm(TL.T_RE + 3, TL.T_END, t));
      if (this.show.scorch) for (let i = 0; i < 28; i++) { const an = (i / 28) * TAU + sh(i) * 0.1, r0 = 5 + 4 * hash(i + 1), r1 = 14 + 22 * hash(i + 2); seg(r0 * Math.cos(an), 0.02, r0 * Math.sin(an), r1 * Math.cos(an), 0.02, r1 * Math.sin(an), 0.42 * f); }
      const R = 10 + 170 * (1 - Math.exp(-a * 2.6)), rl = 0.9 * Math.exp(-a * 2.2);
      if (rl > 0.02 && this.show.ring) for (let i = 0; i < 72; i++) { const a0 = (i / 72) * TAU, a1 = ((i + 1) / 72) * TAU; seg(R * Math.cos(a0), 0.05, R * Math.sin(a0), R * Math.cos(a1), 0.05, R * Math.sin(a1), rl); }
    }
    // dashed centre line through the exploded stack
    const apart = Math.max(this.blastAge, this.formAge), fa = apart >= 0 ? sm(2.5, 5.4, apart) * (1 - sm(TL.T_RE, TL.T_RE + 1, t)) * (this.axis ?? 1) : 0;
    if (fa > 0.01) {
      const c = STACK.map((nm) => this.machine.byName[nm].group.localToWorld(new THREE.Vector3(...this.machine.byName[nm].c)));
      for (let i = 0; i < c.length - 1; i++) for (let k = 0; k < 12; k += 2) { const u = c[i].clone().lerp(c[i + 1], k / 12), w = c[i].clone().lerp(c[i + 1], (k + 1.1) / 12); seg(u.x, u.y, u.z, w.x, w.y, w.z, 0.5 * fa); }
    }
    this.lineGeo.setDrawRange(0, n * 2); this.lineGeo.attributes.position.needsUpdate = true; this.lineGeo.attributes.lum.needsUpdate = true;
    let m = 0;
    for (const p of this.puffs) {
      if (m >= MAX_PUFF) break; const a = Math.max(0, p.age - back); let rad, k;
      if (p.fire) { rad = 4 + 15 * (1 - Math.exp(-1.8 * a)); k = 0.95 * Math.exp(-2.6 * a) + 0.16 * Math.exp(-0.5 * a) * sm(0, 0.3, a); }
      else { rad = 1.6 + 3.2 * a; k = p.k * Math.sin((Math.PI * a) / p.life); }
      if (k < 0.004) continue;
      if (back) this.pCenter.set([p.p[0] - (p.fire ? p.v[0] * back : 0), p.p[1] - p.v[1] * back, p.p[2] - p.v[2] * back], m * 3); else this.pCenter.set(p.p, m * 3);
      this.pParam.set([rad, k, p.seed], m * 3); m++;
    }
    this.puffGeo.instanceCount = m; this.puffGeo.attributes.iCenter.needsUpdate = true; this.puffGeo.attributes.iParam.needsUpdate = true;
  }
}
