// Camera choreography: Assembled -> Build-Up -> Explosion -> Inspection Tour -> Reassembly, as smooth keyframes,
// with shake and sway hooks driven from the signal bus. Also owns the framing maths (how far back the camera
// must sit for the machine, and for the exploded layout, to fill a given character grid).
import { TL } from '../core/timeline.js';
import { clamp, lerp, sm, sh, xf, TAU, quatFromRotVec, quatRotate } from '../core/math.js';

const { sin, cos, min, max, abs } = Math;
const TG_ASM = [0, 19.5, 0], YAW0 = -0.7, PITCH0 = 0.3, D_ASM = 240;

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
  constructor() { this.blastT = -1e9; this.pose = null; }
  reset() { this.blastT = -1e9; }
  onBlast(t) { this.blastT = t; }

  // grid: { cols, rows, PW, PH, topRows, botRows }
  fit(grid, parts) {
    this.grid = grid;
    const { cols, rows, PW, PH, topRows, botRows } = grid;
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
    this.labelMargin = cols >= 200 ? 31 / cols : cols >= 100 ? 17 / cols : 0.02;
    const pts = [];
    for (const p of parts) {
      if (p.follow || p.screw) continue;
      const q = quatFromRotVec(...p.rt);
      for (let c = 0; c < 8; c++) { const v = quatRotate(q, [c & 1 ? p.hi[0] : p.lo[0], c & 2 ? p.hi[1] : p.lo[1], c & 4 ? p.hi[2] : p.lo[2]]); pts.push([p.tg[0] + v[0], p.tg[1] + v[1], p.tg[2] + v[2]]); }
    }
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

  keys() {
    const d = (R) => this.dist(R), X = [this.tgX, this.dX, this.yawX, this.pitchX, 1], A = [TG_ASM, D_ASM, YAW0, PITCH0, 0];
    return [[0, ...A], [TL.T_FAIL, ...A], [TL.T_BOOM, TG_ASM, D_ASM * 0.9, YAW0 - 0.06, PITCH0, 0],
      [TL.T_BOOM + 1.5, ...X], [TL.T_TOUR, ...X],
      [TL.T_TOUR + 2, [0, 21, 50], d(30), -0.72, 0.3, 0], [TL.T_TOUR + 4.2, [0, this.portrait ? 44 : 26, 2], d(27), -0.98, 0.3, 0],
      [TL.T_TOUR + 6.2, [-4.5, 8, 24], d(12), -1.25, 0.16, 0], [TL.T_TOUR + 8.4, [-6, 8, -10], d(12), -1.3, 0.16, 0],
      [TL.T_TOUR + 9.8, [15, 8, 20], d(11), 0.9, 0.22, 0], [TL.T_TOUR + 11.6, [15, 8, -9], d(12), 1.05, 0.22, 0], [TL.T_RE + 0.2, [8, 9, 0], d(22), 0.5, 0.3, 0],
      [TL.T_RE + 3.6, ...A], [TL.T_END, ...A]];
  }

  // the nominal exploded-view pose, used to lay out the margin callouts
  explodedPose() { return this.make(this.tgX, this.dX, this.yawX, this.pitchX, 1, 0, 0); }

  make(tg, D, yaw, pitch, k, shx, shy) {
    const V = camBasis(yaw, pitch, D, tg), span = clamp(D * 0.45, 70, 170), z0 = D - span * 0.45, fadeB = 0.6 / span;
    return { V, eye: V.eye, tg, D, cx: this.cx + shx + k * this.exoX, cy: this.cy + shy + k * this.exoY, F3: this.F * 3, fadeA: 1 + z0 * fadeB, fadeB };
  }

  update(t, frame, bus) {
    const K = this.keys(); let i = 0; while (i < K.length - 2 && t >= K[i + 1][0]) i++;
    const A = K[i], B = K[i + 1], u = sm(A[0], B[0], t), v = bus.values;
    const tg = [0, 1, 2].map((n) => lerp(A[1][n], B[1][n], u));
    const D = Math.exp(lerp(Math.log(A[2]), Math.log(B[2]), u));
    // sway hooks: vocals swing the orbit, air adds a slow breathing drift
    const post = t > this.blastT && this.blastT > 0 && t < TL.T_RE;
    const yaw = lerp(A[3], B[3], u) + 0.07 * (v.vocals * 2 - 1) + (post ? 0.07 * sin((t - this.blastT) * 0.5) : 0) + 0.02 * v.air * sin(t * 2.1);
    // shake hooks: every kick, and the blast itself
    const PH = this.grid.PH, sk = PH * (0.012 * v.kick + 0.004 * v.stress * v.stress * v.stress * (post ? 0 : 1) + (t >= this.blastT ? 0.05 * Math.exp(-(t - this.blastT) * 3.2) : 0));
    this.shake = sk;
    this.pose = this.make(tg, D, yaw, lerp(A[4], B[4], u), lerp(A[5], B[5], u), sh(frame * 2.1) * sk, sh(frame * 2.1 + 9) * sk);
    return this.pose;
  }

  // world point -> picture sample coordinates (3 samples per cell across, 6 down) and view depth
  project(p, pose = this.pose) {
    const c = xf(pose.V, p[0], p[1], p[2]);
    return { x: pose.cx + (pose.F3 * c[0]) / c[2], y: pose.cy - (pose.F3 * c[1]) / c[2], z: c[2] };
  }

  // push the pose into a THREE.PerspectiveCamera
  apply(camera, pose = this.pose) {
    const { PW, PH } = this.grid;
    camera.fov = (2 * Math.atan(PH / 2 / pose.F3) * 180) / Math.PI; camera.aspect = PW / PH; camera.near = 4; camera.far = 4000;
    camera.position.set(...pose.eye); camera.up.set(0, 1, 0); camera.lookAt(pose.tg[0], pose.tg[1], pose.tg[2]);
    camera.setViewOffset(PW, PH, PW / 2 - pose.cx, PH / 2 - pose.cy, PW, PH);
    camera.updateProjectionMatrix(); camera.updateMatrixWorld(true);
  }
}
