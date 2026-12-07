# Dryer engine

A gas tumble dryer, drawn as greyscale ASCII, that you can walk around, take apart by hand, wear out, blow up into a labelled exploded view and put back together. This is the modular, GPU version of `../standalone/dryer.html`:

- **Three.js** scene built from the same 60 parts (10,500 triangles, 2,223 detail lines), ported builder for builder.
- **Rapier3D** rigid bodies, joints and collisions, stepped at a fixed 1/60 s.
- **WebGL ASCII post-process**: depth + normal + part-id edge detection, halos, glyph shape matching, all in GLSL.
- **Hands on**: a free orbit camera, every part pickable under the cursor, parts pulled off their mounts and carried and thrown with a spring to the pointer.
- **SignalBus**: every physical and visual parameter is driven through one interface, with a hands-on driver (the default) and a driver that plays the whole 50-second lifecycle from the clock.

```
npm install
npm run dev        # http://localhost:5173
npm run build      # production build in dist/
npm run verify     # end-to-end checks against dist/ (needs Playwright + Chromium)
npm run video      # preview.mp4: 12 s at 60 fps from t=16 s (needs Playwright + ffmpeg)
```

## Two ways to run it

**Hands-on** is what the page opens in. The machine runs until you do something to it. The view opens pulled back and low, with room all round the machine, and the camera moves only when you move it.

| input | what it does |
| --- | --- |
| drag on empty space, arrow keys | orbit the camera |
| alt-drag anywhere | orbit, even with a part under the cursor |
| shift-drag, right-drag, two-finger drag | pan |
| wheel, pinch | zoom toward the cursor |
| hover a part | it lights up and is named |
| drag a part | take hold of it: a mounted part lets go after a short pull (a panel takes its screws with it, the door first swings on its hinge, the drum takes the laundry with it), then follows the cursor and is thrown when released |
| wheel while holding | push the part away / pull it closer |
| `B` | blast (again, once it is apart, to kick the exploded view) |
| `E` | exploded view without the blast; once apart, calls back whatever was carried off or dropped |
| `X` | drop the exploded view on the floor, parts colliding with each other |
| `A` | reassemble, from any state; the machine returns to service whole |
| `[` `]` | wear, 0 to 100%: rattle, smoke, arcs, screws popping in order, the latch, the sock; 100% is the blast |
| `G` | gravity for loose parts: on, they fall; off, they stay where they are left |
| `T` | slow motion: 1x, 1/2, 1/4, 1/10 |
| `SPACE`, `.` | freeze physics (the camera stays live), step one frame |
| `-` `+` | character density, from chunky to very fine |
| `F` | back to the home view (the framed exploded view, once the machine is apart) |
| `L`, `H`, `R` | labels, help, reset |
| `P` | play the show |

Everything on the keyboard is also a button in the bar along the bottom, for touch screens.

Your setup is kept when the page reloads: where the camera is, gravity, speed, density and labels (in `localStorage`, hands-on only). `?fresh` opens with the defaults instead.

**The show** is the original 50-second lifecycle played from the clock: self test, life test, failure cascade, blast, exploded view, inspection tour, reassembly, loop. Open it with `P`, `?show`, or `?t=21.3` (paused on that moment). `SPACE` pauses, `<` `>` or the arrow keys scrub one second (with shift, a tenth), `R` restarts. The camera is choreographed until you drag it (`F` hands it back), and any hands-on command (`B`, `E`, `A`, the wear dial) takes over from the show at the moment it is given. The show is deterministic; `stepFrame`, `seek` and the video export address it.

URL options: `?cols=360` or `?cell=4` (character width in device pixels) set the density, `?dpr=1` overrides the device pixel ratio, `?speed=0.5` scales time, `?fresh` ignores the kept setup.

## Layout

```
src/
  main.js                 bootstrap, the two modes, fixed-timestep loop, commands and keys, window.__dryer
  core/                   maths, seeded PRNG, the timeline constants
  parts/
    MeshFactory.js        lathe, holePlate, tube, ribbon, fins, blob, box, detail lines -> THREE.BufferGeometry
    Cabinet.js            base pan, side panels, back, top plate, control panel, front cover, door seal, door, glass
    DrumAssembly.js       bulkheads, lint filter, drum + baffles, belt, heater duct, four rollers
    DriveAndHeat.js       motor, rotor, blower wheel + housing, exhaust, idler, gas valve, burner, funnel, pipe, harness
    LoadAndFasteners.js   four towels, one sock, 24 screws
    ExplodedLayout.js     exploded-view targets (landscape and portrait) and blast directions
  physics/
    PhysicsWorld.js       Rapier world, floor, one body + collider per part, fixed step; grab / pull / throw
    Chassis.js            the kinematic machine frame: hop, rock, rattle, wander
    Constraints.js        fixed joints, hinge, latch, motorised axles, and the rules by which they break
    BlastController.js    radial impulse, spin, damped springs to the exploded pose and back home
  sequencer/
    SignalBus.js          channels, triggers, TimelineDriver (the show) and TrackDriver (pre-computed data)
    SandboxDriver.js      the hands-on driver: wear as a dial, blast / exploded view / reassembly as commands
    CameraRig.js          keyframed camera, the free camera and its home view, framing maths, shake and sway hooks
  interact/
    Interaction.js        pointer, wheel and touch: orbit / pan / zoom, picking by ray cast, dragging parts, HUD buttons
  renderer/
    AsciiShader.js        all GLSL: scene materials, overlay materials, compose / cell / blit passes
    AsciiRenderer.js      render targets and pass order
    GlyphAtlas.js         procedural glyph texture and glyph shape vectors
    SceneGraph.js         parts -> scene objects, pose sync from physics (interpolated between steps), highlight
    Effects.js            sparks, smoke, fireball, shock ring, floor scorch, the tether to a held part
    HudOverlay.js         2D canvas: telemetry, fault log, timeline, callouts, tags, buttons, help
scripts/
  render_video.mjs        deterministic MP4 export
  verify.mjs              end-to-end checks
```

## How the physics is arranged

Before the blast the machine frame is one kinematic body. What hangs off it:

| parts | held by | breaks when |
| --- | --- | --- |
| 6 cabinet panels | fixed joints whose anchors move outward as stress rises (the cabinet gaps, rattles, then bulges) | the blast, or pulled off |
| 24 screws | fixed joints, each with its own strength | stress exceeds the strength, a percussion hit gets lucky, `popScrew()`, or its panel is pulled off; the screw gets an impulse, spins, falls and bounces |
| door | hinge (revolute, limited) + latch (fixed) | latch at `T_LATCH` or when the door is grabbed, hinge at the blast or a hard pull |
| drum, 4 rollers, blower wheel | revolute joints with velocity motors | the blast, or pulled off |
| rotor | revolute joint to the motor housing | never: it stays on its shaft |
| everything else | kinematic, following the frame | becomes dynamic at the blast, or when pulled off |

At `T_BOOM` every structural joint is removed, every body becomes dynamic and receives a radial impulse and spin, and gravity and the floor act on it. A damped spring then fades in over two seconds and carries each part to its place in the exploded view; at `T_RE` a stiffer one carries it home.

The simulation is deterministic. Because physics has history, `seek` and `stepFrame` reach a frame by replaying from the start (about a second for the full 50 s); the result is identical every time.

### Hands on

A part is found by casting a ray from the camera through the cursor against the meshes that are drawn, so what lights up is what is under the pointer in the ASCII picture. Taking hold of it records the point that was hit, in the body's own frame; each step a critically damped spring pulls that point toward the cursor, applied as an impulse at the point, so a part held off-centre swings from the hand. While a part is still mounted the spring only stretches (it is drawn as a dashed line); past a threshold its joints are removed and it comes away. Releasing it leaves it with the velocity it had.

A part that has been handled is left alone by the exploded-view spring until it is called back with `E`, blown out again with `B`, or sent home with `A`.

Collisions come in three kinds:

| a part that is | collides with |
| --- | --- |
| mounted | nothing |
| freed by the machine (popped, blown out, in the exploded view) | the floor, and handled parts |
| handled by the operator (carried, dropped, thrown, or let go with `X`) | the floor, freed parts, and other handled parts |

Mounted parts collide with nothing because they start nested inside one another, as real assemblies do; a part pulled out through the cabinet passes through it. The laundry is the one case of that among loose parts: it is inside the drum when the drum is lifted out, so a towel that has been let loose touches only the floor until it is clear of other parts, and falls out through the drum instead of being thrown out by it. Every other handled part is solid at once. Colliders are the coarse shapes the blast always used (a ball, a cylinder or a box from the part's bounds), so contact between parts is approximate. The wire harness and the belt, whose bounds are mostly air, only touch the floor.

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

// 1. poke values on top of whichever driver is running
window.__dryer.setSignals({ kick: 1.0, snare: 1.0 });   // null for a channel, or no argument, releases

// 2. hand over pre-computed data
bus.loadTrack({ fps: 60, frames: [{ kick: 0.8, bass: 0.4 }, ...], events: [{ t: 21, type: 'blast' }], phases: { T_BOOM: 21 } });

// 3. replace the driver
bus.setDriver({ reset() {}, sample(t, frame, bus) { return { kick, snare, bass, vocals, other_perc, other_harm, air, brightness, stress }; } });
```

The hands-on driver is one such driver. Everything downstream reads the phase timestamps in `TL`, so it moves those timestamps to wherever the operator put them and restores the scripted ones when another driver takes over.

```
window.__dryer = {
  stepFrame(i), seek(t), setSignals(obj), getStats(), getBody(name), bodyNames(), text(), play(), pause(), bus, TL,
  setMode('play' | 'show'), command(name), setWear(0..1), setDensity(cellPx), advance(n),
  camera: { get(), set({ tg, D, yaw, pitch }), orbit(dyaw, dpitch), pan(dx, dy), dolly(f), frame('home' | 'exp' | 'asm') },
  pick(clientX, clientY), grab(partName, pull), drag([x, y, z]), release(),
}
```

`advance(n)` steps the live simulation `n` frames in whichever mode it is in, which makes the hands-on mode scriptable; `command` takes the names behind the keys (`blast`, `explode`, `reassemble`, `drop`, `gravity`, `time`, `reset`, `frame`, `labels`, `show`, `pause`, `step`, `dens+`, `dens-`).

## Picture pipeline

1. **Scene pass** at 3x6 samples per character cell, into three targets: (luminance, outline strength), (view normal, linear depth), (part id, face group).
2. **Overlay pass** into one target, depth-tested against the meshes: detail lines and sparks (max blend), glass highlight, smoke and fire (additive).
3. **Compose pass**: a silhouette where the part id changes, drawn on the nearer side, with the far side blanked for two samples (the halo); a crease where the face group or the normal breaks; a step where depth jumps inside one part; then depth fade, glass, smoke, flash.
4. **Cell pass**, one texel per cell: nine sample regions; flat cells take the density ramp ` ..::--==++**##%@`, structured cells take the nearest of the 28 structural glyphs by measured shape.
5. **Blit pass** at full resolution: glyph atlas times cell brightness.

The canvas is drawn at the display's own pixel ratio, so glyphs are not resampled. On a high-density display the default cell is 0.6 of the stock one (about 3 CSS pixels wide), and `-` / `+` move it between 12 and 1.5 CSS pixels. The HUD is a 2D canvas on a grid of its own: one HUD cell is a whole number of picture cells, chosen so the read-outs stay near the stock size however fine the picture is (and at least two on a phone, so the buttons can be hit with a finger). `text()` returns the picture's cells, with the HUD's on top when the two grids coincide.

Between physics steps the picture shows the pose part-way from the previous step to the last one, which is what makes slow motion and high-refresh displays smooth. A paused or stepped frame shows the state after the last step exactly.

## Differences from the single-file reference

- The reference is a closed-form function of time; this is a simulation, so the blast and the screws never fall quite the same way as in the reference (they do fall the same way on every run of the show).
- The reference slowed time for two seconds after the blast. The show here does not: physics always steps at 1/60 s. Slow motion is the operator's (`T`).
- The reference has 60 parts, not about 70; all 60 are ported.
- The reference is not interactive.
