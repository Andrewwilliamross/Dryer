// Builds the Three.js scene from the parts: one group per rigid body, holding its mesh, its detail lines and any
// part that rides on it (the door glass). Each frame the groups copy their pose from the physics bodies.
import * as THREE from 'three';
import { partMaterial, lineMaterial, glassMaterial } from './AsciiShader.js';
import { LAYER } from './AsciiRenderer.js';

export function buildScene(machine, shared) {
  const scene = new THREE.Scene(), lines = lineMaterial(shared), glass = glassMaterial(shared);
  for (const p of machine.parts) {
    const g = p.group = new THREE.Group(); g.name = p.name;
    if (p.geo.mesh) { const m = new THREE.Mesh(p.geo.mesh, p.glass ? glass : partMaterial(p, shared)); m.layers.set(p.glass ? LAYER.GLASS : LAYER.MESH); m.frustumCulled = false; g.add(m); }
    if (p.geo.lines) { const l = new THREE.LineSegments(p.geo.lines, lines); l.layers.set(LAYER.LINE); l.frustumCulled = false; g.add(l); }
    if (p.follow) p.follow.group.add(g); else scene.add(g);
  }
  return scene;
}

export function syncScene(machine) {
  for (const p of machine.parts) {
    if (!p.body) continue;
    const t = p.body.translation(), r = p.body.rotation();
    p.group.position.set(t.x, t.y, t.z); p.group.quaternion.set(r.x, r.y, r.z, r.w);
  }
}
