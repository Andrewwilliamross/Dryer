// Camera choreography: Assembled -> Build-Up -> Explosion -> Inspection Tour -> Reassembly, as smooth keyframes,
// with shake and sway hooks driven from the signal bus. Also owns the framing maths (how far back the camera
// must sit for the machine, and for the exploded layout, to fill a given character grid), and the free camera:
// the same orbit parameters, moved by hand instead of by the keyframes.
//
// A choreographed pose may also carry a lens and a tilt: `fov` scales the field of view (1 is the stock lens, 1.5 a
// wide angle half as long, 0.7 a long lens), `roll` turns the camera about its own line of sight (radians, a Dutch
// angle), and `slab` brings the near plane up to that many inches in front of the target, which cuts away whatever
// stands between the camera and a part deep inside the machine. The free camera has none of the three.
import { TL } from '../core/timeline.js';
import { clamp, lerp, sm, sh, xf, TAU, quatFromRotVec, quatRotate } from '../core/math.js';

const { sin, cos, min, max, abs } = Math;
const TG_ASM = [0, 19.5, 0], YAW0 = -0.7, PITCH0 = 0.3, D_ASM = 240;
const D_MIN = 12, D_MAX = 3000, PITCH_MIN = -1.45, PITCH_MAX = 1.5;
// Where the free camera starts and where F returns it: well back and low, with the machine in the lower middle of
// the picture. That leaves empty space all round it to drag in, and room above it for what the blast throws up.
const HOME = { tg: [0, 30, 0], D: D_ASM * 2.2, yaw: -0.6, pitch: 0.16, k: 0 };
const copy = (p) => ({ tg: p.tg.slice(), D: p.D, yaw: p.yaw, pitch: p.pitch, k: p.k });
const wrap = (a) => a - TAU * Math.round(a / TAU);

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
  }
  reset() { this.blastT = -1e9; }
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
