# Dryer engine

A gas tumble dryer that runs, wears out, shakes itself apart, explodes into a labelled exploded view and reassembles, drawn as greyscale ASCII. This is the modular, GPU version of `../standalone/dryer.html`:

- **Three.js** scene built from the same 60 parts (10,500 triangles, 2,223 detail lines), ported builder for builder.
- **Rapier3D** rigid bodies, joints and floor collisions, stepped at a fixed 1/60 s.
- **WebGL ASCII post-process**: depth + normal + part-id edge detection, halos, glyph shape matching, all in GLSL.
- **SignalBus**: every physical and visual parameter is driven through one interface, with a default driver that plays the whole 50-second lifecycle from the clock.

```
npm install
npm run dev        # http://localhost:5173
npm run build      # production build in dist/
npm run verify     # end-to-end checks against dist/ (needs Playwright + Chromium)
npm run video      # preview.mp4: 12 s at 60 fps from t=16 s (needs Playwright + ffmpeg)
```

Controls: `SPACE` play/pause, `<` `>` (or arrow keys) scrub one second, with shift a tenth, `R` reset. `?t=21.3` opens paused on a moment, `?cols=360` sets the character density.

## Layout

```
src/
  main.js                 bootstrap, fixed-timestep loop, controls, window.__dryer
  core/                   maths, seeded PRNG, the timeline constants
  parts/
    MeshFactory.js        lathe, holePlate, tube, ribbon, fins, blob, box, detail lines -> THREE.BufferGeometry
    Cabinet.js            base pan, side panels, back, top plate, control panel, front cover, door seal, door, glass
    DrumAssembly.js       bulkheads, lint filter, drum + baffles, belt, heater duct, four rollers
    DriveAndHeat.js       motor, rotor, blower wheel + housing, exhaust, idler, gas valve, burner, funnel, pipe, harness
    LoadAndFasteners.js   four towels, one sock, 24 screws
    ExplodedLayout.js     exploded-view targets (landscape and portrait) and blast directions
  physics/
    PhysicsWorld.js       Rapier world, floor, one body + collider per part, fixed step
    Chassis.js            the kinematic machine frame: hop, rock, rattle, wander
    Constraints.js        fixed joints, hinge, latch, motorised axles, and the rules by which they break
    BlastController.js    radial impulse, spin, damped springs to the exploded pose and back home
  sequencer/
    SignalBus.js          channels, triggers, TimelineDriver (default) and TrackDriver (pre-computed data)
    CameraRig.js          keyframed camera, framing maths, shake and sway hooks
  renderer/
    AsciiShader.js        all GLSL: scene materials, overlay materials, compose / cell / blit passes
    AsciiRenderer.js      render targets and pass order
    GlyphAtlas.js         procedural glyph texture and glyph shape vectors
    SceneGraph.js         parts -> scene objects, pose sync from physics
    Effects.js            sparks, smoke, fireball, shock ring, floor scorch
    HudOverlay.js         2D canvas: telemetry, fault log, timeline, callouts, tags
scripts/
  render_video.mjs        deterministic MP4 export
  verify.mjs              end-to-end checks
```

## How the physics is arranged

Before the blast the machine frame is one kinematic body. What hangs off it:

| parts | held by | breaks when |
| --- | --- | --- |
| 6 cabinet panels | fixed joints whose anchors move outward as stress rises (the cabinet gaps, rattles, then bulges) | the blast |
| 24 screws | fixed joints, each with its own strength | stress exceeds the strength, a percussion hit gets lucky, or `popScrew()`; the screw gets an impulse, spins, falls and bounces |
| door | hinge (revolute, limited) + latch (fixed) | latch at `T_LATCH`, hinge at the blast |
| drum, 4 rollers, blower wheel | revolute joints with velocity motors | the blast |
| rotor | revolute joint to the motor housing | never: it stays on its shaft |
| everything else | kinematic, following the frame | becomes dynamic at the blast |

At `T_BOOM` every structural joint is removed, every body becomes dynamic and receives a radial impulse and spin, and gravity and the floor act on it. A damped spring then fades in over two seconds and carries each part to its place in the exploded view; at `T_RE` a stiffer one carries it home. Parts collide with the floor but not with each other: they start nested inside one another, and letting them collide would make the first frame of the blast a solver explosion rather than a designed one.

The simulation is deterministic. Because physics has history, `seek` and `stepFrame` reach a frame by replaying from the start (about a second for the full 50 s); the result is identical every time.

## SignalBus

| channel (0..1) | drives |
| --- | --- |
| `kick` | chassis hop, camera shake, drum torque |
| `snare`, `other_perc` | sparks, HUD glitch, chance of a screw popping |
| `bass` | drum and motor speed, panel rattle |
| `vocals`, `other_harm`, `air` | smoke emission, camera sway, contrast |
| `brightness` | picture gain (0.5 is neutral) |
| `stress` | wear: joint load, cabinet gap, heat, how close to failure |
| `phase` | read-only, 0..5 |

Triggers: `triggerSpark(n)`, `popScrew()`, `triggerBlast()`, `pushFault(label)`, `breakLatch()`, `ejectSock()`, `reassemble()`.

A track handed to `loadTrack` can carry the same triggers as `events`, each `{ t, type }` with `type` one of `spark` (with `n`), `screw`, `latch`, `sock`, `blast`, `reassemble` and `fault` (with `label`, which goes through `pushFault` into the HUD's log); a track with events of its own silences the default lifecycle's. Its `phases` retime the whole lifecycle, `T_END` (the length of the loop) included. Retiming changes when the stress arrives, not how much each screw can take: that is settled when the machine is built. `../dryer-audio-encoder` writes such a track from a song (`--engine-track`).

Three ways to plug an audio system in, none of which touch the rest of the engine:

```js
const bus = window.__dryer.bus;

// 1. poke values on top of the default lifecycle
window.__dryer.setSignals({ kick: 1.0, snare: 1.0 });   // null for a channel, or no argument, releases

// 2. hand over pre-computed data
bus.loadTrack({ fps: 60, frames: [{ kick: 0.8, bass: 0.4 }, ...], events: [{ t: 21, type: 'blast' }], phases: { T_BOOM: 21 } });

// 3. replace the driver
bus.setDriver({ reset() {}, sample(t, frame, bus) { return { kick, snare, bass, vocals, other_perc, other_harm, air, brightness, stress }; } });
```

`window.__dryer = { stepFrame(i), seek(t), setSignals(obj), getStats(), getBody(name), text(), play(), pause(), bus, TL }`.

## Picture pipeline

1. **Scene pass** at 3x6 samples per character cell, into three targets: (luminance, outline strength), (view normal, linear depth), (part id, face group).
2. **Overlay pass** into one target, depth-tested against the meshes: detail lines and sparks (max blend), glass highlight, smoke and fire (additive).
3. **Compose pass**: a silhouette where the part id changes, drawn on the nearer side, with the far side blanked for two samples (the halo); a crease where the face group or the normal breaks; a step where depth jumps inside one part; then depth fade, glass, smoke, flash.
4. **Cell pass**, one texel per cell: nine sample regions; flat cells take the density ramp ` ..::--==++**##%@`, structured cells take the nearest of the 28 structural glyphs by measured shape.
5. **Blit pass** at full resolution: glyph atlas times cell brightness. The HUD is a 2D canvas on the same grid.

## Differences from the single-file reference

- The reference is a closed-form function of time; this is a simulation, so the blast and the screws never fall quite the same way as in the reference (they do fall the same way on every run of this engine).
- The reference slowed time for two seconds after the blast. Physics here always steps at 1/60 s, so there is no slow motion.
- The reference has 60 parts, not about 70; all 60 are ported.
