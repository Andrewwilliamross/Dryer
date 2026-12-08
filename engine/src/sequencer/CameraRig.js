// Camera choreography: Assembled -> Build-Up -> Explosion -> Inspection Tour -> Reassembly, as smooth keyframes,
// with shake and sway hooks driven from the signal bus. Also owns the framing maths (how far back the camera
// must sit for the machine, and for the exploded layout, to fill a given character grid), and the free camera:
// the same orbit parameters, moved by hand instead of by the keyframes.
//
// A choreographed pose may also carry a lens and a tilt: `fov` scales the field of view (1 is the stock lens, 1.5 a
// wide angle half as long, 0.7 a long lens), `roll` turns the camera about its own line of sight (radians, a Dutch
// angle), and `slab` brings the near plane up to that many inches in front of the target, which cuts away whatever
// stands between the camera and a part deep inside the machine. The free camera has none of the three.
//
// Framing is exact in both directions. frameOf() and needD() take a subject (world points and spheres) and work out
// the camera distance at which all of it sits inside the picture less a safe margin, against the horizontal and the
// vertical field of view at once, so the same pose holds its subject in a 16:9 picture and in a 9:16 one. The Tracker
// follows live parts (one part, or the whole cloud of debris) with a critically damped spring, stepped with the
// simulation, so a camera can ride on a part and a blast can be kept in frame, and stepFrame(i) stays deterministic.
import { TL, DT } from '../core/timeline.js';
import { clamp, lerp, sm, sh, xf, TAU, quatFromRotVec, quatRotate } from '../core/math.js';

const { sin, cos, min, max, abs } = Math;
const TG_ASM = [0, 19.5, 0], YAW0 = -0.7, PITCH0 = 0.3, D_ASM = 240;
const D_MIN = 12, D_MAX = 3000, PITCH_MIN = -1.45, PITCH_MAX = 1.5;
// Where the free camera starts and where F returns it: well back and low, with the machine in the lower middle of
// the picture. That leaves empty space all round it to drag in, and room above it for what the blast throws up.
const HOME = { tg: [0, 30, 0], D: D_ASM * 2.2, yaw: -0.6, pitch: 0.16, k: 0 };
const copy = (p) => ({ tg: p.tg.slice(), D: p.D, yaw: p.yaw, pitch: p.pitch, k: p.k });
const wrap = (a) => a - TAU * Math.round(a / TAU);
export const MARGIN = 0.1;                 // the safe margin a framed subject keeps from every edge, as a share of the picture
const MACHINE = { lo: [-15.5, -0.5, -16.5], hi: [15.5, 39.5, 18.5] };
const corners = (lo, hi) => Array.from({ length: 8 }, (_, c) => [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]]);
const ALIAS = { sock: 'cloth0', towel: 'cloth1' };
export const partAlias = (n) => ALIAS[n] || n;

// Follows live parts for the camera. Every simulation step it reads where the bodies are and moves its own, smoothed
// idea of them toward that: a part's centre on a critically damped spring, the debris cloud's extent quick to grow
// and slow to shrink (a blast must not outrun the frame). It is reset and replayed with the simulation.
export class Tracker {
  constructor(machine) { this.machine = machine; this.parts = machine.parts.filter((p) => !p.follow); this.names = new Set(); this.useCloud = false; this.reset();
    this.big = this.parts.filter((p) => !p.screw && p.cloth === undefined);   // the machine's own parts: not the fasteners, not the laundry
  }
  // the parts being followed stay followed across a reset, so a replay from the top follows them from the top
  reset() { this.s = new Map([...this.names].map((n) => [n, { p: null, v: [0, 0, 0] }])); this.cloud = null; }
  // where a part's middle is now, from its rigid body
  where(p) { const t = p.body.translation(), r = p.body.rotation(), v = quatRotate([r.x, r.y, r.z, r.w], p.c); return [t.x + v[0], t.y + v[1], t.z + v[2]]; }
  // the box of every part that is not a fastener, corner by corner: { lo, hi, r } with r the reach from the vertical axis through the middle
  extent() {
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9], pts = [];
    for (const p of this.big) {
      const t = p.body.translation(), r = p.body.rotation(), q = [r.x, r.y, r.z, r.w];
      for (let c = 0; c < 8; c++) { const v = quatRotate(q, [c & 1 ? p.hi[0] : p.lo[0], c & 2 ? p.hi[1] : p.lo[1], c & 4 ? p.hi[2] : p.lo[2]]), w = [t.x + v[0], t.y + v[1], t.z + v[2]]; pts.push(w); for (let i = 0; i < 3; i++) { lo[i] = min(lo[i], w[i]); hi[i] = max(hi[i], w[i]); } }
    }
    return { c: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], pts };
  }
  // The debris cloud is kept as { c, r, h, k }: its middle, how far it reaches sideways and up and down, and how square it
  // is (1: an ellipsoid holds every corner of every part; up to 1.41 for a box, which the whole machine is).
  step(dt = DT) {
    if (!this.parts[0] || !this.parts[0].body) return;
    const wn = 7;
    for (const [name, st] of this.s) {
      const x = this.where(this.machine.byName[name]);
      if (!st.p) { st.p = x; st.v = [0, 0, 0]; continue; }
      for (let i = 0; i < 3; i++) { st.v[i] += (wn * wn * (x[i] - st.p[i]) - 2 * wn * st.v[i]) * dt; st.p[i] += st.v[i] * dt; }
    }
    if (!this.useCloud) return;
    const e = this.extent(); let c = this.cloud;
    if (!c) c = this.cloud = { c: e.c.slice(), v: [0, 0, 0], r: 0, h: 0, k: 1 };
    else { const wc = 5; for (let i = 0; i < 3; i++) { c.v[i] += (wc * wc * (e.c[i] - c.c[i]) - 2 * wc * c.v[i]) * dt; c.c[i] += c.v[i] * dt; } }
    // measured from the smoothed middle, so a middle that lags never lets a part out
    let r = 1, h = 1; for (const w of e.pts) { r = max(r, Math.hypot(w[0] - c.c[0], w[2] - c.c[2])); h = max(h, abs(w[1] - c.c[1])); }
    let k = 0; for (const w of e.pts) k = max(k, Math.hypot(Math.hypot(w[0] - c.c[0], w[2] - c.c[2]) / r, (w[1] - c.c[1]) / h));
    // quick to grow (a blast must not outrun the frame), slow to shrink
    const ease = (cur, to) => (cur === 0 ? to : cur + (to - cur) * (1 - Math.exp(-dt * (to > cur ? 18 : 1.6))));
    c.r = ease(c.r, r); c.h = ease(c.h, h); c.k = k;
  }
  // start following a part (idempotent); it is on the part at once
  watch(name) { if (!this.names.has(name) && this.machine.byName[name]) { const p = this.machine.byName[name]; this.names.add(name); this.s.set(name, { p: p.body ? this.where(p) : null, v: [0, 0, 0] }); } }
  at(name) { const st = this.s.get(name); if (st && st.p) return st.p; const p = this.machine.byName[name]; return p && p.body ? this.where(p) : null; }
  // the debris cloud as points: the ellipsoid that holds every corner, cut down to the cylinder that does
  cloudPts() {
    const c = this.cloud; if (!c) return corners(MACHINE.lo, MACHINE.hi);
    const out = [];
    for (let j = -3; j <= 3; j++) { const la = (j / 3) * (Math.PI / 2), rho = min(c.r, c.k * c.r * cos(la)) * 1.03, y = c.c[1] + max(-c.h, min(c.h, c.k * c.h * sin(la))) * 1.03;
      for (let i = 0; i < 12; i++) { const a = (i / 12) * TAU; out.push([c.c[0] + rho * cos(a), y, c.c[2] + rho * sin(a)]); } }
    return out;
  }
}

// view matrix (rows: right, up, forward) for an orbit camera
export function camBasis(yaw, pitch, D, tg) {
  const cp = cos(pitch), px = tg[0] + D * sin(yaw) * cp, py = tg[1] + D * sin(pitch), pz = tg[2] + D * cos(yaw) * cp;
  let fx = tg[0] - px, fy = tg[1] - py, fz = tg[2] - pz; const fl = Math.hypot(fx, fy, fz); fx /= fl; fy /= fl; fz /= fl;
  let rx = -fz, rz = fx; const rl = Math.hypot(rx, rz); rx /= rl; rz /= rl;
  const ux = -rz * fy, uy = rz * fx - rx * fz, uz = rx * fy;
  const m = [rx, 0, rz, ux, uy, uz, fx, fy, fz, -(rx * px + rz * pz), -(ux * px + uy * py + uz * pz), -(fx * px + fy * py + fz * pz)];
  m.eye = [px, py, pz];
  return m;
}

export class CameraRig {
  constructor() {
    this.blastT = -1e9; this.pose = null;
    this.dir = null;     // what the choreography asks for: { tg, D, yaw, pitch, k }
    this.free = null;    // what the operator has, when the camera is in their hands (same shape); null = choreographed
    this.goal = null;    // where the free camera is heading; it eases toward this
    this.fly = null;     // a timed move of the free camera, only ever started on request: { from, to(), t, dur, home }
    this.locate = null;  // (part name) -> where that part is in the world right now, for poses that follow a part
    this.tracker = null; // a Tracker, when the page has given it the machine
    this.expPts = [];    // the corners of the exploded layout, for framing it
  }
  reset() { this.blastT = -1e9; if (this.tracker) this.tracker.reset(); }
  attach(machine) {
    this.tracker = new Tracker(machine); this.machine = machine;
    // the box of the whole machine as it stands, from the parts themselves (the exhaust and the door stand proud of the cabinet)
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (const p of machine.parts) if (!p.follow && !p.screw && p.cloth === undefined) for (let i = 0; i < 3; i++) { lo[i] = min(lo[i], p.home[i] + p.lo[i]); hi[i] = max(hi[i], p.home[i] + p.hi[i]); }
    this.box = { lo, hi };
  }
  whole() { return corners((this.box || MACHINE).lo, (this.box || MACHINE).hi); }

  // --- framing: a subject is { pts: [[x, y, z]...], spheres: [{ c, r }] } in the world ---
  // 'machine' (the whole cabinet), 'exploded' (the exploded layout), 'debris' (every loose part, live, wherever the
  // blast has taken them), a part or group name (the part where it is now), { box: [lo, hi] }, { sphere: [x, y, z, r] }
  // still: as the machine stands when whole, whatever the parts are doing (for working poses out ahead of time)
  subject(spec, yaw = 0, still = false) {
    if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
      if (spec.box) return { pts: corners(spec.box[0], spec.box[1]), spheres: [] };
      if (spec.sphere) return { pts: [], spheres: [{ c: spec.sphere.slice(0, 3), r: spec.sphere[3] }] };
      if (spec.parts) return this.subject(spec.parts, yaw, still);
    }
    if (spec === 'machine' || spec === undefined || spec === null) return { pts: this.whole(), spheres: [] };
    if (spec === 'exploded') return { pts: this.expPts, spheres: [] };
    if (spec === 'debris') return { pts: this.tracker && !still && this.tracker.cloud ? this.tracker.cloudPts() : this.whole(), spheres: [] };
    // parts: the corners of each one's own box, where it is now (or where it sits in the whole machine)
    const names = (Array.isArray(spec) ? spec : [spec]).map(partAlias), pts = [];
    for (const n of names) {
      const p = this.machine && this.machine.byName[n]; if (!p || p.follow) continue;
      const live = !still && p.body && p.free, t = live ? p.body.translation() : null, r = live ? p.body.rotation() : null, q = r ? [r.x, r.y, r.z, r.w] : null, h = p.homePos || p.home;
      for (const c of corners(p.lo, p.hi)) { const v = q ? quatRotate(q, c) : c; pts.push(t ? [t.x + v[0], t.y + v[1], t.z + v[2]] : [h[0] + v[0], h[1] + v[1], h[2] + v[2]]); }
    }
    return { pts, spheres: [] };
  }
  homeOf(p) { const h = p.homePos || p.home || [0, 20, 0]; return [h[0] + p.c[0], h[1] + p.c[1], h[2] + p.c[2]]; }
  // every part that is not a fastener, exactly where it is now, corner by corner: what an audit of the framing measures
  dryer() { return { pts: this.tracker ? this.tracker.extent().pts : corners(MACHINE.lo, MACHINE.hi), spheres: [] }; }
  // half the safe picture, in samples: what a subject may reach either side of the middle
  safe(margin = MARGIN) { const g = this.grid; return [(g.PW / 2) * (1 - 2 * margin), ((g.rows - g.topRows - g.botRows) * 3) * (1 - 2 * margin)]; }
  // the least distance at which a camera looking at `tg` holds the whole subject inside the safe picture: for every
  // point, across and up, D >= F3 * |offset| / half-extent - depth (exact for a pinhole; a sphere by its tangents)
  needD(sub, tg, yaw, pitch, fov = 1, margin = MARGIN) {
    const V = camBasis(yaw, pitch, 100, tg), F3 = (this.F * 3) / (fov > 0 ? fov : 1), [hw, hh] = this.safe(margin); let D = D_MIN;
    const rel = (p) => { const x = p[0] - tg[0], y = p[1] - tg[1], z = p[2] - tg[2]; return [V[0] * x + V[1] * y + V[2] * z, V[3] * x + V[4] * y + V[5] * z, V[6] * x + V[7] * y + V[8] * z]; };
    for (const p of sub.pts) { const c = rel(p); D = max(D, (F3 * abs(c[0])) / hw - c[2], (F3 * abs(c[1])) / hh - c[2]); }
    for (const s of sub.spheres) { const c = rel(s.c), kx = Math.hypot(F3, hw) / hw, ky = Math.hypot(F3, hh) / hh; D = max(D, (F3 * abs(c[0])) / hw + s.r * kx - c[2], (F3 * abs(c[1])) / hh + s.r * ky - c[2]); }
    return D;
  }
  // the pose that centres a subject in the safe picture and just holds it: { tg, D }
  frameOf(sub, yaw, pitch, fov = 1, margin = MARGIN) {
    const all = sub.pts.concat(sub.spheres.map((s) => s.c)); if (!all.length) return { tg: TG_ASM.slice(), D: D_ASM };
    const tg = [0, 1, 2].map((i) => all.reduce((a, p) => a + p[i], 0) / all.length), F3 = (this.F * 3) / (fov > 0 ? fov : 1); let D = D_ASM;
    for (let it = 0; it < 4; it++) {
      D = this.needD(sub, tg, yaw, pitch, fov, margin);
      // where the subject's picture sits now; slide the target until it is centred
      const V = camBasis(yaw, pitch, D, tg); let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      const see = (p, r) => { const c = xf(V, p[0], p[1], p[2]), k = F3 / max(1, c[2]), sx = k * c[0], sy = k * c[1], sr = k * r; x0 = min(x0, sx - sr); x1 = max(x1, sx + sr); y0 = min(y0, sy - sr); y1 = max(y1, sy + sr); };
      for (const p of sub.pts) see(p, 0); for (const s of sub.spheres) see(s.c, s.r);
      const mx = ((x0 + x1) / 2) * (D / F3), my = ((y0 + y1) / 2) * (D / F3);
      for (let i = 0; i < 3; i++) tg[i] += V[i] * mx + V[3 + i] * my;
    }
    return { tg, D: this.needD(sub, tg, yaw, pitch, fov, margin) };
  }
  // How a subject sits in the picture as drawn (pose: the last one made). clip: the furthest any of it reaches past an
  // edge, as a share of that side of the picture (0 or less: all of it is in frame, and by how much it clears);
  // cover: the share of the picture's width and height its box spans.
  audit(sub, pose = this.pose) {
    const { PW, PH } = this.grid; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, behind = 0;
    const see = (p, r) => { const c = xf(pose.V, p[0], p[1], p[2]); if (c[2] < 1) { behind++; return; } const k = pose.F3 / c[2], sx = pose.cx + k * c[0], sy = pose.cy - k * c[1], sr = k * r; x0 = min(x0, sx - sr); x1 = max(x1, sx + sr); y0 = min(y0, sy - sr); y1 = max(y1, sy + sr); };
    for (const p of sub.pts) see(p, 0); for (const s of sub.spheres) see(s.c, s.r);
    if (x1 < x0) return { clip: 1, cover: [0, 0], behind };
    const clip = max(-x0 / PW, (x1 - PW) / PW, -y0 / PH, (y1 - PH) / PH);
    return { clip: behind ? max(clip, 1) : clip, cover: [(min(PW, x1) - max(0, x0)) / PW, (min(PH, y1) - max(0, y0)) / PH], box: [x0 / PW, y0 / PH, x1 / PW, y1 / PH], behind };
  }
  onBlast(t) { this.blastT = t; }

  // grid: { cols, rows, PW, PH, topRows, botRows, k }; k is the size of a HUD cell in picture cells
  fit(grid, parts) {
    this.grid = grid;
    const { cols, rows, PW, PH, topRows, botRows } = grid, hc = cols / (grid.k || 1);
    this.portrait = rows * 2 > cols * 1.15;
    this.yawX = this.portrait ? -0.1 : -0.92; this.pitchX = this.portrait ? 0.85 : 0.36;
    this.cx = PW / 2; this.cy = (topRows + (rows - topRows - botRows) / 2) * 6;
    // assembled framing sets the focal length
    const ly0 = (rows - topRows - botRows) * 3; let r = 0;
    for (const dy of [-0.07, 0, 0.07]) {
      const V = camBasis(YAW0 + dy, PITCH0, D_ASM, TG_ASM);
      for (const x of [-15.5, 15.5]) for (const y of [-0.5, 39.5]) for (const z of [-16.5, 18.5]) {
        const c = xf(V, x, y, z); r = max(r, (abs(c[0]) * 3) / c[2] / (PW * 0.5), (abs(c[1]) * 3) / c[2] / ly0);
      }
    }
    this.F = 1 / r;
    // exploded framing sets how far the camera pulls back, and where the picture is centred
    this.labelMargin = hc >= 200 ? 31 / hc : hc >= 100 ? 17 / hc : 0.02;
    const pts = [];
    for (const p of parts) {
      if (p.follow || p.screw) continue;
      const q = quatFromRotVec(...p.rt);
      for (let c = 0; c < 8; c++) { const v = quatRotate(q, [c & 1 ? p.hi[0] : p.lo[0], c & 2 ? p.hi[1] : p.lo[1], c & 4 ? p.hi[2] : p.lo[2]]); pts.push([p.tg[0] + v[0], p.tg[1] + v[1], p.tg[2] + v[2]]); }
    }
    this.expPts = pts;
    this.tgX = [0, 22, 0]; this.dX = 400;
    const lx = PW * (0.5 - this.labelMargin) * 0.96, ly = ly0 * 0.96;
    for (let it = 0; it < 6; it++) {
      const V = camBasis(this.yawX, this.pitchX, this.dX, this.tgX); let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (const q of pts) { const c = xf(V, q[0], q[1], q[2]), sx = (3 * this.F * c[0]) / c[2], sy = (3 * this.F * c[1]) / c[2]; x0 = min(x0, sx); x1 = max(x1, sx); y0 = min(y0, sy); y1 = max(y1, sy); }
      this.exoX = -(x0 + x1) / 2; this.exoY = (y0 + y1) / 2; this.dX *= max((x1 - x0) / 2 / lx, (y1 - y0) / 2 / ly);
    }
  }

  // camera distance at which a sphere of radius R fills the short side of the picture
  dist(R) { return (3 * this.F * R) / (min(this.grid.PW, this.grid.PH) * 0.45); }
  // the same, exact: against both sides of the safe picture, for a given lens
  distSphere(R, fov = 1, margin = MARGIN) { return this.needD({ pts: [], spheres: [{ c: [0, 0, 0], r: R }] }, [0, 0, 0], 0, 0, fov, margin); }

  keys() {
    const d = (R) => this.dist(R), X = [this.tgX, this.dX, this.yawX, this.pitchX, 1], A = [TG_ASM, D_ASM, YAW0, PITCH0, 0];
    return [[0, ...A], [TL.T_FAIL, ...A], [TL.T_BOOM, TG_ASM, D_ASM * 0.9, YAW0 - 0.06, PITCH0, 0],
      [TL.T_BOOM + 1.5, ...X], [TL.T_TOUR, ...X],
      [TL.T_TOUR + 2, [0, 21, 50], d(30), -0.72, 0.3, 0], [TL.T_TOUR + 4.2, [0, this.portrait ? 44 : 26, 2], d(27), -0.98, 0.3, 0],
      [TL.T_TOUR + 6.2, [-4.5, 8, 24], d(12), -1.25, 0.16, 0], [TL.T_TOUR + 8.4, [-6, 8, -10], d(12), -1.3, 0.16, 0],
      [TL.T_TOUR + 9.8, [15, 8, 20], d(11), 0.9, 0.22, 0], [TL.T_TOUR + 11.6, [15, 8, -9], d(12), 1.05, 0.22, 0], [TL.T_RE + 0.2, [8, 9, 0], d(22), 0.5, 0.3, 0],
      [TL.T_RE + 3.6, ...A], [TL.T_END, ...A]];
  }

  // stock framings, as free-camera parameters: 'home' (the free camera's own), 'exp' (the exploded view with its
  // callouts), 'asm' (the machine filling the picture, as the show opens)
  stock(which) {
    if (which === 'exp') return { tg: this.tgX.slice(), D: this.dX, yaw: this.yawX, pitch: this.pitchX, k: 1 };
    return which === 'asm' ? { tg: TG_ASM.slice(), D: D_ASM, yaw: YAW0, pitch: PITCH0, k: 0 } : copy(HOME);
  }

  // the nominal exploded-view pose, used to lay out the margin callouts
  explodedPose() { return this.make(this.tgX, this.dX, this.yawX, this.pitchX, 1, 0, 0); }

  make(tg, D, yaw, pitch, k, shx, shy, fov = 1, roll = 0, slab = 0) {
    const V = camBasis(yaw, pitch, D, tg), span = clamp(D * 0.45, 70, 170), z0 = D - span * 0.45, fadeB = 0.6 / span;
    if (roll) {                                               // turn the right and up rows about the line of sight
      const c = cos(roll), s = sin(roll);
      for (const i of [0, 1, 2, 9]) { const j = i === 9 ? 10 : i + 3, r = V[i], u = V[j]; V[i] = r * c + u * s; V[j] = u * c - r * s; }
    }
    return { V, eye: V.eye, tg, D, cx: this.cx + shx + k * this.exoX, cy: this.cy + shy + k * this.exoY, F3: (this.F * 3) / (fov > 0 ? fov : 1), fadeA: 1 + z0 * fadeB, fadeB,
      fov: fov > 0 ? fov : 1, roll, near: slab > 0 ? max(4, D - slab) : 4 };
  }

  // the keyframed camera at time t, with its sway hooks: vocals swing the orbit, air adds a slow breathing drift
  directed(t, bus) {
    const K = this.keys(); let i = 0; while (i < K.length - 2 && t >= K[i + 1][0]) i++;
    const A = K[i], B = K[i + 1], u = sm(A[0], B[0], t), v = bus.values;
    const tg = [0, 1, 2].map((n) => lerp(A[1][n], B[1][n], u));
    const D = Math.exp(lerp(Math.log(A[2]), Math.log(B[2]), u));
    const post = t > this.blastT && this.blastT > 0 && t < TL.T_RE;
    const yaw = lerp(A[3], B[3], u) + 0.07 * (v.vocals * 2 - 1) + (post ? 0.07 * sin((t - this.blastT) * 0.5) : 0) + 0.02 * v.air * sin(t * 2.1);
    return { tg, D, yaw, pitch: lerp(A[4], B[4], u), k: lerp(A[5], B[5], u) };
  }

  // over: a pose { tg, D, yaw, pitch, k } that replaces the keyframed one for this frame (the music-video director's
  // camera). It is taken as given each frame and nothing of it is kept, so a seek backward cannot find it stale.
  // extra: more shake, as a fraction of the picture height.
  update(t, frame, bus, over = null, extra = 0) {
    const v = bus.values, coming = this.fly && this.fly.home;
    if (!this.free || coming) this.dir = over || this.directed(t, bus);
    const S = this.free || this.dir;
    // shake hooks: every kick, and the blast itself
    const post = t > this.blastT && this.blastT > 0 && t < TL.T_RE;
    const PH = this.grid.PH, sk = PH * (0.012 * v.kick + 0.004 * v.stress * v.stress * v.stress * (post ? 0 : 1) + (t >= this.blastT ? 0.05 * Math.exp(-(t - this.blastT) * 3.2) : 0) + extra);
    this.shake = sk;
    const lens = this.free ? null : S;                        // the lens and the tilt are the choreography's alone
    this.pose = this.make(S.tg, S.D, S.yaw, S.pitch, S.k, sh(frame * 2.1) * sk, sh(frame * 2.1 + 9) * sk, lens ? lens.fov : 1, lens ? lens.roll : 0, lens ? lens.slab : 0);
    return this.pose;
  }

  // --- free camera ---
  // Angles in radians, picture distances in samples (3 per character across, 6 down), as project() returns them.
  // The free camera moves only when the operator moves it, or asks for a framing with frame().
  params() { const s = this.free || this.dir || this.stock('home'), p = copy(s); if (!this.free && this.dir) { p.fov = s.fov ?? 1; p.roll = s.roll ?? 0; } return p; }
  heading() { return this.goal ? copy(this.goal) : null; }      // where the free camera is going, for keeping across reloads
  takeOver() { if (!this.free) { this.free = copy(this.params()); this.goal = copy(this.free); } }
  touch() { this.takeOver(); this.fly = null; this.goal.k = 0; }
  orbit(dyaw, dpitch) { this.touch(); const g = this.goal; g.yaw += dyaw; g.pitch = clamp(g.pitch + dpitch, PITCH_MIN, PITCH_MAX); }
  pan(dx, dy) {
    this.touch(); const g = this.goal, V = this.pose.V, s = g.D / this.pose.F3;
    for (let i = 0; i < 3; i++) g.tg[i] += (-V[i] * dx + V[3 + i] * dy) * s;
    this.bound(g);
  }
  // f > 1 backs away; with a picture point given, that point stays under the cursor
  dolly(f, sx, sy) {
    this.touch(); const g = this.goal, D1 = clamp(g.D * f, D_MIN, D_MAX);
    if (sx !== undefined) {
      const V = this.pose.V, s = (g.D - D1) / this.pose.F3, ox = sx - this.pose.cx, oy = sy - this.pose.cy;
      for (let i = 0; i < 3; i++) g.tg[i] += (V[i] * ox - V[3 + i] * oy) * s;
      this.bound(g);
    }
    g.D = D1;
  }
  bound(g) { g.tg[0] = clamp(g.tg[0], -320, 320); g.tg[1] = clamp(g.tg[1], -10, 180); g.tg[2] = clamp(g.tg[2], -320, 320); }
  set(p) { this.touch(); const g = this.goal; if (p.tg) g.tg = p.tg.slice(); for (const n of ['D', 'yaw', 'pitch', 'k']) if (typeof p[n] === 'number') g[n] = p[n]; g.D = clamp(g.D, D_MIN, D_MAX); g.pitch = clamp(g.pitch, PITCH_MIN, PITCH_MAX); this.bound(g); this.free = copy(g); }
  // fly to one of the stock framings
  frame(which, dur = 0.9) { this.takeOver(); this.fly = { from: copy(this.free), to: () => this.stock(which), t: 0, dur }; }
  // give the camera back to the choreography, gliding over `dur` seconds
  handsOff(dur = 0) {
    if (!this.free || dur <= 0) { this.free = this.goal = this.fly = null; return; }
    this.fly = { from: copy(this.free), to: () => this.dir, t: 0, dur, home: true };
  }

  // real-time easing of the free camera; dt in seconds of wall clock
  tick(dt) {
    const f = this.free; if (!f) return;
    const y = this.fly;
    if (y) {
      const to = y.to(); if (!to) return;                     // the choreographed pose is not known until the next update
      y.t += dt; const u = sm(0, 1, y.t / y.dur), a = y.from, dyaw = wrap(to.yaw - a.yaw);
      for (let i = 0; i < 3; i++) f.tg[i] = lerp(a.tg[i], to.tg[i], u);
      f.D = Math.exp(lerp(Math.log(a.D), Math.log(to.D), u)); f.yaw = a.yaw + dyaw * u; f.pitch = lerp(a.pitch, to.pitch, u); f.k = lerp(a.k, to.k, u);
      if (y.t >= y.dur) { this.fly = null; if (y.home) this.free = this.goal = null; else { f.yaw = to.yaw; this.goal = copy(f); } }
      return;
    }
    const g = this.goal, a = 1 - Math.exp(-dt * 16);
    for (let i = 0; i < 3; i++) f.tg[i] += (g.tg[i] - f.tg[i]) * a;
    f.D *= Math.exp(Math.log(g.D / f.D) * a); f.yaw += (g.yaw - f.yaw) * a; f.pitch += (g.pitch - f.pitch) * a; f.k += (g.k - f.k) * a;
  }

  // world point -> picture sample coordinates (3 samples per cell across, 6 down) and view depth
  project(p, pose = this.pose) {
    const c = xf(pose.V, p[0], p[1], p[2]);
    return { x: pose.cx + (pose.F3 * c[0]) / c[2], y: pose.cy - (pose.F3 * c[1]) / c[2], z: c[2] };
  }

  // push the pose into a THREE.PerspectiveCamera
  apply(camera, pose = this.pose) {
    const { PW, PH } = this.grid;
    camera.fov = (2 * Math.atan(PH / 2 / pose.F3) * 180) / Math.PI; camera.aspect = PW / PH; camera.near = pose.near || 4; camera.far = 4000;
    camera.position.set(...pose.eye);
    if (pose.roll) camera.up.set(pose.V[3], pose.V[4], pose.V[5]); else camera.up.set(0, 1, 0);   // a rolled camera's up is the pose's own
    camera.lookAt(pose.tg[0], pose.tg[1], pose.tg[2]);
    camera.setViewOffset(PW, PH, PW / 2 - pose.cx, PH / 2 - pose.cy, PW, PH);
    camera.updateProjectionMatrix(); camera.updateMatrixWorld(true);
  }
}
