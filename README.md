# Dryer

A gas tumble dryer that runs, wears out, shakes itself apart, explodes into a labelled exploded view of its internals, and reassembles, drawn entirely in greyscale ASCII on a black background.

Two implementations of the same machine (60 parts, 10,500 triangles, 2,223 detail lines):

| folder | what it is |
| --- | --- |
| `standalone/` | The original: no dependencies, no build. A software 3D rasteriser in one script, every frame a pure function of time. Open `dryer.html` in a browser. |
| `engine/` | The modular GPU version, and the interactive one: Three.js geometry, Rapier3D rigid bodies with breakable joints, a WebGL ASCII post-processing shader, and a `SignalBus` an audio system can drive. You orbit the camera, pull parts off by hand and throw them, set the wear, and decide when it blows up and goes back together; the scripted 50-second sequence is one key away. A Vite project; see `engine/README.md`. |

A third folder, `dryer-audio-encoder/`, is the audio system the engine's `SignalBus` is there for: a Python pipeline that turns a song into `audio_data.json` (stem and band curves, transients, pitch, tagged events, beat grid, sections, lifecycle phases) and into a track the engine can load. See `dryer-audio-encoder/README.md`.

## standalone/

- `dryer.html`: outlines in line-like punctuation, flat areas in a density ramp.
- `dryer-alphabets.html`: the same machine with every part drawn from its own alphabet (capitals, lowercase, digits, hex, brackets, maths signs and so on), so identical parts such as the four drum rollers or the two cabinet sides appear in different characters.
- `dryer.js`: the renderer both pages share.

`SPACE` pauses, the arrow keys scrub, `?t=21.3` opens paused on a moment, `?cols=360` sets the density.

`node standalone/test/dryer.test.cjs` (needs Playwright with Chromium) checks both pages: greyscale-only pixels, ASCII-only cells, determinism, a seamless loop, and that identical parts in the alphabets page really are drawn in different characters.

## dryer-audio-encoder/

```
cd dryer-audio-encoder
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python -m audio_encoder.cli --audio song.wav --out audio_data.json --fps 60 --engine-track track.json
python -m audio_encoder.check audio_data.json
pytest
```

`track.json` is the object `window.__dryer.bus.loadTrack()` accepts.

## engine/

```
cd engine
npm install
npm run dev        # http://localhost:5173
npm run build
npm run verify     # end-to-end checks (needs Playwright + Chromium)
npm run video      # preview.mp4, 12 s at 60 fps (needs Playwright + ffmpeg)
```

Drag to orbit (alt-drag orbits even over a part), scroll to zoom, drag a part to pull it off. `B` blast, `E` exploded view, `X` drop it on the floor, `A` reassemble, `[` `]` wear, `-` `+` character density, `P` the scripted sequence, `H` the full list.

With a song, the scripted sequence becomes a music video. Drop the audio, its `audio_data.json` and a director's script (`engine/public/demo/mv_script.json` is one) on the page, or press `O`; `SPACE` then plays the song and the picture stays locked to it. The script sets the camera, slows and freezes time, blows the machine up and puts it back together as often as the song wants, and changes the size of the characters, by the clock or by rules on anything in the analysis. To export it with the song muxed in:

```
node scripts/render_video.mjs --out mv.mp4 --audio song.mp4 --audio-data audio_data.json --script public/demo/mv_script.json
```

See `engine/README.md`, *The music video*.
