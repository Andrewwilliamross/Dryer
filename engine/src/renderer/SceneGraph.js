// Builds the Three.js scene from the parts: one group per rigid body, holding its mesh, its detail lines and any
// part that rides on it (the door glass). Each frame the groups copy their pose from the physics bodies.
import * as THREE from 'three';
import { partMaterial, lineMaterial, glassMaterial } from './AsciiShader.js';
import { LAYER } from './AsciiRenderer.js';

export function buildScene(machine, shared) {
  const scene = new THREE.Scene(), lines = lineMaterial(shared), glass = glassMaterial(shared);
  for (const p of machine.parts) {
    const g = p.group = new THREE.Group(); g.name = p.name;
    if (p.geo.mesh) {
      const m = p.mesh = new THREE.Mesh(p.geo.mesh, p.glass ? glass : partMaterial(p, shared)); m.layers.set(p.glass ? LAYER.GLASS : LAYER.MESH); m.frustumCulled = false; g.add(m);
      m.userData.part = p; p.boost = p.glass ? null : m.material.uniforms.uBoost;   // for picking, and for lighting the part up
      p.glow = p.glass ? null : m.material.uniforms.uGlow;                         // the emissive override, 0..1
    }
    if (p.geo.lines) { const l = new THREE.LineSegments(p.geo.lines, lines); l.layers.set(LAYER.LINE); l.frustumCulled = false; g.add(l); }
    if (p.follow) p.follow.group.add(g); else scene.add(g);
  }
  return scene;
}

// alpha < 1 draws the pose that far between the last two physics steps (smooth motion on fast displays and in
// slow motion); alpha = 1 is exactly the state after the last step.
const QA = new THREE.Quaternion(), QB = new THREE.Quaternion();
export function syncScene(machine, alpha = 1) {
  for (const p of machine.parts) {
    if (!p.body) continue;
    const t = p.body.translation(), r = p.body.rotation(), a = alpha < 1 ? p.prev : null;
    if (a) {
      p.group.position.set(a[0] + (t.x - a[0]) * alpha, a[1] + (t.y - a[1]) * alpha, a[2] + (t.z - a[2]) * alpha);
      p.group.quaternion.copy(QA.set(a[3], a[4], a[5], a[6])).slerp(QB.set(r.x, r.y, r.z, r.w), alpha);
    } else { p.group.position.set(t.x, t.y, t.z); p.group.quaternion.set(r.x, r.y, r.z, r.w); }
  }
}

// Light up the part under the cursor and, more strongly, the one in the hand (a shaft lights with its housing).
const same = (p, q) => !!q && (p === q || p.axleTo === q.name);
export function highlight(machine, hover, held) {
  for (const p of machine.parts) if (p.boost) p.boost.value = same(p, held) ? 1 : same(p, hover) ? 0.55 : 0;
}

// Per-part emissive: glowOf(name) gives 0..1 for a part (the director's highlight envelopes), or pass nothing to
// put every part out. Returns the names of the parts that are lit, brightest first.
export function setEmissive(machine, glowOf) {
  const lit = [];
  for (const p of machine.parts) {
    if (!p.glow) continue;
    const g = glowOf ? glowOf(p.name) : 0; p.glow.value = g > 0.002 ? Math.min(1, g) : 0;
    if (p.glow.value > 0) lit.push([p.name, p.glow.value]);
  }
  return lit.sort((a, b) => b[1] - a[1]);
}
