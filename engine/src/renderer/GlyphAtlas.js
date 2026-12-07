// Procedural glyph atlas. Every printable ASCII character is drawn once into a canvas at the exact cell size;
// the coverage becomes a single-channel texture for the final blit, and each glyph's ink distribution over a
// 3x3 grid becomes the shape vector the cell shader matches against.
import * as THREE from 'three';

export const FONT = 'ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"DejaVu Sans Mono","Liberation Mono",monospace';
export const STRUCT = "|/\\-_=+.,'`\":;~^<>()[]{}!*#";  // line-like punctuation, used on edges
export const RAMP = ' ..::--==++**##%@';                // density ramp, used on flat areas
export const NGLYPH = 95;                               // ASCII 32..126

// The font size and baseline that fit the monospace face into a cell of the given size (leaves `o.font` set to it).
export function cellFont(cwPx, chPx, o = document.createElement('canvas').getContext('2d')) {
  o.font = '100px ' + FONT;
  const adv = o.measureText('M').width / 100, fpx = Math.min(cwPx / adv, chPx * 0.92);
  o.font = fpx + 'px ' + FONT;
  const mt = o.measureText('Mg|'), asc = mt.fontBoundingBoxAscent || fpx * 0.8, dsc = mt.fontBoundingBoxDescent || fpx * 0.2;
  return { cwPx, chPx, font: fpx + 'px ' + FONT, baseline: Math.round((chPx - (asc + dsc)) / 2 + asc) };
}

export function buildGlyphAtlas(cwPx, chPx) {
  const cv = document.createElement('canvas'); cv.width = cwPx; cv.height = chPx;
  const o = cv.getContext('2d', { willReadFrequently: true });
  const { font, baseline: base } = cellFont(cwPx, chPx, o);
  const data = new Uint8Array(NGLYPH * cwPx * chPx), vec = [], ink = new Float32Array(NGLYPH), hw = cwPx / 3, hh = chPx / 3;
  for (let g = 0; g < NGLYPH; g++) {
    const chr = String.fromCharCode(32 + g);
    o.clearRect(0, 0, cwPx, chPx); o.fillStyle = '#fff'; o.textBaseline = 'alphabetic';
    o.fillText(chr, (cwPx - o.measureText(chr).width) / 2, base);
    const d = o.getImageData(0, 0, cwPx, chPx).data, v = new Array(9).fill(0), cnt = new Array(9).fill(0);
    for (let y = 0; y < chPx; y++) for (let x = 0; x < cwPx; x++) {
      const a = Math.min(255, d[(y * cwPx + x) * 4 + 3] * 1.2);
      data[(chPx - 1 - y) * NGLYPH * cwPx + g * cwPx + x] = a; // bottom row first, as GL reads it
      const r = Math.min(2, Math.floor(y / hh)) * 3 + Math.min(2, Math.floor(x / hw)); v[r] += a / 255; cnt[r]++; ink[g] += a / 255 / (cwPx * chPx);
    }
    vec.push(v.map((s, k) => s / (cnt[k] || 1)));
  }
  const mx = new Array(9).fill(0);
  for (const v of vec) for (let k = 0; k < 9; k++) mx[k] = Math.max(mx[k], v[k]);
  for (const v of vec) for (let k = 0; k < 9; k++) v[k] /= mx[k] || 1;

  const texture = new THREE.DataTexture(data, NGLYPH * cwPx, chPx, THREE.RedFormat, THREE.UnsignedByteType);
  texture.minFilter = texture.magFilter = THREE.NearestFilter; texture.unpackAlignment = 1; texture.needsUpdate = true;
  const structIndex = Array.from(STRUCT).map((c) => c.charCodeAt(0) - 32), rampIndex = Array.from(RAMP).map((c) => c.charCodeAt(0) - 32);
  // ink: the share of its cell each glyph lights, for working out how bright a grid of them is
  return { texture, vec, ink, structIndex, rampIndex, cwPx, chPx, font, baseline: base };
}
