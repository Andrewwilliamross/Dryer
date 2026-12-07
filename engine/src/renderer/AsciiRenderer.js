// Owns the WebGL renderer, the offscreen targets and the order of the passes described in AsciiShader.js.
import * as THREE from 'three';
import { composeMaterial, cellMaterial, blitMaterial, depthOnlyMaterial } from './AsciiShader.js';

export const LAYER = { MESH: 0, LINE: 1, GLASS: 2, PUFF: 3 };
const NEAREST = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false };

export class AsciiRenderer {
  constructor(canvas) {
    const r = this.gl = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    if (!r.capabilities.isWebGL2) throw new Error('WebGL 2 is required');
    if (!r.extensions.get('EXT_color_buffer_float') && !r.extensions.get('EXT_color_buffer_half_float')) throw new Error('float render targets are required (EXT_color_buffer_float)');
    r.setPixelRatio(1); r.setClearColor(0x000000, 0); r.autoClear = true;
    this.shared = { uLight: { value: new THREE.Vector3(0, 0, 1) }, uFade: { value: new THREE.Vector2(1, 0) } };
    this.depthOnly = depthOnlyMaterial();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); this.quad.frustumCulled = false;
    this.quadScene = new THREE.Scene(); this.quadScene.add(this.quad); this.quadCam = new THREE.Camera();
    this.uCompose = { tShade: { value: null }, tGeom: { value: null }, tId: { value: null }, tOver: { value: null }, uSize: { value: new THREE.Vector2() },
      uFade: this.shared.uFade, uFillK: { value: 0.62 }, uGain: { value: 1 }, uFlash: { value: new THREE.Vector3() } };
    this.uCell = { tPic: { value: null }, uGA: { value: [] }, uGB: { value: [] }, uGC: { value: [] }, uSI: { value: [] }, uRamp: { value: [] } };
    this.uBlit = { tCell: { value: null }, tAtlas: { value: null }, uCell: { value: new THREE.Vector2() } };
    this.mCompose = composeMaterial(this.uCompose); this.mBlit = blitMaterial(this.uBlit); this.mCell = null;
    this.targets = [];
  }

  resize(grid, atlas) {
    const { cols, rows, PW, PH } = grid; this.grid = grid;
    for (const t of this.targets) t.dispose();
    this.gRT = new THREE.WebGLRenderTarget(PW, PH, { ...NEAREST, count: 3, type: THREE.HalfFloatType, depthBuffer: true });
    this.overRT = new THREE.WebGLRenderTarget(PW, PH, { ...NEAREST, depthBuffer: true });
    this.picRT = new THREE.WebGLRenderTarget(PW, PH, { ...NEAREST, type: THREE.HalfFloatType, depthBuffer: false });
    this.cellRT = new THREE.WebGLRenderTarget(cols, rows, { ...NEAREST, depthBuffer: false });
    this.targets = [this.gRT, this.overRT, this.picRT, this.cellRT];
    this.gl.setSize(cols * atlas.cwPx, rows * atlas.chPx, false);
    const u = this.uCompose; u.tShade.value = this.gRT.textures[0]; u.tGeom.value = this.gRT.textures[1]; u.tId.value = this.gRT.textures[2];
    u.tOver.value = this.overRT.texture; u.uSize.value.set(PW, PH);
    const c = this.uCell, S = atlas.structIndex; c.tPic.value = this.picRT.texture;
    c.uGA.value = S.map((g) => new THREE.Vector3(...atlas.vec[g].slice(0, 3))); c.uGB.value = S.map((g) => new THREE.Vector3(...atlas.vec[g].slice(3, 6)));
    c.uGC.value = S.map((g) => new THREE.Vector3(...atlas.vec[g].slice(6, 9))); c.uSI.value = S.slice(); c.uRamp.value = atlas.rampIndex.slice();
    if (!this.mCell) this.mCell = cellMaterial(c, S.length, atlas.rampIndex.length);
    this.uBlit.tCell.value = this.cellRT.texture; this.uBlit.tAtlas.value = atlas.texture; this.uBlit.uCell.value.set(atlas.cwPx, atlas.chPx);
    this.cellBuf = new Uint8Array(cols * rows * 4);
  }

  fullscreen(material, target) { this.quad.material = material; this.gl.setRenderTarget(target); this.gl.render(this.quadScene, this.quadCam); }

  // frame: { fillK, gain, flash: [x, y, strength] in samples from the top-left, fadeA, fadeB, light: world-space unit vector }
  render(scene, camera, frame) {
    const r = this.gl, s = this.shared;
    s.uLight.value.set(...frame.light).transformDirection(camera.matrixWorldInverse);
    s.uFade.value.set(frame.fadeA, frame.fadeB);
    // 1. scene: shading, normals + depth, ids
    camera.layers.set(LAYER.MESH); r.setRenderTarget(this.gRT); r.render(scene, camera);
    // 2. overlays, depth-tested against the same meshes
    r.setRenderTarget(this.overRT); scene.overrideMaterial = this.depthOnly; r.render(scene, camera); scene.overrideMaterial = null;
    r.autoClear = false;
    for (const l of [LAYER.LINE, LAYER.GLASS, LAYER.PUFF]) { camera.layers.set(l); r.render(scene, camera); }
    r.autoClear = true;
    // 3. compose -> 4. cells -> 5. glyphs
    const u = this.uCompose; u.uFillK.value = frame.fillK; u.uGain.value = frame.gain; u.uFlash.value.set(frame.flash[0], this.grid.PH - frame.flash[1], frame.flash[2]);
    this.fullscreen(this.mCompose, this.picRT);
    this.fullscreen(this.mCell, this.cellRT);
    this.fullscreen(this.mBlit, null);
  }

  // glyph index and brightness of every cell, top row first (for tests and text export)
  readCells() {
    const { cols, rows } = this.grid, b = this.cellBuf, out = { ch: new Uint8Array(cols * rows), g: new Uint8Array(cols * rows) };
    this.gl.readRenderTargetPixels(this.cellRT, 0, 0, cols, rows, b);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) { const i = ((rows - 1 - y) * cols + x) * 4; out.ch[y * cols + x] = b[i]; out.g[y * cols + x] = b[i + 1]; }
    return out;
  }
}
