// Hands on the machine. Mouse, trackpad and touch all arrive as pointer events:
//
//   drag on empty space      orbit              shift / right / middle drag      pan
//   alt-drag anywhere        orbit, even with a part under the cursor
//   wheel, pinch             zoom toward the cursor
//   drag on a part           take hold of it: it is pulled off its mount, carried, and thrown on release
//   wheel while holding      push the part away / pull it closer
//   press on a HUD button    run its command
//
// Parts are found by casting a ray from the camera through the cursor against the same meshes that are drawn,
// so what lights up is exactly what is under the pointer in the ASCII picture.
import * as THREE from 'three';
import { clamp } from '../core/math.js';
import { LAYER } from '../renderer/AsciiRenderer.js';
import { highlight } from '../renderer/SceneGraph.js';

const TAP_PX = 6, TAP_MS = 350, ORBIT = 0.0055;

export class Interaction {
  // ctx: { stage, camera, rig, hud, physics, machine, grid(): the picture grid, run(id, arg): a command, tap(): a click on nothing, title(part) }
  constructor(ctx) {
    Object.assign(this, ctx);
    this.ray = new THREE.Raycaster(); this.ray.layers.set(LAYER.MESH); this.ray.layers.enable(LAYER.GLASS);
    this.ndc = new THREE.Vector2(); this.fwd = new THREE.Vector3();
    this.meshes = this.machine.parts.filter((p) => p.mesh).map((p) => p.mesh);
    this.pts = new Map();       // pointers that are down: id -> { x, y }
    this.mode = null;           // null | 'orbit' | 'pan' | 'pinch' | 'part' | 'button'
    this.mouse = null;          // where the mouse is, for hover
    this.hover = null; this.point = null; this.over = null; this.pressed = null; this.depth = 0; this.moved = 0; this.downT = 0; this.gest = null; this.cursor = '';
    this.used = false;          // the operator has touched something (dismisses the opening hint)
    const s = this.stage;
    s.addEventListener('pointerdown', (e) => this.down(e));
    s.addEventListener('pointermove', (e) => this.move(e));
    s.addEventListener('pointerup', (e) => this.up(e));
    s.addEventListener('pointercancel', (e) => this.up(e));
    s.addEventListener('pointerleave', () => { this.mouse = null; });
    s.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    s.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // a client position as a fraction of the stage, in picture samples, and the samples per CSS pixel
  at(x, y) { const r = this.stage.getBoundingClientRect(), g = this.grid(), u = (x - r.left) / r.width, v = (y - r.top) / r.height; return { u, v, sx: u * g.PW, sy: v * g.PH, spc: g.PW / r.width }; }
  aimRay(x, y) { const a = this.at(x, y); this.ndc.set(a.u * 2 - 1, 1 - a.v * 2); this.ray.setFromCamera(this.ndc, this.camera); return this.ray.ray; }
  button(x, y) { const a = this.at(x, y), g = this.hud.grid; return this.hud.buttonAt(Math.floor(a.u * g.cols), Math.floor(a.v * g.rows)); }

  // the part under a client position, and the point on it (glass belongs to its door, the rotor to its motor)
  pick(x, y) {
    this.aimRay(x, y);
    const h = this.ray.intersectObjects(this.meshes, false)[0]; if (!h) return null;
    let p = h.object.userData.part; if (p.follow) p = p.follow; if (p.axleTo) p = this.machine.byName[p.axleTo];
    return this.physics.canGrab(p) ? { part: p, point: h.point } : null;
  }
  // where the cursor points on the plane, parallel to the screen, that the held point is in
  aim(x, y) { const r = this.aimRay(x, y), s = this.depth / r.direction.dot(this.camera.getWorldDirection(this.fwd)); return [r.origin.x + r.direction.x * s, r.origin.y + r.direction.y * s, r.origin.z + r.direction.z * s]; }
  // centre and spread of a two-finger gesture
  gesture() { const [a, b] = [...this.pts.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) }; }

  down(e) {
    this.used = true;
    try { this.stage.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone; the drag still works inside the stage */ }
    this.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pts.size === 2) { this.cancel(); this.mode = 'pinch'; this.gest = this.gesture(); return; }
    if (this.pts.size > 2) return;
    this.downT = performance.now(); this.moved = 0; this.pressed = null;
    const b = this.button(e.clientX, e.clientY);
    if (b) { this.mode = 'button'; this.pressed = b.id; this.run(b.id, b.frac); return; }
    if (e.button === 0 && !e.shiftKey && !e.altKey) {
      const h = this.pick(e.clientX, e.clientY);
      if (h) {
        const eye = this.camera.position, f = this.camera.getWorldDirection(this.fwd), a = this.at(e.clientX, e.clientY);
        this.depth = (h.point.x - eye.x) * f.x + (h.point.y - eye.y) * f.y + (h.point.z - eye.z) * f.z;
        // a mounted part lets go after about 34 CSS pixels of pull, whatever the zoom (within reason)
        const pull = clamp((this.depth / this.rig.pose.F3) * a.spc * 34, 0.8, 5);
        if (this.physics.grab(h.part, [h.point.x, h.point.y, h.point.z], pull)) { this.mode = 'part'; return; }
      }
    }
    this.mode = e.button !== 0 || e.shiftKey ? 'pan' : 'orbit';
  }

  move(e) {
    if (e.pointerType === 'mouse') this.mouse = { x: e.clientX, y: e.clientY };
    const p = this.pts.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY; this.moved += Math.abs(dx) + Math.abs(dy);
    if (this.mode === 'pinch' && this.pts.size === 2) {
      const g = this.gesture(), a = this.at(g.x, g.y);
      this.rig.dolly(this.gest.d / Math.max(1, g.d), a.sx, a.sy); this.rig.pan((g.x - this.gest.x) * a.spc, (g.y - this.gest.y) * a.spc); this.gest = g;
    } else if (this.mode === 'orbit') this.rig.orbit(-dx * ORBIT, dy * ORBIT);
    else if (this.mode === 'pan') { const a = this.at(e.clientX, e.clientY); this.rig.pan(dx * a.spc, dy * a.spc); }
    else if (this.mode === 'button' && this.pressed === 'wear') {   // the wear bar is a slider
      const z = this.hud.zone('wear'), a = this.at(e.clientX, e.clientY);
      if (z) this.run('wear', clamp((a.u * this.hud.grid.cols - z.x0) / (z.x1 - z.x0), 0, 1));
    }
  }

  up(e) {
    if (!this.pts.delete(e.pointerId)) return;
    if (this.mode === 'part') this.physics.release();
    else if (this.mode === 'orbit' && this.moved < TAP_PX && performance.now() - this.downT < TAP_MS) this.tap();
    if (this.pts.size === 1 && this.mode === 'pinch') { this.mode = 'orbit'; this.moved = 99; }   // one finger left: carry on orbiting
    else if (!this.pts.size) this.mode = null;
  }

  wheel(e) {
    e.preventDefault(); this.used = true;
    const d = clamp(e.deltaY * (e.deltaMode === 1 ? 16 : 1), -300, 300), f = Math.exp(d * (e.ctrlKey ? 0.012 : 0.0018));   // ctrl: a trackpad pinch
    if (this.mode === 'part') { this.depth = clamp(this.depth * f, 8, 2500); return; }
    const a = this.at(e.clientX, e.clientY); this.rig.dolly(f, a.sx, a.sy);
  }

  // let go of whatever is held
  cancel() { if (this.mode === 'part') { this.physics.release(); this.mode = this.pts.size ? 'orbit' : null; } }

  // once per displayed frame, before the simulation steps
  update(dt) {
    this.rig.tick(dt);
    const ph = this.physics; let cur = '';
    if (this.mode === 'part') {
      if (!ph.hold) this.mode = this.pts.size ? 'orbit' : null;       // it was taken out of the hand (reset, reassembly)
      else { const p = this.pts.values().next().value; ph.dragTo(this.aim(p.x, p.y)); cur = 'grabbing'; }
    }
    this.hover = null; this.point = null; this.over = null;
    if (!this.mode && this.mouse) {
      const b = this.button(this.mouse.x, this.mouse.y);
      if (b) { this.over = b.id; cur = 'pointer'; }
      else { const h = this.pick(this.mouse.x, this.mouse.y); if (h) { this.hover = h.part; this.point = h.point; cur = 'grab'; } }
    } else if (this.mode === 'button') this.over = this.pressed;
    if (cur !== this.cursor) this.stage.style.cursor = this.cursor = cur;
    highlight(this.machine, this.hover, ph.hold && ph.hold.part);
  }

  // the name tag for the HUD: on the part in the hand, else on the part under the cursor (call after the camera has been posed)
  tag() {
    const h = this.physics.hold, part = h ? h.part : this.hover, at = h ? h.anchor : this.point && [this.point.x, this.point.y, this.point.z];
    if (!part || !at) return null;
    const s = this.rig.project(at); if (s.z < 4) return null;
    return { ...this.hud.cell(s), text: this.title(part), held: !!h };
  }
}
