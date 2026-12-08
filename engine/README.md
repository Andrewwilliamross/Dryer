# Dryer engine

A gas tumble dryer, drawn as greyscale ASCII, that you can walk around, take apart by hand, wear out, blow up into a labelled exploded view and put back together. This is the modular, GPU version of `../standalone/dryer.html`:

- **Three.js** scene built from the same 60 parts (10,500 triangles, 2,223 detail lines), ported builder for builder.
- **Rapier3D** rigid bodies, joints and collisions, stepped at a fixed 1/60 s.
- **WebGL ASCII post-process**: depth + normal + part-id edge detection, halos, glyph shape matching, all in GLSL.
- **Hands on**: a free orbit camera, every part pickable under the cursor, parts pulled off their mounts and carried and thrown with a spring to the pointer.
- **SignalBus**: every physical and visual parameter is driven through one interface, with a hands-on driver (the default) and a driver that plays the whole 50-second lifecycle from the clock.
- **Music video director**: a declarative script compiled against a song's analysis into camera moves, slow motion and freezes, repeated blasts and reassemblies, and a character grid that changes size without the framing moving; played locked to the audio in the page, or exported as an MP4 with the song muxed in.

```
npm install
npm run dev        # http://localhost:5173
npm run build      # production build in dist/
npm run verify     # end-to-end checks against dist/ (needs Playwright + Chromium)
npm run verify:mv -- --audio-data audio_data.json   # the music-video layer, against a song's analysis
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

## The music video

Give the show a song and it becomes a music video: a director's script (`mv_script.json`) compiled against the song's analysis (`audio_data.json` from `../dryer-audio-encoder`) into camera moves, slow motion, freezes, any number of build-up → blast → reassembly cycles, and a character grid that breathes with the music. The pictures are still a pure function of the frame number, so `stepFrame(i)` and `seek(t)` address a music video exactly as they address the stock show.

Three ways to load one:

- **Drop the files on the page**, or press `O` and pick them: the audio (anything the browser plays), `audio_data.json`, and optionally `mv_script.json` and an `--engine-track` file. They are told apart by what is in them, and a new script can be dropped on a song that is already loaded.
- **Name them in the URL**: `?data=demo/local/audio_data.json&script=demo/mv_script.json&audio=demo/local/song.mp3` (files under `public/` are served by `npm run dev` and copied into `dist/`; `public/demo/local/` is ignored by git, for songs and their analyses).
- **From code**: `__dryer.loadShow({ audioData, track, script })` with parsed objects, then `__dryer.attachAudio(url)`. `loadShow` returns what was compiled (duration, cycles, how often each rule fired, warnings) and throws on a script it cannot compile; `loadShow(null)` goes back to the stock 50 seconds.

With audio attached, the song is the only clock: every display frame the picture is stepped to frame `round(audio.currentTime * 60)`, so it cannot drift. `SPACE` plays and pauses the song, `<` `>` scrub it a second at a time (a tenth with shift). A scrub backward replays the show from the top, a few milliseconds' worth per display frame, and says `SYNCING` in the bottom line while it catches up.

Any part may be left out. The analysis alone plays its own single lifecycle on its own phases; a script alone plays silently; an engine track alone plays as `loadTrack` would play it, but through the director. In every case all nine channels hold a value on every frame and nothing falls back to the 50-second default curves.

### mv_script.json

`public/demo/mv_script.json` is a worked example, and a whole one: the 188-second final cut v5, written by `scripts/gen_final_cut_v5.py` (tune the cut there and run it again). Every act hangs on a named marker and the rules' ranges are written in markers too, so a moment is retimed by moving one line. Every shot frames a subject or rides on a part, so the same script fits a 16:9 picture and a 9:16 one. It runs the machine through five cycles: a first blast from a three-quarter view that loses its detail slowly while the camera rises over it, a blast at a tenth of the speed stepped on the eighth notes, two held and chained explosions, exploded views played by force fields with the camera travelling from part to part, fast reassemblies, a labelled diagram, and a hit-chart rule for every lane in every state. `node scripts/cut_sheet.mjs --audio-data … --script … --out cut_sheet_v5.md` writes its cut sheet: every shot with its state, camera, framing in both pictures, time scale, gravity and density.

```json
{
  "version": 1,
  "title": "…",
  "phases":  { "T_RUN": 3.0 },
  "markers": { "drop2": "section:drop:1" },
  "events":  [ { "at": "bar:9", "type": "blast" }, { "at": "bar:24", "type": "reassemble" }, { "at": "bar:28", "type": "rearm" } ],
  "camera":  [ { "start": "bar:9", "end": "bar:9 + 7.5", "from": "debris", "to": { "preset": "debris", "yaw": "+6.2832" }, "ease": "inout" } ],
  "tracks":  { "timeScale": { "keys": [ … ] }, "asciiDensity": { "keys": [ … ], "lfo": [ … ], "mod": [ … ] } },
  "rules":   [ { "range": [11.0, 30.0],
                 "trigger": { "source": "curves.vocals", "edge": "rising", "threshold": 0.45, "cooldown": 0.6 },
                 "action":  { "type": "camera_orbit_kick", "dyaw": 0.6, "blast": false } } ],
  "mods":    { "sway": { "amount": 0.05 }, "shimmer": false }
}
```

**Times** can be written anywhere a time is wanted as:

| form | meaning |
| --- | --- |
| `12.5`, `"1:02.5"` | seconds, minutes:seconds |
| `"T_BOOM"`, `"T_RE"`, … | a phase of the analysis (or of `phases` in the script, which overrides it) |
| `"bar:8"`, `"beat:32"` | a downbeat or a beat of the analysis's grid, counted from 0; fractions are allowed (`"bar:8.5"`) |
| `"section:drop"`, `"section:drop:1"`, `"section:3"` | the start of a section: the first with that label, its second occurrence, or by position |
| `"start"`, `"end"`, a name from `markers` | |
| any of them `+` / `-` one or more offsets | `"T_BOOM - 1.5"` (seconds), `"bar:16 + 2b"` (beats), `"end - 1bar"`, `"drop2 + 2bar - 0.3"` |

Marker names are letters, digits and underscores. A marker may be written in terms of the markers above it (`"boom2": "drop2 + 4bar"`).

**`events`** are the lifecycle, and are explicit: `latch`, `sock`, `blast` (with `"free": true` a ballistic one: no spring takes hold, and the parts fly, fall and bounce as thrown until a `form` gathers them into the exploded view or a `reassemble` takes them home; with `"springDelay": 1.5` the spring waits that many seconds of the parts' own time), `form` (the exploded view without a blast), `drop` (let the exploded view fall), `reassemble` (springs carry every part home, which takes about five seconds), `rearm`, `spark` (`n`), `screw`, `fault` (`label`). Leave `events` out, or write `"events": "phases"`, for the analysis's own single lifecycle.

`rearm` is what makes more than one cycle possible. It puts the machine back in one frame: every part at home, all 39 joints and 24 screws rebuilt, the blast controller idle, the fault log wiped. Parts that are not home yet snap there, so put a `reassemble` a few seconds earlier for a seamless return (`{ "type": "rearm", "reassemble": 5 }` schedules it for you), or put the `rearm` on a camera cut. Each cycle then has its own wear: `stress` climbs slowly to the cycle's failure point, accelerates to exactly 1 at its blast, and is let go as the machine is reassembled, so screws pop and the cabinet rattles and bulges ahead of every blast. The phase timestamps in `TL` are moved to whichever cycle the song is in, which is what keeps the HUD, the effects and the stock camera in step. A `blast` while the machine is already apart kicks the parts out again.

**`camera`** is a list of cues. Each takes the camera `to` a pose, from where it was (or from `from`), between `start` and `end`; a cue with no `end` is a cut. The pose is held, turning at `orbitSpeed` radians a second if given, until the next cue starts.

| a pose is | |
| --- | --- |
| a preset name | `asm`, `exp`, `home` (the engine's stock framings), `closeup_drum`, `closeup_door`, `closeup_panel`, `hero`, `low_angle`, `top_down`, `side`, `rear`, `wide`, `debris`, and the macros `macro_motor`, `macro_blower`, `macro_burner`, `macro_sock`, `macro_screws` |
| `{ preset?, tg?, D?, fit?, zoom?, yaw?, pitch?, k?, fov?, roll?, follow?, slab? }` | what is left out is kept from the pose before; `fit` is the radius of the sphere that fills the short side of the picture, so a framing survives a change of window; `zoom` divides the distance; a number written as a signed string is relative (`"yaw": "+6.2832"` is one full orbit). `fov` scales the field of view (1 is the stock lens, 1.5 a wide angle), `roll` tilts the camera about its line of sight (radians), `follow` names a part to keep in the middle of the picture wherever it goes, `slab` brings the near plane up to that many inches in front of the target, which cuts away whatever stands between the camera and a part inside the machine |
| `"auto"` | the engine's own lifecycle camera, for the cycle the song is in |

An absolute heading is reached the short way round; only a relative one turns the long way. `ease` is `linear`, `smooth` (the default), `in`, `out`, `inout` or `step`. The camera at a given time is computed from that time alone, so seeking backward leaves nothing behind. With no `camera` at all the stock lifecycle camera plays.

**`tracks`** are `timeScale`, `asciiDensity`, `stress`, `gravity`, and the looks: `fov`, `roll`, `contrast`, `gamma`, `tintAmount`, `invert`, `glitch` (see *The v2 instruments*). Each is a number, a list of keys, or `{ keys, lfo, mod }`. A `stress` track replaces the wear the cycles work out for themselves, unless it says `"base": "auto"`, which lays its keys, lfo and mod over that wear (`{ "base": "auto", "mod": [{ "source": "curves.rms", "amount": 0.3, "range": [a, b] }] }` pushes a build-up harder where the song is loud).

- `keys`: `{ "t", "v", "ease" }`; the ease shapes the move that arrives at the key.
- `lfo`: `{ "range": [a, b], "period": "2bar", "min": 0.4, "max": 1, "phase": 0, "fade": 0.5 }`, a cosine between `min` and `max`, faded in and out at the ends of its range.
- `mod`: `{ "source": "curves.kick_transient", "amount": -0.28, "range": [a, b] }`, any signal of the analysis added on top.

`timeScale` is simulation seconds per second of the song: `1` normal, `0.15` a slow-motion blast, `0` a freeze frame, above 1 a fast-forward (up to 4, taken in sub-steps). Only the physics and the particles are slowed. The camera, the shaders and the song run on, which is what lets the camera orbit parts that hang still in the air. The blast's white flash fades on the song's clock too.

`gravity` is the room's gravity as a multiple of normal: `0` weightless, `1` normal, `1.5` to `2` a slam (a key with `"ease": "step"` switches it on a frame; the `gravity_pulse` action takes `to`, `attack`, `hold`, `release`). It reaches whatever is falling: the debris of a free blast, a dropped pile, a popped screw. Parts held by the exploded view's spring, and the whole machine, do not feel it.

`asciiDensity` is the fineness of the character grid relative to the page's own: `1` is the stock grid, `0.25` a chunky one with a quarter of the columns, above 1 finer (down to characters 3 device pixels wide). It can change on every frame. Nothing is resized or reset when it does, and the framing does not move (see *Picture pipeline*).

**`rules`** bind something in the music to an action, inside a time range. They are resolved against the analysis when the script is compiled, so what they will do is known before the first frame: `loadShow` reports how often each fired, and warns about one that never does.

| trigger `source` | fires |
| --- | --- |
| `curves.*`, `tag_curves.*`, `channels.*` | when the signal crosses `threshold` (default 0.5) on a `rising` (default), `falling` or `both` edge, re-arming once it has moved `hysteresis` (0.05) back past it |
| `novelty_events` | on each event that passes `labels`, `bands`, `min_intensity`, `min_confidence` |
| `grid.beats`, `grid.downbeats` | on every `every`-th one, starting at `offset` |
| `hit_chart.kick`, `.snare`, `.hihat`, `.bass_note`, `.vocal_chop`, `.perc_stab` | on each hit of that lane of the analysis's hit chart with a velocity of at least `min_vel` (and at most `max_vel`, and lasting at least `min_dur`); after the `cooldown`, on every `every`-th of what is left, starting at `offset` |

Any trigger also takes `cooldown` (seconds, `"2b"`, `"1bar"`), `max`, `delay`, `quantize` (`"beat"` or `"bar"`), and `when: { source, min, max }` to fire only while another signal is in a range.

| action `type` | parameters |
| --- | --- |
| any event type above | as in `events` |
| `camera_cut` | `to` (a pose, relative to the scripted camera at that moment) or `shots` (a list, taken in turn); `hold` (how long before the scripted camera returns; default: until its next cue); `orbitSpeed` |
| `camera_orbit_kick` | `dyaw`, `dpitch`, `zoom`, `dur` (0.4 s), `alternate` (left, right, left…), `decay` (ease back over this long; default: stay until the next cue), `scale_by_intensity` |
| `time_scale_dip` | `to`, `attack`, `hold`, `release` |
| `density_pulse` | `to` (a density) or `amount` (a factor), `attack`, `hold`, `release` |
| `light_pulse`, `highlight_group`, `highlight_part`, `group_impulse`, `force_field_pulse`, `camera_roll_kick`, `fov_kick`, `invert_flash`, `glitch_pulse` | the v2 instruments, below |

`camera_cut` also takes `"pool"`: `macro` (the five macro presets), `closeups` or `angles`, taken in turn, one per firing; `step` and `offset` let two rules interleave through one pool (kicks on the even shots, hats on the odd ones), and `"order": "shuffle"` takes them in an order that looks random and is the same every time.

Any action may add `"blast": true` to fire a blast with it.

**`mods`** are the small things the extended curves do without being asked, each tunable (`{ "source", "amount" }`) or switched off with `false`:

| mod | default source | does |
| --- | --- | --- |
| `gain` | `curves.onset_flux` | picture gain flickers with spectral flux |
| `bloom` | `tag_curves.riser` | exposure climbs with a riser |
| `fill` | `tag_curves.harmonic` | more ink in the faces while harmony sustains |
| `glitch` | `curves.snare_transient` | HUD read-outs scramble |
| `sway` | `curves.pitch_norm`, gated by `curves.pitch_confidence` | the orbit leans with the melody |
| `shake` | `curves.kick_transient` | extra camera shake |
| `shimmer` | `curves.hihat` | character density flutter (amount 0 unless set) |
| `sparks` | `curves.snare_transient` | arcs from the machine while it is whole and worn |
| `faults` | `novelty_events` | events that stand out become lines in the fault log |

**`hud`**: `{ "mode": "labels_only", "labels": [ { "range": ["bar:87", "bar:92"], "parts": ["drum", "motor", "door"], "fade": 0.8 } ] }` draws no HUD at all (no header, act, telemetry, fault log, timeline or keys) except the margin callouts, with their leader lines, inside the windows listed; `parts` keeps a sparse set of them (part names; left out, every callout). `{ "telemetry": "minimal" }` leaves out the telemetry lines (cycle count, exhaust, vibration, cause of failure) and keeps the title, the act and phase, the fault log, the callouts and the timeline. With more than one cycle the HUD says which act the song is in (`ACT 2/4`) and does not tell the first one's story again: a rebuilt machine counts its rebuilds, and one opened with `form` is in service mode, not a failure.

**`channels`** re-feeds any of the nine bus channels from any signal: `{ "kick": { "source": "curves.kick", "gain": 1, "bias": 0 } }`. Without it they are shaped as the encoder's engine track shapes them, cycle by cycle: kicks and sparks grow with wear, the drum never stops once running, the freed drum coasts on the bass and stops for reassembly.

### The v2 instruments

The analysis's `hit_chart` (dryer-audio-encoder 2.1) holds every kick, snare, hi-hat, bass note, vocal chop and stab of the song to the millisecond, uncapped. A rule on `hit_chart.<lane>` fires on each of them, and its action lands on the frame the hit falls in (never more than half a frame, 8 ms, either side). These are the things a lane can play, so a fast rhythm moves one part of the picture instead of shaking all of it:

```json
{ "range": ["bar:9", "bar:17"],
  "trigger": { "source": "hit_chart.hihat", "min_vel": 0.3, "every": 1, "offset": 0, "cooldown": 0.05 },
  "action":  { "type": "highlight_group", "group": "fasteners", "chase": true } }
```

| action `type` | does | parameters |
| --- | --- | --- |
| `light_pulse` | pulses one light of the rig | `light`: `strobe` (the default), `key`, `rim`, `core`, `ambient`, or `azimuth` / `elevation` to swing the key light (radians; `alternate` swings it left, right, left…); `amount`, `attack`, `hold`, `decay` |
| `highlight_group`, `highlight_part` | lights parts up: faces past the fill and the depth fade, outline harder than any other | `group` / `part`; `amount` (0..1), `attack`, `hold`, `decay`; `chase` steps through the group one firing at a time (`width` parts lit, `step` further on each time) |
| `group_impulse` | moves a group physically | `group`; `kind`: `jolt` (a shove that springs back; `amount` in inches), `rattle` (the same, ringing, each part its own way), `twist` (radians), `spin` (a burst of speed on what turns, rad/s at the drum); `dir`: `out`, `up`, `random` or `[x, y, z]`; `alternate`; `chase` |
| `force_field_pulse` | pulses a force field on the exploded view | `field`: `radial_pulse` (default), `orbital_swirl`, `vertical_wave`; `amount`, `direction`: `out` / `in`, `alternate`, `attack`, `hold`, `decay` |
| `camera_roll_kick` | a Dutch-angle kick that settles back | `angle` (radians); left, right, left… unless `"alternate": false`; `attack`, `decay` |
| `fov_kick` | a lens punch | `amount` (a factor: 1.3 is 30% wider); `dolly` (0..1: how much of it the camera's distance takes up, so the subject keeps its size); `attack`, `decay` |
| `invert_flash` | black on white | `frames` (2) |
| `glitch_pulse` | tears rows of characters sideways | `amount` (0..1), `hold`, `decay` |

Every one of them takes `sensitivity` (0..1, default 0.6): how far the hit's velocity scales it. They are compiled into a value per frame when the script is loaded, so, like the camera, they are functions of the frame number and a seek leaves nothing behind; `group_impulse` is the exception, an event the physics replays like a blast.

**Part groups.** `cabinet` (base, sides, back, top plate, control panel, front cover, door seal, door), `drum` (drum, bulkheads, belt, rollers, lint filter, heater duct), `motor` (motor, rotor, idler), `blower` (wheel, housing, exhaust), `burner` (burner, gas valve, funnel, pipe), `fasteners` (the 24 screws), `laundry` (four towels and the sock), `harness`. A group is given as one of those names, a part name (`"top"`, `"screw7"`), `"all"`, or a list of any of them. A part still on the machine is moved through what holds it (a part carried by the frame is offset on the frame; a part on a joint has the joint's anchor moved), so a jolt never breaks anything; a part that is loose takes a real impulse.

**`lights`** is the rig. Left out, it is the engine's single light, pixel for pixel, plus a core light that breathes with the music.

```json
"lights": {
  "key":    { "azimuth": 0.74, "elevation": 0.77, "intensity": 1, "orbit": [ { "range": ["bar:8", "bar:9"], "speed": 2.6 } ] },
  "rim":    { "intensity": 0.9, "azimuth": 0.5, "elevation": 0.75, "power": 2.2 },
  "core":   { "at": "drum", "radius": 18, "intensity": 0, "bass": 0.3, "vocals": 0.2, "blast": 1.6, "spark": 0.7, "glow": 0.5 },
  "strobe": { "ambient": 0.35 },
  "ambient": 0.2
}
```

- `key` is a directional light: `azimuth` (radians round the vertical; 0 is from the front), `elevation`, `intensity`, and `orbit`, radians a second, everywhere (a number) or inside ranges. Swept round, the shading and the character ramp travel across the drum and the cabinet.
- `rim` is fixed to the camera and brightens faces that turn away from the eye, which keeps a silhouette apart from what is behind it.
- `core` is a point light inside the machine: `at` a part, which it follows when the machine hops or comes apart, or at a point `[x, y, z]`. It lights the faces that look at it and puts a glow on the picture round itself. By itself it follows the bass and the vocals and flares on every `blast` and `spark`; set those to 0, or `"core": false`, for none of it.
- `strobe` is a flash from the camera's side (or from `azimuth` / `elevation`) with an `ambient` share, meant for `light_pulse`.

Every `intensity`, the key's `azimuth` and `elevation`, and `ambient` are tracks: a number, keys, or `{ keys, lfo, mod }`. The brightness matching of coarse character grids is unaffected: both grids are lit by the same rig before they are compared.

**The looks** are tracks: `contrast` (1 is neutral; above it the darks crush to nothing and the outlines, which sit well above the pivot, come through harder; `{ "keys": […], "pivot": 0.35 }` moves the pivot), `gamma`, `fov` (with `"dolly": 1` the camera moves with the lens, a dolly zoom), `roll`, `invert`, `glitch`, `fade` (1 is the picture as it is, 0 black), and `tintAmount`. The picture is monochrome until `tintAmount` is above 0; **`tint`** is then the colour: `"amber"`, `"red"`, `"cyan"`, `"blue"`, `"green"`, `"#rrggbb"`, `[r, g, b]`, or `{ "keys": [ { "t": "bar:9", "color": "amber" }, { "t": "bar:11", "color": "cyan" } ] }`.

**`fields`** play on the exploded view only, and never take a part out of the spring that holds it there, so nothing leaves the picture:

```json
"fields": {
  "radial_pulse":  { "strength": 0, "reach": 12, "gain": 900, "group": "all" },
  "orbital_swirl": { "strength": { "keys": [ … ] }, "speed": 0.8, "group": "fasteners" },
  "vertical_wave": { "strength": { "keys": [ … ] }, "amp": 5, "wavelength": 60, "speed": 6.75, "heading": 0 }
}
```

`radial_pulse` pushes parts away from the middle of the exploded view (negative: toward it) and fades to nothing as a part gets `reach` from its place. `orbital_swirl` turns the places of its group about the drum's axis, `speed` radians a second at strength 1, and brings them back the short way when it stops. `vertical_wave` sends a sine wave through the places. Each `strength` is a track, so it can be keyed, oscillated, fed from a signal (`"mod": [ { "source": "hit_chart.kick", "amount": 1 } ]`: a lane of the chart reads as a curve too) or pulsed by `force_field_pulse`.

`public/demo/mv_script_v2_infra.json` is a fifteen-second stress test (0:15 to 0:30 of the VOGUE sample) that plays all of this at once.

### The v3 instruments

**Framing that fits the picture.** A camera pose may name what it is of, and the camera then works out where to look and from how far, every frame, against the picture's width and its height at once, leaving a safe margin at every edge. The same cue holds its subject whole at 1280x720 and at 720x1280, through orbits, kicks and lens changes.

```json
"framing": { "margin": 0.08 },
"camera": [
  { "start": "bar:8", "end": "drop1", "to": { "frame": "machine", "yaw": -0.8, "pitch": 0.26, "fill": 0.78 }, "portrait": { "pitch": 0.46, "margin": 0.04 } },
  { "start": "drop1", "to": { "frame": "debris", "yaw": -0.8, "pitch": 0.26 }, "orbitSpeed": 0.05 },
  { "start": "bar:21.5", "end": "bar:23", "to": { "trackPart": "drum", "yaw": -0.85, "pitch": 0.24 }, "ease": "inout" },
  { "start": "bar:24", "end": "bar:25.25", "to": { "trackPart": "motor", "yaw": -1.1, "pitch": 0.2 }, "ease": "inout" }
]
```

| key | |
| --- | --- |
| `frame` | the subject: `"machine"` (the whole cabinet), `"exploded"` (the exploded layout), `"debris"` (every loose part, live: the camera backs away as a blast opens and closes in as the parts gather), a part or a list of parts (`["door", "gasket"]`, by their own boxes, where they are now), `{ "box": [lo, hi] }` or `{ "sphere": [x, y, z, r] }` |
| `fill` | how much of the safe picture the subject takes (1); 0.8 stands a little further back |
| `margin` | the safe margin for this pose, as a share of the picture (the script's `framing.margin`, 0.1 unless set) |
| `trackPart` | a part the camera rides on (`drum`, `motor`, `burner`, `blower`, `sock`, or any part name): it looks at where the part is, eased by a critically damped spring that is stepped with the simulation, from the distance that holds a sphere of radius `fit` (the part's own size unless given). A cue from one tracked part to another travels between them |
| `portrait`, `landscape` | on the cue: keys laid over its poses when the picture is that way up |
| `subject`, `crop`, `note` | on the cue, for the audit and the cut sheet: what the shot is of when that is not what it frames, that it is cropped on purpose, and a line about it |

A zoom or a lens kick that would push a framed subject out of the picture is held back at the edge of the safe margin. `window.__dryer.framing()` measures the frame that was last drawn: what the shot is of, the share of the picture it spans, and how far it reaches past an edge (zero or less: all of it is in frame). `render_video.mjs --aspect 9:16` (or `--width 720 --height 1280`) renders the vertical cut from the same script.

**The floor's marks.** `"floor": { "grid": false, "scorch": false, "ring": false }` takes the tick marks, the blast's scorch and its shock ring out of the picture. The floor itself is the physics world's and stays: parts land and lie on it as before.

**Beat-stepped time.** `"timeScale": { "keys": [...], "step": [ { "range": ["bar:16.25", "bar:19.5"], "on": "8th" } ] }` holds the simulation still between the steps of a cadence and lets it take, on each step, all the time the scale gave it since the last: slow motion as stop-motion, every jump on the beat, while the camera keeps moving. `on` is a division of the grid (`"bar"`, `"beat"`, `"8th"`, `"16th"`) or a lane of the hit chart (`"kick"`, `"snare"`, …, with `min_vel`, `cooldown`, `every`, `offset` as in a rule's trigger); `spread` shares each step over that many frames. Rules can be triggered on `grid.8th` and `grid.16th` too.

**Chained explosions, held.** A `blast` may carry `"contain": { "radius": 46, "centre": [0, 30, 0], "drag": 1.5 }`: a soft wall the debris cannot leave and air thick enough that it slows and hangs, so with gravity low or off the cloud stays where the camera can hold it. A `shock` (an event, or a rule's action on a lane of the hit chart) is a further explosion in a machine that is already apart: `{ "type": "shock", "power": 1, "origin": [x, y, z] }` pushes every loose part away from the origin (the middle of the cloud unless given) on top of what it was doing, with a smaller fireball and a burst of sparks. Nothing is reset: not the spring, not the spins.

**Labels and colour.** A cue that tracks a part may carry `"label": true`: the part's name is drawn beside it once the camera is nearly there (in a labels-only HUD too). `"hud": { "scale": 2 }` doubles the HUD's cell, so callouts can be read in a 720p video. `tint_flash` is a rule action: `{ "type": "tint_flash", "colors": ["cyan", "red", "amber"], "amount": 0.85, "hold": 0.22 }` puts the picture in one colour for a moment, taking the colours in turn, one per firing.

**Density ramps.** `"asciiDensity": { "interp": "log", "keys": [...] }` moves between keys by ratio, so the grid halves and halves again at an even pace (a straight line from fine to coarse crawls at first and snaps at the end). The renderer no longer steps in brightness on the way: a character between two whole-pixel sizes is drawn from the glyphs of both, in proportion, and the brightness match counts light per unit of canvas rather than per cell. The summary's `densityRate` is the fastest the density changes anywhere in the script, in octaves a second.

### Exporting it

```bash
node scripts/render_video.mjs --out mv.mp4 --audio song.mp4 --audio-data audio_data.json --script public/demo/mv_script.json
node scripts/render_video.mjs --out boom.mp4 --audio song.mp4 --audio-data audio_data.json --script public/demo/mv_script.json --around-boom 14
```

| option | |
| --- | --- |
| `--audio-data FILE`, `--track FILE`, `--script FILE` | the show, as above |
| `--audio FILE` | muxed into the MP4 as AAC, cut to the same window as the pictures (`--start-sec`, `--duration-sec`) and padded with silence if it runs out first |
| `--around-boom SEC` | a SEC-second window centred on the climax blast; `--boom N` picks the Nth blast of the show instead (0 is the first) |
| `--hud full\|clean\|off` | the HUD as on the page, without the transport line and keys (the default for a show), or none |
| `--aspect W:H` | the picture's shape, `16:9` or `9:16`, instead of (or to derive one of) `--width` and `--height` |
| `--gpu` | draw on this machine's GPU rather than the software rasteriser: several times faster, the same to the eye, not guaranteed bit-identical across machines |
| `--out --fps --start-sec --duration-sec --width --height --scale --crf --signals` | as before |

The export enters show mode, loads the show, seeks to 0 and then steps, so nothing of a hands-on session or a stored setup can reach it. `npm run verify:mv -- --audio-data audio_data.json [--audio song.mp3]` checks the whole layer against the build: determinism across repeated runs and backward seeks, bullet time, rearm, the framing at every density, and playback locked to the audio's clock. When the analysis has a hit chart it goes on to the v2 instruments: rules on each lane, the light rig's effect on the cells, part groups, emissives, the three force fields, lens and roll, invert, tear and tint, and the stress-test script frame by frame (`--only v2` runs just these, `--only base` just the rest).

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
    Groups.js             named part groups (cabinet, drum, motor, blower, burner, fasteners, laundry, harness)
  physics/
    PhysicsWorld.js       Rapier world, floor, one body + collider per part, fixed step; grab / pull / throw; group impulses
    Chassis.js            the kinematic machine frame: hop, rock, rattle, wander
    Constraints.js        fixed joints, hinge, latch, motorised axles, and the rules by which they break
    BlastController.js    radial impulse, spin, damped springs to the exploded pose and back home; force fields
  sequencer/
    SignalBus.js          channels, triggers, TimelineDriver (the show) and TrackDriver (pre-computed data)
    SandboxDriver.js      the hands-on driver: wear as a dial, blast / exploded view / reassembly as commands
    MusicVideoDirector.js mv_script.json + audio_data.json -> channels, events, cycles, time scale, density, camera,
                          lights, looks, emissives, fields
    CameraRig.js          keyframed camera, the free camera and its home view, framing maths, shake and sway hooks
  interact/
    Interaction.js        pointer, wheel and touch: orbit / pan / zoom, picking by ray cast, dragging parts, HUD buttons
  renderer/
    AsciiShader.js        all GLSL: scene materials, overlay materials, compose / cell / blit passes, post effects
    LightRig.js           key, rim, core and strobe lights: the stock rig and how a state reaches the shaders
    AsciiRenderer.js      render targets and pass order
    GlyphAtlas.js         procedural glyph texture and glyph shape vectors
    SceneGraph.js         parts -> scene objects, pose sync from physics (interpolated between steps), highlight, emissive
    Effects.js            sparks, smoke, fireball, shock ring, floor scorch, the tether to a held part
    HudOverlay.js         2D canvas: telemetry, fault log, timeline, callouts, tags, buttons, help
scripts/
  render_video.mjs        deterministic MP4 export, with the song muxed in
  verify.mjs              end-to-end checks
  verify_mv.mjs           checks of the music-video layer
  checks_v3.mjs           the v3 checks verify_mv runs: framing in 16:9 and 9:16, tracking, floor, stepped time, shocks, density, the framing audit
  cut_sheet.mjs           a cut sheet of a show: acts, blasts, gravity, time scale, labels, and every shot with its camera and framing
  gen_final_cut_v5.py     writes public/demo/mv_script.json, the final cut v5
public/demo/
  mv_script.json          a worked example of a director's script
  mv_script_v2_infra.json a 15-second stress test of the v2 instruments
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

Triggers: `triggerSpark(n)`, `popScrew()`, `triggerBlast()`, `pushFault(label)`, `breakLatch()`, `ejectSock()`, `reassemble()`, and `fire('form')`, `fire('drop')`, `fire('rearm')` for the exploded view without a blast, the exploded view let fall, and the machine whole again mid-song (every joint and screw rebuilt; a track's `events` can carry these too).

A driver may also have `timeScale(frame)`: simulation seconds per second of the show for that frame (1 if it has none). The bus publishes it as `bus.timeScale`, and the physics and the particles step by it; see *The music video*.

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
  loadShow({ audioData, track, script } | null), attachAudio(url | element | null), openFiles(files), director,
  setGridDensity(d | null), setHud('full' | 'clean' | 'off'), renderer,
  groupParts(spec), impulse({ group, kind, amount, dir }), locate(partName), project([x, y, z]),
}
```

`getStats()` also reports what the director's instruments are doing on the frame last drawn: `look` (contrast, gamma, invert, tear, tint), `lights`, `emissive` (the lit parts, brightest first), `fields`, `jolts`, `spin`, and `camera.fov` / `camera.roll`.

`advance(n)` steps the live simulation `n` frames in whichever mode it is in, which makes the hands-on mode scriptable; `command` takes the names behind the keys (`blast`, `explode`, `reassemble`, `drop`, `gravity`, `time`, `reset`, `frame`, `labels`, `show`, `pause`, `step`, `dens+`, `dens-`).

## Picture pipeline

1. **Scene pass** at 3x6 samples per character cell, into three targets: (luminance, outline strength), (view normal, linear depth), (part id, face group).
2. **Overlay pass** into one target, depth-tested against the meshes: detail lines and sparks (max blend), glass highlight, smoke and fire (additive).
3. **Compose pass**: a silhouette where the part id changes, drawn on the nearer side, with the far side blanked for two samples (the halo); a crease where the face group or the normal breaks; a step where depth jumps inside one part; then depth fade, glass, smoke, flash.
4. **Cell pass**, one texel per cell: nine sample regions; flat cells take the density ramp ` ..::--==++**##%@`, structured cells take the nearest of the 28 structural glyphs by measured shape.
5. **Blit pass** at full resolution: glyph atlas times cell brightness.

The canvas is drawn at the display's own pixel ratio, so glyphs are not resampled. On a high-density display the default cell is 0.6 of the stock one (about 3 CSS pixels wide), and `-` / `+` move it between 12 and 1.5 CSS pixels. The HUD is a 2D canvas on a grid of its own: one HUD cell is a whole number of picture cells, chosen so the read-outs stay near the stock size however fine the picture is (and at least two on a phone, so the buttons can be hit with a finger). `text()` returns the picture's cells, with the HUD's on top when the two grids coincide.

**Density without a resize.** `setGridDensity(d)`, or a script's `asciiDensity` track, changes the number of cells from one frame to the next. The canvas keeps its size and the render targets are made once, large enough for the finest density asked for; the passes run in a corner of them. At density `d` a character is `1/d` of the stock size, not necessarily a whole number of pixels, on a lattice that grows and shrinks about the centre of the picture; the scene is drawn for exactly that many cells, so a coarse picture is a true low-resolution render with outlines one sample wide, not a blur of the fine one. The camera is never touched: its frustum is only widened by the sliver the outermost cells stick out past the canvas, so a point in the scene lands on the same canvas pixel at every density. Glyphs come from an atlas drawn at the nearest whole size and stretched the last few percent. At the stock density the path is the original one, texel for texel.

**Brightness is matched across densities.** Left alone, a coarse picture is brighter or dimmer than the fine one by an amount that depends on what is in it: a frame of flying debris is nearly all outline and comes out up to 2.4 times as bright at a fifth of the columns, a close-up is nearly all face and comes out dimmer. So a coarse cell with an outline in it is lit as the mixture it stands for (the outline's share falls with the density), and then each frame drawn off the stock density is also drawn to the cells of the stock grid, the light the two grids would put on the canvas is added up, and the characters are scaled by the ratio. The canvas then holds within a few percent of its stock brightness at every density. It costs a second pass over the scene on those frames only; `__dryer.renderer.match = false` switches it off.

Between physics steps the picture shows the pose part-way from the previous step to the last one, which is what makes slow motion and high-refresh displays smooth. A paused or stepped frame shows the state after the last step exactly.

## Differences from the single-file reference

- The reference is a closed-form function of time; this is a simulation, so the blast and the screws never fall quite the same way as in the reference (they do fall the same way on every run of the show).
- The reference slowed time for two seconds after the blast. The stock show here does not: its physics always steps at 1/60 s. Slow motion is the operator's (`T`, hands-on only, and it never reaches the show) or a director's script's (`timeScale`).
- The reference has 60 parts, not about 70; all 60 are ported.
- The reference is not interactive.
