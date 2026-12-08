// Owns the WebGL renderer, the offscreen targets and the order of the passes described in AsciiShader.js.
//
// The character grid has a stock size, fixed by resize(), and a density that can be set every frame. At density d
// a character is 1/d the stock size, so d = 1 is the stock picture, 0.25 a chunky one with a quarter of the
// columns, 2 one with twice as many. Nothing is reallocated when it changes: the canvas keeps its size, the
// passes run in a corner of targets that were made large enough once, and the scene is drawn for exactly as many
// cells as the density asks for, so a coarse picture is a true low-resolution render (outlines one sample wide)
// and not a blur of the fine one. The camera is left alone. Its frustum is only widened by the sliver the last
// partial cells stick out past the canvas, about the centre of the picture, so a point in the scene lands on the
// same canvas pixel at every density.
import * as THREE from 'three';
import { composeMaterial, cellMaterial, blitMaterial, depthOnlyMaterial } from './AsciiShader.js';
import { lightUniforms, applyLights } from './LightRig.js';

export const LAYER = { MESH: 0, LINE: 1, GLASS: 2, PUFF: 3 };
const NEAREST = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false };
const CELL_PX_MIN = 3, CELL_PX_MAX = 96;   // width of a character on the canvas, in device pixels

export class AsciiRenderer {
  constructor(canvas) {
    const r = this.gl = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    if (!r.capabilities.isWebGL2) throw new Error('WebGL 2 is required');
    if (!r.extensions.get('EXT_color_buffer_float') && !r.extensions.get('EXT_color_buffer_half_float')) throw new Error('float render targets are required (EXT_color_buffer_float)');
    r.setPixelRatio(1); r.setClearColor(0x000000, 0); r.autoClear = true;
    this.shared = { ...lightUniforms(), uFade: { value: new THREE.Vector2(1, 0) } };
    this.depthOnly = depthOnlyMaterial();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); this.quad.frustumCulled = false;
    this.quadScene = new THREE.Scene(); this.quadScene.add(this.quad); this.quadCam = new THREE.Camera();
    this.uCompose = { tShade: { value: null }, tGeom: { value: null }, tId: { value: null }, tOver: { value: null }, uSize: { value: new THREE.Vector2() },
      uFade: this.shared.uFade, uFillK: { value: 0.62 }, uGain: { value: 1 }, uFlash: { value: new THREE.Vector3() },
      uCoreGlow: { value: new THREE.Vector4(0, 0, 1, 0) }, uTone: { value: new THREE.Vector3(1, 1, 0.35) } };
    this.uCell = { tPic: { value: null }, uGA: { value: [] }, uGB: { value: [] }, uGC: { value: [] }, uSI: { value: [] }, uRamp: { value: [] }, uEdgeGain: { value: 1 } };
    this.balance = 1;      // how fast an outline's share of a coarse cell falls with the density (see the cell pass)
    this.match = true;     // match each off-stock frame's brightness to the stock grid's (see render)
    this.matched = 1;      // the factor the last frame was scaled by
    this.uBlit = { tCell: { value: null }, tAtlas: { value: null }, tAtlasB: { value: null }, uCell: { value: new THREE.Vector2() }, uCellB: { value: new THREE.Vector2(1, 1) }, uMix: { value: 0 }, uGrid: { value: new THREE.Vector2() }, uLattice: { value: new THREE.Vector4() }, uMatch: { value: 1 },
      uFx: { value: new THREE.Vector4(0, 0, 0, 0) }, uTint: { value: new THREE.Vector3(1, 1, 1) } };
    this.mCompose = composeMaterial(this.uCompose); this.mBlit = blitMaterial(this.uBlit); this.mBlitFx = blitMaterial(this.uBlit, true); this.mCell = null;
    this.targets = []; this.proj = new THREE.Matrix4(); this.widen = new THREE.Matrix4();
  }

  // grid: the stock grid; atlas: its glyphs; maxDensity: the finest picture setDensity() will be asked for
  resize(grid, atlas, maxDensity = 1) {
    const { cols, rows } = grid; this.grid = grid; this.atlas = atlas; this.stockView = null;
    this.W = cols * atlas.cwPx; this.H = rows * atlas.chPx;
    const cap = Math.max(1, Math.min(maxDensity, atlas.cwPx / CELL_PX_MIN));
    this.capCols = cap > 1 ? 2 * Math.ceil((cols * cap) / 2) + 2 : cols; this.capRows = cap > 1 ? 2 * Math.ceil((rows * cap) / 2) + 2 : rows;
    const PW = this.capCols * 3, PH = this.capRows * 6;
    for (const t of this.targets) t.dispose();
    this.gRT = new THREE.WebGLRenderTarget(PW, PH, { ...NEAREST, count: 3, type: THREE.HalfFloatType, depthBuffer: true });
    this.overRT = new THREE.WebGLRenderTarget(PW, PH, { ...NEAREST, depthBuffer: true });
    this.picRT = new THREE.WebGLRenderTarget(PW, PH, { ...NEAREST, type: THREE.HalfFloatType, depthBuffer: false });
    this.cellRT = new THREE.WebGLRenderTarget(this.capCols, this.capRows, { ...NEAREST, depthBuffer: false });
    this.targets = [this.gRT, this.overRT, this.picRT, this.cellRT];
    this.gl.setSize(this.W, this.H, false);
    const u = this.uCompose; u.tShade.value = this.gRT.textures[0]; u.tGeom.value = this.gRT.textures[1]; u.tId.value = this.gRT.textures[2];
    u.tOver.value = this.overRT.texture;
    this.uCell.tPic.value = this.picRT.texture; this.uBlit.tCell.value = this.cellRT.texture;
    this.cellBuf = new Uint8Array(this.capCols * this.capRows * 4);
    this.setDensity(1);
  }

  // Choose the grid for the frames that follow. glyphs(px) returns the atlas for characters `px` device pixels wide
  // (only asked for when the density is not the stock one). Returns the view: { cols, rows, cw, density, stock }.
  setDensity(d, glyphs) {
    const g = this.grid, a0 = this.atlas, cw = Math.min(CELL_PX_MAX, Math.max(CELL_PX_MIN, this.W / this.capCols, a0.cwPx / (d > 0 ? d : 1)));
    if (!glyphs || Math.abs(cw - a0.cwPx) < 1e-6) return (this.view = { cols: g.cols, rows: g.rows, cw: a0.cwPx, ch: a0.chPx, sx: 1, sy: 1, density: 1, stock: true, atlas: a0 });
    const ch = cw * 2, cols = Math.min(this.capCols, 2 * Math.ceil(this.W / cw / 2 - 1e-9)), rows = Math.min(this.capRows, 2 * Math.ceil(this.H / ch / 2 - 1e-9));
    // the glyphs the characters are chosen with are the nearest whole-pixel size's; they are drawn from the sizes either
    // side of the true one, blended (see the blit pass), so nothing steps as the grid is scaled
    const lo = Math.max(CELL_PX_MIN, Math.floor(cw + 1e-6)), mix = cw - lo > 1e-3 ? Math.min(1, cw - lo) : 0;
    return (this.view = { cols, rows, cw, ch, sx: (cols * cw) / this.W, sy: (rows * ch) / this.H, density: a0.cwPx / cw, stock: false, atlas: glyphs(Math.max(CELL_PX_MIN, Math.round(cw))), lo: glyphs(lo), hi: mix > 0 ? glyphs(lo + 1) : null, mix });
  }

  fullscreen(material, target) { this.quad.material = material; this.gl.setRenderTarget(target); this.gl.render(this.quadScene, this.quadCam); }

  // frame: { fillK, gain, flash: [x, y, strength] in stock samples from the top-left, fadeA, fadeB,
  //          lights: a light rig state (LightRig.js; nothing = the stock single light), corePos: the core light's
  //          place in the world, coreGlow: [x, y, radius, strength] in stock samples,
  //          tone: [contrast, gamma, pivot], fx: { invert 0..1, tear 0..1, seed, tint: [r, g, b], tintAmount 0..1 } }
  render(scene, camera, frame) {
    const v = this.view, at = v.atlas; let match = 1;
    // Brightness is matched, not modelled. How much brighter or dimmer a coarse picture is than the fine one depends
    // on what is in it (a frame of flying debris is nearly all outline, a close-up nearly all face), so each frame
    // drawn off the stock density is first drawn to the cells of the stock grid, the light the two grids would put
    // on the canvas is added up, and the characters are scaled by the ratio. The same frame gives the same ratio.
    if (!v.stock && this.match) {
      const stock = this.stockView || (this.stockView = { cols: this.grid.cols, rows: this.grid.rows, cw: this.atlas.cwPx, ch: this.atlas.chPx, sx: 1, sy: 1, density: 1, stock: true, atlas: this.atlas });
      this.cells(scene, camera, frame, stock); const want = this.light(stock);
      this.cells(scene, camera, frame, v); const got = this.light(v);
      if (got > 1e-5 && want > 1e-5) match = Math.min(2.5, Math.max(0.4, want / got));
    } else this.cells(scene, camera, frame, v);
    this.matched = match;
    const b = this.uBlit, la = v.lo || at, hb = v.hi || la; b.tAtlas.value = la.texture; b.uCell.value.set(la.cwPx, la.chPx); b.uGrid.value.set(v.cols, v.rows); b.uMatch.value = match;
    b.tAtlasB.value = hb.texture; b.uCellB.value.set(hb.cwPx, hb.chPx); b.uMix.value = v.hi ? v.mix : 0;
    b.uLattice.value.set((this.W - v.cols * v.cw) / 2, (this.H - v.rows * v.ch) / 2, v.stock ? 0 : v.cw, v.ch);
    // post effects. A tear throws a row up to 7% of the picture's width sideways, whatever the density.
    const fx = frame.fx, tint = fx && fx.tintAmount > 0 && fx.tint ? fx.tint : null;
    b.uFx.value.set(fx ? Math.min(1, Math.max(0, fx.invert || 0)) : 0, fx && fx.tear > 0 ? Math.max(1, fx.tear * v.cols * 0.07) : 0, fx ? fx.seed || 0 : 0, tint ? Math.min(1, fx.tintAmount) : 0);
    if (tint) b.uTint.value.set(tint[0], tint[1], tint[2]);
    this.fullscreen(b.uFx.value.x > 0 || b.uFx.value.y > 0 || b.uFx.value.w > 0 ? this.mBlitFx : this.mBlit, null);
  }

  // the light a view's cells put on the canvas, as a share of full white: each cell's brightness times its glyph's ink
  light(v) {
    const n = v.cols * v.rows, b = this.cellBuf, ia = (v.lo || v.atlas).ink, ib = v.hi ? v.hi.ink : null, m = v.mix || 0; let s = 0;
    this.gl.readRenderTargetPixels(this.cellRT, 0, 0, v.cols, v.rows, b);
    if (ib) for (let i = 0; i < n * 4; i += 4) s += (ia[b[i]] + (ib[b[i]] - ia[b[i]]) * m) * b[i + 1];
    else for (let i = 0; i < n * 4; i += 4) s += ia[b[i]] * b[i + 1];
    // per unit of canvas, not per cell: the last cells of a row or a column hang over the edge, by an amount that steps
    // each time the grid gains or loses a pair of them
    return (s * v.cw * v.ch) / (255 * this.W * this.H);
  }

  // passes 1 to 4 for one view: the scene, the overlays, the composed picture, and one texel per character cell
  cells(scene, camera, frame, v) {
    const r = this.gl, s = this.shared, PW = v.cols * 3, PH = v.rows * 6, at = v.atlas;
    for (const t of [this.gRT, this.overRT, this.picRT]) { t.viewport.set(0, 0, PW, PH); t.scissor.set(0, 0, PW, PH); t.scissorTest = true; }
    this.cellRT.viewport.set(0, 0, v.cols, v.rows); this.cellRT.scissor.set(0, 0, v.cols, v.rows); this.cellRT.scissorTest = true;
    if (at.uniforms === undefined) { const S = at.structIndex, V = (a, b) => S.map((g) => new THREE.Vector3(...at.vec[g].slice(a, b))); at.uniforms = { uGA: V(0, 3), uGB: V(3, 6), uGC: V(6, 9), uSI: S.slice(), uRamp: at.rampIndex.slice() }; }
    const c = this.uCell; for (const k in at.uniforms) c[k].value = at.uniforms[k];
    c.uEdgeGain.value = v.stock ? 1 : Math.min(1.25, Math.max(0.12, Math.pow(v.density, this.balance)));
    if (!this.mCell) this.mCell = cellMaterial(c, at.structIndex.length, at.rampIndex.length);
    // the same camera at every density: only the edges of the frustum move out to the edge of the last cells
    this.proj.copy(camera.projectionMatrix);
    if (!v.stock) { camera.projectionMatrix.premultiply(this.widen.makeScale(1 / v.sx, 1 / v.sy, 1)); camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert(); }
    applyLights(s, camera, frame.lights, frame.corePos);
    s.uFade.value.set(frame.fadeA, frame.fadeB);
    // 1. scene: shading, normals + depth, ids
    camera.layers.set(LAYER.MESH); r.setRenderTarget(this.gRT); r.render(scene, camera);
    // 2. overlays, depth-tested against the same meshes
    r.setRenderTarget(this.overRT); scene.overrideMaterial = this.depthOnly; r.render(scene, camera); scene.overrideMaterial = null;
    r.autoClear = false;
    for (const l of [LAYER.LINE, LAYER.GLASS, LAYER.PUFF]) { camera.layers.set(l); r.render(scene, camera); }
    r.autoClear = true;
    camera.projectionMatrix.copy(this.proj); camera.projectionMatrixInverse.copy(this.proj).invert();
    // 3. compose -> 4. cells
    const u = this.uCompose, k = this.atlas.cwPx / v.cw, g = this.grid; u.uSize.value.set(PW, PH); u.uFillK.value = frame.fillK; u.uGain.value = frame.gain;
    u.uFlash.value.set((frame.flash[0] - g.PW / 2) * k + PW / 2, PH / 2 - (frame.flash[1] - g.PH / 2) * k, frame.flash[2]);
    const cg = frame.coreGlow, tone = frame.tone;
    if (cg && cg[3] > 0) u.uCoreGlow.value.set((cg[0] - g.PW / 2) * k + PW / 2, PH / 2 - (cg[1] - g.PH / 2) * k, Math.max(1, cg[2] * k), cg[3]); else u.uCoreGlow.value.w = 0;
    u.uTone.value.set(tone ? tone[0] : 1, tone ? tone[1] : 1, tone ? tone[2] ?? 0.35 : 0.35);
    this.fullscreen(this.mCompose, this.picRT);
    this.fullscreen(this.mCell, this.cellRT);
  }

  // glyph index and brightness of every cell of the current view, top row first (for tests and text export)
  readCells() {
    const { cols, rows } = this.view, b = this.cellBuf, out = { cols, rows, ch: new Uint8Array(cols * rows), g: new Uint8Array(cols * rows) };
    this.gl.readRenderTargetPixels(this.cellRT, 0, 0, cols, rows, b);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) { const i = ((rows - 1 - y) * cols + x) * 4; out.ch[y * cols + x] = b[i]; out.g[y * cols + x] = b[i + 1]; }
    return out;
  }
}
