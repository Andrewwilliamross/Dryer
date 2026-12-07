// Small shared maths: scalars, seeded noise, and the 3x4 affine helpers the part builders use.
// Affine layout: [r00 r01 r02 r10 r11 r12 r20 r21 r22 tx ty tz]
export const TAU = Math.PI * 2;
export const PI = Math.PI;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const sm = (a, b, x) => { x = clamp((x - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); };
export const hash = (n) => { const s = Math.sin(n * 127.1 + 11.7) * 43758.5453; return s - Math.floor(s); };
export const sh = (n) => hash(n) * 2 - 1;

export const I = () => [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
export const T = (x, y, z) => [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z];
export const RX = (a) => { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, -s, 0, s, c, 0, 0, 0]; };
export const RY = (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, 0, s, 0, 1, 0, -s, 0, c, 0, 0, 0]; };
export const RZ = (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, -s, 0, s, c, 0, 0, 0, 1, 0, 0, 0]; };
export function mul(A, B) {
  const o = new Array(12);
  for (let r = 0; r < 3; r++) {
    const a0 = A[r * 3], a1 = A[r * 3 + 1], a2 = A[r * 3 + 2];
    o[r * 3] = a0 * B[0] + a1 * B[3] + a2 * B[6];
    o[r * 3 + 1] = a0 * B[1] + a1 * B[4] + a2 * B[7];
    o[r * 3 + 2] = a0 * B[2] + a1 * B[5] + a2 * B[8];
    o[9 + r] = a0 * B[9] + a1 * B[10] + a2 * B[11] + A[9 + r];
  }
  return o;
}
export const xf = (m, x, y, z) => [
  m[0] * x + m[1] * y + m[2] * z + m[9],
  m[3] * x + m[4] * y + m[5] * z + m[10],
  m[6] * x + m[7] * y + m[8] * z + m[11],
];

// Quaternions as [x, y, z, w]
export function quatFromRotVec(x, y, z) {
  const a = Math.hypot(x, y, z);
  if (a < 1e-8) return [0, 0, 0, 1];
  const s = Math.sin(a / 2) / a;
  return [x * s, y * s, z * s, Math.cos(a / 2)];
}
export function quatMul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
export function quatRotate(q, v) {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx];
}
// Rotation vector (axis * angle, shortest way) that takes orientation `from` to orientation `to`.
export function quatErrorVec(from, to) {
  let q = quatMul(to, [-from[0], -from[1], -from[2], from[3]]);
  if (q[3] < 0) q = [-q[0], -q[1], -q[2], -q[3]];
  const s = Math.hypot(q[0], q[1], q[2]);
  if (s < 1e-9) return [0, 0, 0];
  const k = (2 * Math.atan2(s, q[3])) / s;
  return [q[0] * k, q[1] * k, q[2] * k];
}

// Deterministic PRNG so every run of the simulation is bit-identical.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
