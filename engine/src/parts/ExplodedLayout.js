// Where each part floats in the exploded inspection view, and which way the blast kicks it.
// Two layouts: landscape spreads the stack sideways, portrait runs it up the screen.
import { hash, sh, quatFromRotVec, quatRotate } from '../core/math.js';

const val = (v, L, pt) => (typeof v === 'function' ? v(L, pt) : v);

export function layoutExploded(parts, portrait) {
  const L = portrait ? 26 : 8; // how far the drum stack lifts clear of the drive parts on the base
  for (const p of parts) {
    if (p.follow) continue;
    if (p.screw) {
      const pn = p.panel, o = p.out;
      const q = quatRotate(quatFromRotVec(...pn.rt), [p.scl[0] + o[0] * 7, p.scl[1] + o[1] * 7, p.scl[2] + o[2] * 7]);
      p.tg = [pn.tg[0] + q[0], pn.tg[1] + q[1], pn.tg[2] + q[2]];
      p.rt = pn.rt;
    } else {
      const e = val(p.ex, L, portrait);
      p.tg = p.tgt ? val(p.tgt, L, portrait) : [p.home[0] + e[0], p.home[1] + e[1], p.home[2] + e[2]];
      p.rt = val(p.exRot, L, portrait);
    }
    p.tq = quatFromRotVec(...p.rt);
    // blast: a kick away from the middle of the machine, with some scatter
    const dx = p.tg[0] + sh(p.seed + 6) * 14, dy = p.tg[1] - 4 + sh(p.seed + 7) * 10, dz = p.tg[2] + sh(p.seed + 8) * 14;
    const l = Math.hypot(dx, dy, dz) || 1, sp = (p.screw ? 120 : p.cloth !== undefined ? 70 : 62) + 50 * hash(p.seed + 9);
    p.v0 = [(dx / l) * sp, (dy / l) * sp + 12, (dz / l) * sp];
    const big = p.rad > 9 ? 0.55 : 1;
    p.w0 = [sh(p.seed + 3) * 5 * big, sh(p.seed + 4) * 5 * big, sh(p.seed + 5) * 5 * big];
    p.stag = (p.screw ? 2.2 : 0) + 1.5 * hash(p.seed + 10); // reassembly order
  }
}
