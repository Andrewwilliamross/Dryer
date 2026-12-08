# Dryer audio encoder

Turns an audio file into `audio_data.json`: frame-accurate curves, tagged events, a beat grid, song sections and the dryer's lifecycle phases, ready to drive the Three.js + Rapier3D + ASCII engine in `../engine`.

```
audio file -> stems (Demucs, cached) -> layers -> curves, onsets, pitch -> grid, sections, climax, phases -> tags -> audio_data.json
```

## Quick start

```bash
cd dryer-audio-encoder
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python -m audio_encoder.cli --audio song.wav --out audio_data.json --fps 60
python -m audio_encoder.check audio_data.json          # validate it and see what is in it
```

Run it from this folder, or `pip install -e .` once to use it (and the `dryer-audio-encoder` command) from anywhere.

Written for Python 3.10 or newer and tested on 3.11 with librosa 0.11, PyTorch 2.15 and Demucs 4.1. `.wav`, `.flac`, `.ogg` and `.mp3` are read directly; other containers (`.mp4`, `.m4a`) go through `ffmpeg` if it is on the PATH. DRM-protected files (Apple Music `.m4p`) cannot be decoded and are refused with a message saying so.

No song to hand? `python -m audio_encoder.testsignal --out demo_track.wav` writes a 64-second synthetic track (drums, bass, a vocal-like lead, pads, a riser, metallic hits, sub booms, noise bursts) whose every event is known; the tests are built on it.

## Command line

| option | default | meaning |
| --- | --- | --- |
| `--audio FILE` | required | the file to analyse |
| `--out FILE` | `audio_data.json` | where to write the package |
| `--fps N` | `60` | frame rate of every curve |
| `--model NAME` | `htdemucs` | `htdemucs` (4 stems), `htdemucs_6s` (adds `guitar`, `piano`), `htdemucs_ft` (4 stems, slower), `dsp` (no neural network) |
| `--cache-dir DIR` | `~/.cache/dryer-audio-encoder` | where separated stems are kept, one folder per `<audio sha256>-<model>` |
| `--boom-time SEC` | detected | pin `T_BOOM` instead of detecting the climax between 55 % and 85 % of the track |
| `--overrides FILE` | none | pin any phase, inject events (see below) |
| `--tagger NAME` | `auto` | `auto`, `panns`, `clap`, `spectral` |
| `--pitch NAME` | `auto` | `auto` (= `pyin`), `pyin`, `yin`, `autocorr` |
| `--device NAME` | `auto` | `auto`, `cpu`, `mps`, `cuda` for the neural models |
| `--max-events N` | 40 per minute | ceiling on `novelty_events` |
| `--max-hits-per-minute N` | none | ceiling on `hit_chart`, all six lanes together; the weakest hits go first |
| `--tags N` | `8` | ceiling on `tag_curves` |
| `--engine-track FILE` | none | also write the track in the form `SignalBus.loadTrack()` takes |
| `--no-cache`, `--offline`, `--pretty`, `-v`, `-q` | | cache off, no downloads, indented JSON, stage timings, silence |

The exit code is 0 on success, 1 for a bad input (unreadable or protected audio, impossible overrides), 2 for bad arguments.

## What is in `audio_data.json`

| key | contents |
| --- | --- |
| `meta` | `bpm`, `duration`, `fps`, `num_frames`, `sample_rate`, `stem_model`, `tags_backend`, `pitch_backend`, plus what was asked for, why anything fell back, the pitch range, each layer's level, how each phase was chosen |
| `phases` | `T_RUN`, `T_FAIL`, `T_LATCH`, `T_SOCK`, `T_BOOM`, `T_LAB`, `T_TOUR`, `T_RE`, `T_END` in seconds |
| `grid` | `bpm`, `beats`, `downbeats` (a subset of `beats`) |
| `sections` | `[{start, end, label, energy}]`, contiguous from 0 to the end; labels are `intro`, `verse`, `build_up`, `drop`, `breakdown`, `outro` |
| `novelty_events` | `[{t, intensity, label, confidence, band}]`, in time order |
| `hit_chart` | `{kick, snare, hihat, bass_note, vocal_chop, perc_stab}`, each `[{t, vel, dur}]` in time order: every hit, uncapped (see below) |
| `tag_curves` | `{category: [...]}`, the categories found in this track, most active first |
| `curves` | `{name: [...]}` |
| `suggested_3d_bindings` | which signal is meant to drive which role in the 3D rig |

Every array in `curves` and `tag_curves` has exactly `num_frames = ceil(duration * fps)` values. Frame `i` describes the audio in `[i / fps, (i + 1) / fps)`, so the value at time `t` is `array[floor(t * fps)]`. Values are 0..1, rounded to three decimals, except `f0_hz` and `f0_hz_raw`, which are in Hertz and 0 where there is no pitch.

### The hit chart

`novelty_events` keeps the moments that stand out, 40 a minute, which suits a fault log and not choreography: a repeated kick, a run of hi-hats or a chopped vocal is exactly what it drops. `hit_chart` keeps every hit, in six lanes, like a note chart:

| lane | what is in it |
| --- | --- |
| `kick` | the low band of the drum stem. A kick is timed by its beater click when it has one (the low band's own attack lags the stroke by some 20 ms) |
| `snare` | the mid band of the drum stem, without kick clicks and without the bodies of hi-hats |
| `hihat` | the high band of the drum stem, without kick clicks and without the sizzle of a snare struck at the same moment |
| `bass_note` | note onsets and sub punches of the bass stem |
| `vocal_chop` | onsets of the vocal stem: chops, hard syllables, phrase entrances |
| `perc_stab` | sharp hits that are not drums: the percussive part of the `other` stem and hard attacks of the stem as a whole (synth stabs), less whatever is only a drum bleeding through |

Each hit is `{ "t", "vel", "dur" }`. `t` comes from the onset detector's 2.5 ms envelope, interpolated to where the attack is halfway up, and is written to the millisecond; it is not snapped to the frame rate. `vel` is the size of the attack against the strong hits of its own lane, compressed (power 0.6), from 0.05 to 1. `dur` is how long the hit sustains: until its envelope has fallen back to 30 % of its rise, or the next hit of the lane.

One drum is heard in several bands, so the three drum lanes are separated stroke by stroke, by what tells the strokes apart in the track at hand: the balance of the snare and hat bands splits snares from hats, and how long the snare band rings splits a kick's click (about 20 ms) from a snare or clap layered on it. A split only counts when the two groups are clearly apart. `meta.hit_chart` reports the count per lane, the rate, what was reassigned (`suppressed`), and `beats_on_chart`, the share of the grid's beats within 35 ms of a kick or snare of the chart; `meta.beat_grid.beats_on_hits` is the grid's own count of beats that sit on a drum hit. The command prints both.

### Curves

| curves | what they are |
| --- | --- |
| `rms` | loudness of the mix |
| `kick`, `snare`, `hihat` | drum stem below 120 Hz, 250-4000 Hz, above 4500 Hz (zero-phase Butterworth) |
| `bass`, `vocals` (+ `guitar`, `piano` with `htdemucs_6s`) | stem energies |
| `other_perc`, `other_harm` | the `other` stem split by HPSS: sharp non-drum hits, and sustained pads, chords and melodies |
| `low_mid`, `mid`, `air` | the `other` stem at 120-500 Hz, 500-2500 Hz, above 4000 Hz |
| `kick_transient`, `snare_transient`, `hihat_transient`, `perc_transient` | one spike per detected hit, as tall as the hit is strong, with a short tail |
| `onset_flux` | spectral flux of the mix |
| `brightness`, `rolloff` | spectral centroid and 85 % roll-off, mapped logarithmically over the range the track uses |
| `f0_hz`, `f0_hz_raw`, `pitch_norm`, `pitch_confidence` | pitch of the voice, or of the melody where there is no voice: smoothed, raw, 0..1 across the track's own pitch range (held through gaps), and how sure the tracker is |
| `stress` | tension shaped to the lifecycle: slow wear up to `T_FAIL`, accelerating to exactly 1 at `T_BOOM`, pushed around by how busy and loud the music is, released over the reassembly |
| `transient_density` | how busy the percussion is |
| `beat_phase`, `bar_phase` | 0 -> 1 sawtooths across each beat and each bar (only when a beat was found) |

Energy curves are normalised by the 98th percentile of their own non-silent frames, so a sound that is only there for a few seconds is scaled by its own level. A layer more than 45-60 dB below the mix is kept proportionally small, so separation residue is not stretched to full scale. `meta.levels_db` gives each layer's level against the mix.

### Events and tag curves

Event labels: `kick`, `snare`, `hihat`, `sub_boom`, `impact`, `metallic_transient`, `noisy_burst`, `synth_stab`, `harmonic_pad`, `high_riser`, `vocal_chop`, `transient`. Bands: `sub`, `low_mid`, `mid`, `high`, `air`, `full`.

Tag categories: `percussive`, `harmonic`, `vocal`, `metallic`, `riser`, `sub`, `noise`. A category that does not occur in the track is left out rather than written as zeros.

An event is something that stands out, not every hit: each event loses weight for every event with the same label in the four seconds before it, so the four-hundredth kick is not an event but the first kick after a break is. `intensity` is how big the change is; `confidence` is how clearly the label won.

## How each stage works

**Stems** (`stems.py`). Demucs runs once per audio file and model; its stems are stored as FLAC under `--cache-dir` and read back on every later run. The analysis always uses what was read back, so a first run and a cached run write the same file. `--model dsp` (also the last fallback) is a rough split made with median filtering only: usable for curves, not for listening.

**Curves** (`features.py`). Hits are found on each band's envelope at 2.5 ms resolution and timed where the attack is halfway up. A kick's click landing in the snare band is recognised (it coincides with a kick 12 dB or more stronger) and dropped. Pitch is tracked on the vocal stem and on the melodic part of `other`; the melody only takes over where the voice has been absent for half a second. A frame counts as pitched only if the waveform really repeats at the estimated period.

**Structure** (`structure.py`). librosa's beat tracker gives a first tempo. If the kick and snare hits agree on one tempo, that tempo and its phase are fitted to the hits to a thousandth of a BPM and the grid is exactly regular (`meta.beat_grid.method = "steady"`); otherwise the tracker's beats are kept, anchored on the hits (`"tracked"`). 4/4 is assumed for downbeats. Sections are the best piecewise-constant grouping of the bars. The climax is the downbeat between 55 % and 85 % of the track where loudness and low end step up the most.

**Tags** (`tagger.py`). Each candidate is described by what it adds to the spectrum of the stem it was found in (band shares, centroid, harmonicity, attack sharpness, decay) and labelled by rules on those numbers. PANNs or CLAP, when used, refine the labels and add their own view to the curves; they do not replace the spectral reading.

## Fallbacks

Nothing here stops the encode; what actually ran is always in `meta`.

| stage | order | reported in |
| --- | --- | --- |
| stems | requested model -> `htdemucs` -> `dsp` | `meta.stem_model`, `meta.stem_model_requested`, `meta.stem_fallback` |
| tags | requested tagger -> `spectral` | `meta.tags_backend`, `meta.tags_backend_requested`, `meta.tags_fallback` |
| pitch | `pyin` -> `yin` -> `autocorr` -> none | `meta.pitch_backend`, `meta.pitch_backend_requested` |

`--tagger auto` uses CLAP, or failing that PANNs, only if its weights are already on the machine, and never downloads. Naming one (`--tagger clap`) allows the download: about 600 MB for CLAP from Hugging Face, 327 MB for PANNs from Zenodo. Install them with `pip install -r requirements-taggers.txt`.

## Overrides

```json
{
  "phases": { "T_FAIL": 96.0, "T_BOOM": 132.15 },
  "events": [
    { "t": 61.25, "label": "door_slam", "intensity": 0.9, "band": "low_mid", "action": "screw" }
  ]
}
```

Pinned phases are used exactly; the others are fitted around them. Pins that cannot be put in lifecycle order (`T_RUN < T_FAIL <= T_LATCH <= T_SOCK < T_BOOM < T_LAB <= T_TOUR <= T_RE < T_END`) are an error that names the phase at fault. `--boom-time` beats a `T_BOOM` in the file. Injected events get `intensity` 1, `confidence` 1, `label` `"custom"` and `band` `"full"` unless given, are marked `"source": "override"`, and keep any extra keys you add.

## Driving the engine

`suggested_3d_bindings` is the contract: `physics`, `transforms`, `particles` and `shader` roles each name a source and how to apply it (`kick_transient -> vertical_impulse`, `bass -> drum_angular_speed`, `air -> spark_rate`, `pitch_norm -> shader_hue_or_twist`), `events` holds the rules for discrete actions (`novelty_events -> fault_log_and_impulse`, `phases.T_BOOM -> blast`), and `engine_channels` maps the engine's nine SignalBus channels. Bindings to signals that are not in a given package are left out.

For the engine as it is today, `--engine-track track.json` writes the object `SignalBus.loadTrack()` already accepts:

```js
window.__dryer.bus.loadTrack(await (await fetch('track.json')).json());
```

It sets the engine's timeline from `phases`, feeds the nine channels every frame and fires `latch`, `sock`, `blast` and `reassemble` on their phases, plus sparks, screw pops and fault lines from the novelty events before the blast. The curves are shaped for the dryer's story rather than copied: kicks and sparks grow with `stress`, the drum never stops once running. `mapping.to_engine_track` documents each channel.

Checked against the engine in this repository, in Node and in the built page (`tools/check_engine_track.mjs`, `tools/check_engine_page.mjs`): the timeline is retimed to the song, the drum turns with the bass, screws let go as stress climbs, fault lines appear in the HUD log, and a second pass after a reset or the loop at `T_END` is identical to the first.

Two things about the engine shaped this hand-off:

- The drum is a rigid body turned by a joint motor, and a body that stands still for two seconds is put to sleep and not woken by motor commands. The bass channel is therefore never allowed below an idle of 0.08 before the blast, so a track that opens in silence does not leave the drum stopped.
- How much stress each screw can take is worked out once, when the machine is built, and kept; and `fault` events in a track go through `bus.pushFault()`. Both were fixed in the engine alongside this encoder. An engine build from before that recomputes the strengths against the song's timeline at every reset, so all 24 screws let go at once from the second pass on, and it shows no fault lines.

## Checking and testing

```bash
python -m audio_encoder.check audio_data.json --strict   # contract, lengths, bounds, phase order, flat curves
pytest                                                   # offline: synthetic audio, DSP stems, spectral tagger
pytest --run-models                                      # also Demucs, CLAP and PANNs, if their weights are downloaded
node tools/check_engine_track.mjs ../engine track.json   # play an --engine-track file through the engine's own SignalBus
node tools/check_engine_page.mjs ../engine track.json    # the same in the built page, with physics (needs Playwright; see the file)
```

`pytest` runs the first of those two on its own test track when Node and `../engine` are present.

`serializer.validate_package` is the definition of a valid package; the writer refuses anything that fails it.

## Limits

- Section labels and event labels are heuristics. They are right on the synthetic track's known events and plausible on real music, not ground truth.
- With `--model dsp` drums, bass, vocals and other are only roughly separated, so `vocals`, the pitch source and the event labels are less reliable than with Demucs.
- Downbeats assume 4/4. A track that changes tempo gets the tracker's beats rather than a fitted grid.
- `auto` picks a neural tagger when its weights are present, which changes the labels and adds some seconds; pass `--tagger spectral` for the same output everywhere.
