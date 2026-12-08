// The light rig: four lights that shade the parts before the picture is turned into characters.
//
//   key      a directional light. azimuth (radians round the vertical, 0 = from the front, +x to the right of it),
//            elevation, intensity. It is the light the engine always had; swept round, the shading and the
//            character ramp travel across the drum and the cabinet with it.
//   rim      an edge light fixed to the camera: it brightens faces that turn away from the eye, toward the side it
//            comes from, so a silhouette stays separate from what is behind it
//   core     a point light inside the machine (at a part, which it follows when the machine moves or comes apart, or
//            at a fixed point). It lights the faces that look at it, falling off with distance, and puts a glow on
//            the picture round where it is.
//   strobe   a flash: a directional light from the camera's side (or from a given direction) with an ambient share,
//            meant to be pulsed for a frame or two
//   ambient  the floor under all of them
//
// A state is plain data, { key: { dir | azimuth + elevation, intensity }, ambient, rim: { intensity, azimuth,
// elevation, power }, core: { intensity, at, offset, radius, glow }, strobe: { intensity, azimuth, elevation,
// ambient } }; whatever is left out is the stock rig, which is exactly the single light of the unscripted engine.
// Nothing here keeps state between frames.
import * as THREE from 'three';

const norm = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
export const KEY_DIR = norm([0.5, 0.72, 0.55]);
export const STOCK = {
  key: { dir: KEY_DIR, azimuth: Math.atan2(KEY_DIR[0], KEY_DIR[2]), elevation: Math.asin(KEY_DIR[1]), intensity: 1 },
  ambient: 0.2,
  rim: { intensity: 0, azimuth: 0.5, elevation: 0.75, power: 2.2 },
  core: { intensity: 0, at: 'drum', offset: [0, 0, 0], radius: 18, glow: 0.5 },
  strobe: { intensity: 0, azimuth: null, elevation: null, ambient: 0.35 },
};
export const direction = (azimuth, elevation) => [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation)];

// the uniforms every part material shares
export function lightUniforms() {
  return { uLight: { value: new THREE.Vector3(0, 0, 1) }, uKey: { value: new THREE.Vector2(1, STOCK.ambient) }, uRim: { value: new THREE.Vector4(0, 0.8, -0.6, 0) },
    uCore: { value: new THREE.Vector4(0, 0, 0, 0) }, uStrobe: { value: new THREE.Vector4(0, 0, 1, 0) }, uLightP: { value: new THREE.Vector3(STOCK.core.radius, STOCK.rim.power, STOCK.strobe.ambient) } };
}

const V = new THREE.Vector3();
// Push a state into the uniforms, for this camera. corePos: the core light's place in the world (the caller knows
// where the part it rides on is), or null for no core light.
export function applyLights(u, camera, state, corePos) {
  const s = state || STOCK, key = s.key || STOCK.key, rim = s.rim || STOCK.rim, core = s.core || STOCK.core, strobe = s.strobe || STOCK.strobe, view = camera.matrixWorldInverse;
  const kd = key.dir || direction(key.azimuth ?? STOCK.key.azimuth, key.elevation ?? STOCK.key.elevation);
  u.uLight.value.set(kd[0], kd[1], kd[2]).transformDirection(view);
  u.uKey.value.set(key.intensity ?? 1, s.ambient ?? STOCK.ambient);
  // the rim comes from behind the subject, off to one side and above: fixed to the camera, so it is given in view space
  const ra = rim.azimuth ?? STOCK.rim.azimuth, re = rim.elevation ?? STOCK.rim.elevation;
  u.uRim.value.set(Math.sin(ra) * Math.cos(re), Math.sin(re), -Math.cos(ra) * Math.cos(re), Math.max(0, rim.intensity || 0));
  if (corePos && core.intensity > 0) { V.set(corePos[0], corePos[1], corePos[2]).applyMatrix4(view); u.uCore.value.set(V.x, V.y, V.z, core.intensity); } else u.uCore.value.w = 0;
  if (strobe.azimuth === null || strobe.azimuth === undefined) u.uStrobe.value.set(0, 0.16, 0.987, Math.max(0, strobe.intensity || 0));
  else { const d = direction(strobe.azimuth, strobe.elevation ?? 0.4); V.set(d[0], d[1], d[2]).transformDirection(view); u.uStrobe.value.set(V.x, V.y, V.z, Math.max(0, strobe.intensity || 0)); }
  u.uLightP.value.set(Math.max(1, core.radius ?? STOCK.core.radius), rim.power ?? STOCK.rim.power, strobe.ambient ?? STOCK.strobe.ambient);
}
