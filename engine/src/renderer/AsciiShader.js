// GLSL for the whole picture pipeline.
//
//   scene pass     meshes -> three targets: (luminance, outline strength) | (view normal, linear depth) | (part id, face group)
//   overlay pass   detail lines, sparks, glass highlights and smoke -> one target, depth-tested against the meshes
//   compose pass   edge detection on depth + normals + ids, halos behind foreground parts, depth fade, effects
//   cell pass      one texel per character cell: nine sample regions -> nearest glyph shape, or the density ramp
//   blit pass      full resolution: glyph atlas x cell brightness, then the post effects: rows torn sideways,
//                  the picture inverted to black on white, a tint
//
// The first three run at 3x6 samples per character cell, exactly the sampling of the CPU reference. The number of
// cells can change from frame to frame without the framing moving: see AsciiRenderer.setDensity.
import * as THREE from 'three';

const V3 = { glslVersion: THREE.GLSL3 };
const HEAD = 'precision highp float;\nprecision highp int;\n';

/* ---------- scene pass ---------- */
const PART_VS = HEAD + `
in vec3 position; in vec3 normal; in float gid;
uniform mat4 modelViewMatrix, projectionMatrix; uniform mat3 normalMatrix;
out vec3 vN; out vec3 vP; flat out float vG;
void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); vN = normalMatrix * normal; vP = mv.xyz; vG = gid; gl_Position = projectionMatrix * mv; }`;
const PART_FS = HEAD + `
layout(location = 0) out vec4 oShade; layout(location = 1) out vec4 oGeom; layout(location = 2) out vec4 oId;
uniform vec3 uLight; uniform float uAlbedo, uId, uEdge, uBoost, uGlow;
// the light rig (see LightRig.js), all in view space
uniform vec2 uKey;      // key intensity, ambient
uniform vec4 uRim;      // where the rim light comes from, its intensity
uniform vec4 uCore;     // where the core light is, its intensity
uniform vec4 uStrobe;   // where the strobe comes from, its intensity
uniform vec3 uLightP;   // core radius, rim power, the strobe's ambient share
in vec3 vN; in vec3 vP; flat in float vG;
void main(){
  vec3 n = normalize(vN); float k = uAlbedo;
  if (dot(n, vP) > 0.0) { n = -n; k *= 0.72; }               // two-sided: inside faces are a little darker
  float lum = k * (uKey.y + 0.8 * uKey.x * max(0.0, dot(n, uLight)));
  if (uRim.w > 0.0) lum += k * uRim.w * pow(1.0 - max(0.0, dot(n, normalize(-vP))), uLightP.y) * (0.3 + 0.7 * max(0.0, dot(n, uRim.xyz)));
  if (uCore.w > 0.0) { vec3 d = uCore.xyz - vP; lum += k * uCore.w * (0.25 + 0.75 * max(0.0, dot(n, normalize(d)))) / (1.0 + dot(d, d) / (uLightP.x * uLightP.x)); }
  if (uStrobe.w > 0.0) lum += k * uStrobe.w * (uLightP.z + (1.0 - uLightP.z) * max(0.0, dot(n, uStrobe.xyz)));
  lum = lum * (1.0 + 0.8 * uBoost) + 0.2 * uBoost;           // a part under the cursor or in the hand is lit up
  // an emissive part: its faces are lit past what the fill and the depth fade would leave of them (the blue
  // channel carries that through the compose pass), and its outline is drawn harder than any other
  float glow = uGlow > 0.0 ? uGlow * (0.34 + 0.5 * min(1.0, lum * 1.6)) : 0.0;
  oShade = vec4(lum, uEdge + (1.6 - uEdge) * uGlow, glow, 1.0); oGeom = vec4(n, -vP.z); oId = vec4(uId, vG, 0.0, 1.0);
}`;
export function partMaterial(p, shared) {
  return new THREE.RawShaderMaterial({ ...V3, vertexShader: PART_VS, fragmentShader: PART_FS, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    uniforms: { uLight: shared.uLight, uKey: shared.uKey, uRim: shared.uRim, uCore: shared.uCore, uStrobe: shared.uStrobe, uLightP: shared.uLightP,
      uAlbedo: { value: p.mat }, uId: { value: p.id }, uEdge: { value: p.edge }, uBoost: { value: 0 }, uGlow: { value: 0 } } });
}
export function depthOnlyMaterial() {
  return new THREE.RawShaderMaterial({ ...V3, side: THREE.DoubleSide, colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    vertexShader: HEAD + 'in vec3 position; uniform mat4 modelViewMatrix, projectionMatrix; void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: HEAD + 'out vec4 o; void main(){ o = vec4(0.0); }' });
}

/* ---------- overlay pass: R = lines (max), G = glass highlight, B = glass present, A = smoke (additive) ---------- */
const maxBlend = { transparent: true, blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor };
export function lineMaterial(shared) {
  return new THREE.RawShaderMaterial({ ...V3, ...maxBlend, depthWrite: false, uniforms: { uFade: shared.uFade },
    vertexShader: HEAD + `in vec3 position; in float lum; uniform mat4 modelViewMatrix, projectionMatrix; uniform vec2 uFade; out float vL;
      void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); vL = lum * clamp(uFade.x + uFade.y * mv.z, 0.4, 1.0); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: HEAD + 'in float vL; out vec4 o; void main(){ o = vec4(vL, 0.0, 0.0, 0.0); }' });
}
export function glassMaterial(shared) {
  return new THREE.RawShaderMaterial({ ...V3, ...maxBlend, depthWrite: false, side: THREE.DoubleSide, uniforms: { uLight: shared.uLight },
    vertexShader: HEAD + `in vec3 position; in vec3 normal; uniform mat4 modelViewMatrix, projectionMatrix; uniform mat3 normalMatrix; out vec3 vN;
      void main(){ vN = normalMatrix * normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: HEAD + 'in vec3 vN; uniform vec3 uLight; out vec4 o; void main(){ o = vec4(0.0, 0.05 + 0.5 * pow(abs(dot(normalize(vN), uLight)), 7.0), 1.0, 0.0); }' });
}
export function puffMaterial() {
  return new THREE.RawShaderMaterial({ ...V3, transparent: true, depthWrite: false, blending: THREE.CustomBlending,
    blendEquation: THREE.MaxEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    blendEquationAlpha: THREE.AddEquation, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
    vertexShader: HEAD + `in vec3 position; in vec3 iCenter; in vec3 iParam; uniform mat4 viewMatrix, projectionMatrix; out vec2 vUv; out vec2 vI;
      void main(){ vec4 mv = viewMatrix * vec4(iCenter, 1.0); mv.xy += position.xy * iParam.x; vUv = position.xy; vI = iParam.yz; gl_Position = projectionMatrix * mv; }`,
    fragmentShader: HEAD + `in vec2 vUv; in vec2 vI; out vec4 o;
      float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      void main(){ float d = 1.0 - dot(vUv, vUv); if (d <= 0.0) discard;
        float n = 0.45 + 0.55 * h(floor(gl_FragCoord.xy * 0.5) + vI.y);    // grain, so smoke breaks into varied characters
        o = vec4(0.0, 0.0, 0.0, vI.x * d * d * n); }` });
}

/* ---------- full-screen passes ---------- */
const QUAD_VS = HEAD + 'in vec3 position; void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }';

const COMPOSE_FS = HEAD + `
uniform sampler2D tShade, tGeom, tId, tOver;
uniform vec2 uSize, uFade; uniform float uFillK, uGain; uniform vec3 uFlash;   // flash: centre x, y (samples) and strength
uniform vec4 uCoreGlow;   // the core light's glow on the picture: centre x, y, radius (samples), strength
uniform vec3 uTone;       // contrast, gamma, the level contrast pivots on
out vec4 o;
float part(ivec2 q){ return texelFetch(tId, q, 0).r; }
float depthAt(ivec2 q){ return part(q) < 0.5 ? 1.0e6 : texelFetch(tGeom, q, 0).a; }
bool inside(ivec2 q){ return q.x >= 0 && q.y >= 0 && q.x < int(uSize.x) && q.y < int(uSize.y); }
void main(){
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 sh = texelFetch(tShade, p, 0), ge = texelFetch(tGeom, p, 0), id = texelFetch(tId, p, 0), ov = texelFetch(tOver, p, 0);
  float pid = id.r, dp = pid < 0.5 ? 1.0e6 : ge.a, edge = 0.0; bool halo = false;
  const ivec2 D[4] = ivec2[4](ivec2(1, 0), ivec2(-1, 0), ivec2(0, 1), ivec2(0, -1));
  for (int i = 0; i < 4; i++) {
    ivec2 q = p + D[i]; if (!inside(q)) continue;
    vec4 qi = texelFetch(tId, q, 0); float dq = depthAt(q);
    if (abs(qi.r - pid) > 0.5) {
      if (dp < dq) edge = max(edge, sh.g);                    // silhouette: drawn on the nearer part
      else halo = true;                                       // ...and the far side is blanked
    } else if (pid > 0.5) {
      bool crease = abs(qi.g - id.g) > 0.5 || dot(ge.xyz, texelFetch(tGeom, q, 0).xyz) < 0.35;   // face group or normal break
      if (crease) { if (dp < dq || (dp == dq && i % 2 == 0)) edge = max(edge, 0.6 * sh.g); }
      else if (dq - dp > 1.1) edge = max(edge, 0.85 * sh.g);  // depth step inside one part
    }
    // second sample of the halo: two away from a nearer part, with the far side in between
    ivec2 q2 = p + 2 * D[i];
    if (inside(q2)) { float p2 = part(q2), d2 = depthAt(q2); if (abs(p2 - pid) > 0.5 && d2 < dp && abs(qi.r - p2) > 0.5 && dq > d2) halo = true; }
  }
  float fade = pid > 0.5 ? clamp(uFade.x - uFade.y * dp, 0.4, 1.0) : 1.0;
  float v = max(max(sh.r * uFillK, edge) * fade, sh.b);     // sh.b: an emissive part, lit whatever the fill and the fade
  v = max(v, ov.r);
  if (halo && !(edge > 0.99 && pid > 0.5)) v = 0.0;
  v = v * (ov.b > 0.5 ? 0.8 : 1.0) + ov.g;                    // door glass
  v += ov.a;                                                  // smoke and fire
  if (uCoreGlow.w > 0.0) { vec2 d = (vec2(p) - uCoreGlow.xy) / uCoreGlow.z; float r2 = dot(d, d); if (r2 < 1.0) v += uCoreGlow.w * (1.0 - r2) * (1.0 - r2) * (pid > 0.5 ? 1.0 : 0.3); }
  // tone: gamma bends the middle, contrast pushes away from the pivot; darks crush to nothing and outlines, which
  // sit well above the pivot, come through brighter, so the picture stays readable
  if (uTone.y != 1.0) v = pow(max(v, 0.0), uTone.y);
  if (uTone.x != 1.0) v = max(0.0, (v - uTone.z) * uTone.x + uTone.z);
  if (uFlash.z > 0.0) { vec2 d = (vec2(p) - uFlash.xy) / (uSize.x * 0.75); float r2 = dot(d, d); if (r2 < 1.3) v += uFlash.z * 1.6 * (1.15 - sqrt(r2)); }
  o = vec4(clamp(v * uGain, 0.0, 4.0), 0.0, 0.0, 1.0);
}`;

const CELL_FS = (ns, nr) => HEAD + `
uniform sampler2D tPic;
uniform vec3 uGA[${ns}], uGB[${ns}], uGC[${ns}];   // shape vectors of the structural glyphs: top, middle, bottom row
uniform float uSI[${ns}], uRamp[${nr}];
uniform float uEdgeGain;                           // brightness of outline characters; 1 at the stock density (see AsciiRenderer)
out vec4 o;
void main(){
  ivec2 c = ivec2(gl_FragCoord.xy), b = c * ivec2(3, 6);
  float v[9]; float mx = 0.0, mn = 9.0, sum = 0.0, pk = 0.0;
  for (int r = 0; r < 3; r++) for (int x = 0; x < 3; x++) {
    float a = texelFetch(tPic, b + ivec2(x, (2 - r) * 2 + 1), 0).r, d = texelFetch(tPic, b + ivec2(x, (2 - r) * 2), 0).r, m = 0.5 * (a + d);
    v[r * 3 + x] = m; sum += m; mx = max(mx, m); mn = min(mn, m); pk = max(pk, max(a, d));
  }
  if (mx < 0.02) { o = vec4(0.0, 0.0, 0.0, 1.0); return; }
  float g, grey;
  if (mx - mn < 0.07 + 0.22 * mx) {                                     // flat: density ramp
    g = uRamp[int(min(${nr - 1}.0, floor(min(1.0, sum / 9.0 * 1.3) * ${nr - 0.01})))];
    grey = clamp(0.1 + pow(min(1.0, sum / 9.0), 0.75), 0.0, 1.0);
  } else {                                                              // structured: nearest glyph shape
    float sc = min(1.0, mx * 1.7) / mx, e[9];
    for (int i = 0; i < 9; i++) { float n = v[i] / mx; e[i] = (min(7.0, floor(n * n * mx * sc * 8.0)) + 0.5) / 8.0; }
    vec3 a = vec3(e[0], e[1], e[2]), m = vec3(e[3], e[4], e[5]), d = vec3(e[6], e[7], e[8]);
    float best = 1.0e9; g = uSI[0];
    for (int i = 0; i < ${ns}; i++) { vec3 x = uGA[i] - a, y = uGB[i] - m, z = uGC[i] - d; float dd = dot(x, x) + dot(y, y) + dot(z, z); if (dd < best) { best = dd; g = uSI[i]; } }
    grey = clamp(0.2 + 0.85 * pow(min(1.0, pk), 0.8), 0.0, 1.0);
    // A coarse cell with an outline in it stands for a patch that, at the stock density, is a few outline cells
    // among many cells of plain face or background. Lit as an outline it would make the coarse picture much the
    // brighter one, so it is lit as that mixture: the outline's share falls with the density, and the rest is
    // what the part of the cell without the line in it (the face behind it, or nothing) would have been given.
    if (uEdgeGain != 1.0) {
      float face = max(mn, (sum - 3.0 * mx) / 6.0);   // a line crosses about three of the nine regions; this is the rest
      grey = grey * uEdgeGain + (face < 0.02 ? 0.0 : clamp(0.1 + pow(min(1.0, face), 0.75), 0.0, 1.0)) * max(0.0, 1.0 - uEdgeGain);
    }
  }
  o = vec4(g / 255.0, grey, 0.0, 1.0);
}`;

// uCell is the size of a glyph in the atlas. At the stock density a character cell on the canvas is exactly that
// many pixels and the glyph is copied texel for texel. At any other density (uLattice.z > 0) the cells are
// uLattice.zw canvas pixels, not necessarily whole numbers, on a lattice whose origin uLattice.xy is placed so the
// lattice grows and shrinks about the centre of the picture; the glyph is then stretched to the cell.
// Two builds of it: the plain one, which is all a frame without post effects pays for (this pass runs once per
// canvas pixel, and on a software rasteriser every operation in it shows), and one with the effects compiled in.
const BLIT_FS = (fx) => HEAD + `
uniform sampler2D tCell, tAtlas, tAtlasB; uniform ivec2 uCell, uCellB, uGrid; uniform vec4 uLattice; uniform float uMatch, uMix;
out vec4 o;
float ink(int g, ivec2 q){ q = clamp(q, ivec2(0), uCell - 1); return texelFetch(tAtlas, ivec2(g * uCell.x + q.x, q.y), 0).r; }
float inkB(int g, ivec2 q){ q = clamp(q, ivec2(0), uCellB - 1); return texelFetch(tAtlasB, ivec2(g * uCellB.x + q.x, q.y), 0).r; }
${fx ? `uniform vec4 uFx;     // invert 0..1, tear (the furthest a row is thrown, in characters), tear seed, tint amount
uniform vec3 uTint;
float h1(float n){ return fract(sin(n * 127.1 + 11.7) * 43758.5453); }
// how many characters this row of characters is thrown sideways: rows tear in bands of two, about a third of them
float tear(float row){
  if (uFx.y <= 0.0) return 0.0;
  float band = floor(row * 0.5), pick = h1(band * 3.7 + uFx.z * 1.31);
  return pick < 0.36 ? floor((h1(band * 9.1 + uFx.z * 0.77) * 2.0 - 1.0) * uFx.y + 0.5) : 0.0;
}
vec4 post(float c){ c = mix(c, 1.0 - c, uFx.x); return vec4(c * mix(vec3(1.0), uTint, uFx.w), 1.0); }
` : 'float tear(float row){ return 0.0; }\nvec4 post(float c){ return vec4(vec3(c), 1.0); }\n'}void main(){
  if (uLattice.z <= 0.0) {
    ivec2 px = ivec2(gl_FragCoord.xy); px.x -= int(tear(float(px.y / uCell.y))) * uCell.x;
    if (px.x < 0 || px.x >= uGrid.x * uCell.x) { o = post(0.0); return; }
    ivec2 c = px / uCell; vec4 cd = texelFetch(tCell, c, 0);
    int g = int(cd.r * 255.0 + 0.5); ivec2 q = px - c * uCell;
    float a = texelFetch(tAtlas, ivec2(g * uCell.x + q.x, q.y), 0).r;
    o = post(floor(a * cd.g * 255.0) / 255.0); return;
  }
  vec2 u = (gl_FragCoord.xy - uLattice.xy) / uLattice.zw; u.x -= tear(floor(u.y)); ivec2 c = ivec2(floor(u));
  if (c.x < 0 || c.y < 0 || c.x >= uGrid.x || c.y >= uGrid.y) { o = post(0.0); return; }
  vec4 cd = texelFetch(tCell, c, 0); int g = int(cd.r * 255.0 + 0.5);
  // nearly nearest-neighbour: glyph strokes stay crisp at every size, with just enough blending where a texel
  // boundary crosses a pixel that the stretch does not crawl
  vec2 f = fract(u) * vec2(uCell) - 0.5; ivec2 i = ivec2(floor(f)); vec2 w = clamp((f - vec2(i) - 0.5) * 3.0 + 0.5, 0.0, 1.0);
  float a = mix(mix(ink(g, i), ink(g, i + ivec2(1, 0)), w.x), mix(ink(g, i + ivec2(0, 1)), ink(g, i + ivec2(1, 1)), w.x), w.y);
  // A character between two whole-pixel sizes is drawn from the glyphs of both, in proportion: as the grid is scaled the
  // strokes thicken and thin evenly, where a switch from one size's glyphs to the next's is a step in brightness
  if (uMix > 0.0) {
    f = fract(u) * vec2(uCellB) - 0.5; i = ivec2(floor(f)); w = clamp((f - vec2(i) - 0.5) * 3.0 + 0.5, 0.0, 1.0);
    a = mix(a, mix(mix(inkB(g, i), inkB(g, i + ivec2(1, 0)), w.x), mix(inkB(g, i + ivec2(0, 1)), inkB(g, i + ivec2(1, 1)), w.x), w.y), uMix);
  }
  o = post(floor(min(1.0, a * cd.g * uMatch) * 255.0) / 255.0);
}`;

const pass = (fragmentShader, uniforms) => new THREE.RawShaderMaterial({ ...V3, vertexShader: QUAD_VS, fragmentShader, uniforms, depthTest: false, depthWrite: false });
export const composeMaterial = (u) => pass(COMPOSE_FS, u);
export const cellMaterial = (u, ns, nr) => pass(CELL_FS(ns, nr), u);
export const blitMaterial = (u, fx = false) => pass(BLIT_FS(fx), u);
