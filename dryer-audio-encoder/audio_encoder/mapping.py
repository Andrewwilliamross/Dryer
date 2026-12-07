"""The contract between the signal package and a 3D engine.

`build_bindings` writes the `suggested_3d_bindings` block: for each role in a Three.js + Rapier3D + shader
rig (an impulse, a motor speed, a particle rate, a uniform), which curve or event is meant to drive it and
how to read it. It is a recommendation, not a requirement: every signal is a plain array and can be bound
to anything.

`to_engine_track` goes one step further for the engine in this repository: it turns a package into the
`{fps, frames, events, phases}` object that `SignalBus.loadTrack()` already accepts, so a track can drive
the dryer without any change to the engine.
"""
from __future__ import annotations

from typing import Iterable

import numpy as np

from . import dsp
from .serializer import PHASE_KEYS

BINDINGS_VERSION = 1
ENGINE_CHANNELS = ("kick", "snare", "bass", "vocals", "other_perc", "other_harm", "air", "brightness", "stress")
# The engine's drum is a rigid body turned by a joint motor. If it stands still for two seconds the physics
# engine puts it to sleep, and a motor command does not wake it: a track that opens in silence would leave
# the drum stopped for the whole song. Keeping the bass channel at this idle (about 8 rpm) prevents that.
ENGINE_IDLE_BASS = 0.08

# role -> (source, how to apply it, what it is for). A binding is left out if its source is not in the
# package (a tag curve that was not detected, a stem the model does not produce).
_PRESET: dict[str, dict[str, tuple]] = {
    "physics": {
        "vertical_impulse": ("curves.kick_transient", "impulse", "Upward kick on the chassis body at each kick drum; scale by curves.stress so hops grow as the machine wears."),
        "lateral_jolt": ("curves.snare_transient", "impulse", "Sideways shove on loose parts at each snare."),
        "debris_spin": ("curves.perc_transient", "impulse", "Torque impulse on freed bodies at each non-drum sample hit."),
        "drum_angular_speed": ("curves.bass", "target", "Target angular velocity of the drum and motor axles; smooth over ~0.25 s before use."),
        "panel_rattle": ("curves.low_mid", "amplitude", "Amplitude of the jitter added to panel joint anchors."),
        "joint_stress": ("curves.stress", "level", "Load on breakable joints: compare with each joint's strength, release everything at phases.T_BOOM."),
        "body_buoyancy": ("curves.pitch_norm", "level", "Gravity scale or lift on floating parts, following the height of the melody.", "curves.pitch_confidence"),
    },
    "transforms": {
        "camera_shake": ("curves.kick_transient", "amplitude", "Screen-space shake amplitude."),
        "camera_sway": ("curves.pitch_norm", "offset", "Orbit yaw offset around 0.5, so the camera leans with the melody.", "curves.pitch_confidence"),
        "vertical_lift": ("curves.pitch_norm", "offset", "Height offset of a featured part.", "curves.pitch_confidence"),
        "scale_pulse": ("curves.rms", "amplitude", "Uniform scale breathing with overall loudness."),
        "loop_phase": ("curves.beat_phase", "phase", "0..1 sawtooth across each beat, for motion that must land on the grid."),
        "bar_phase": ("curves.bar_phase", "phase", "0..1 sawtooth across each bar."),
        "guitar_strum_tilt": ("curves.guitar", "amplitude", "Tilt driven by the guitar stem (six-stem model only)."),
        "piano_key_bounce": ("curves.piano", "amplitude", "Bounce driven by the piano stem (six-stem model only)."),
    },
    "particles": {
        "spark_rate": ("curves.air", "rate", "Continuous spark or ember emission rate."),
        "spark_burst": ("curves.snare_transient", "impulse", "A burst of sparks per snare; count proportional to the spike."),
        "glitter": ("curves.hihat_transient", "impulse", "Small bright particles per hi-hat."),
        "smoke_rate": ("curves.other_harm", "rate", "Smoke emission, thickened by curves.stress."),
        "metal_sparks": ("tag_curves.metallic", "rate", "Hard white sparks while a struck metallic sound rings."),
        "dust_wash": ("tag_curves.noise", "rate", "Dust or static wash during noise sweeps and bursts."),
        "vocal_haze": ("tag_curves.vocal", "rate", "Soft haze while a voice is present."),
    },
    "shader": {
        "shader_hue_or_twist": ("curves.pitch_norm", "level", "Hue rotation or vertex twist following melody height.", "curves.pitch_confidence"),
        "gain": ("curves.brightness", "level", "Picture gain; 0.5 is neutral."),
        "harshness": ("curves.rolloff", "level", "Edge sharpening or dither amount: harsh versus warm."),
        "glitch": ("curves.onset_flux", "amplitude", "Scanline or glyph glitch probability."),
        "contrast": ("curves.mid", "level", "Contrast of the character ramp."),
        "bloom": ("tag_curves.riser", "level", "Bloom or exposure ramp while a riser climbs."),
        "sub_warp": ("tag_curves.sub", "amplitude", "Low-frequency screen warp on sub bass."),
        "ink_density": ("tag_curves.harmonic", "level", "Fill density while sustained harmony plays."),
        "strobe": ("tag_curves.percussive", "amplitude", "Flicker depth with percussive activity."),
    },
}
# Rules for discrete events. `when` filters novelty_events; phase and grid sources fire once at that time.
_EVENT_RULES: list[dict] = [
    {"role": "fault_log_and_impulse", "source": "novelty_events", "when": {"min_intensity": 0.5},
     "note": "Push a fault line built from the label and apply an impulse scaled by intensity to the part nearest the event's band."},
    {"role": "part_ejection", "source": "novelty_events", "when": {"labels": ["impact", "sub_boom"], "min_intensity": 0.7},
     "note": "Break one more fastener or eject a loose part."},
    {"role": "spark_burst", "source": "novelty_events", "when": {"labels": ["metallic_transient", "snare", "noisy_burst", "impact"]},
     "note": "Emit round(8 + 24 * intensity) sparks."},
    {"role": "camera_cut", "source": "novelty_events", "when": {"labels": ["impact", "high_riser", "harmonic_pad"], "min_intensity": 0.8},
     "note": "Cut or whip the camera; at most one every two bars."},
    {"role": "vocal_callout", "source": "novelty_events", "when": {"labels": ["vocal_chop"]}, "note": "Flash a HUD callout on a vocal entry."},
    {"role": "self_test_done", "source": "phases.T_RUN", "note": "Drum is up to speed."},
    {"role": "failure_cascade", "source": "phases.T_FAIL", "note": "Faults start arriving."},
    {"role": "latch_break", "source": "phases.T_LATCH", "note": "Door latch joint breaks."},
    {"role": "sock_eject", "source": "phases.T_SOCK", "note": "The sock leaves."},
    {"role": "blast", "source": "phases.T_BOOM", "note": "Release every structural joint and apply the radial impulse."},
    {"role": "callouts", "source": "phases.T_LAB", "note": "Parts settled; labels appear."},
    {"role": "camera_tour", "source": "phases.T_TOUR", "note": "Inspection pass begins."},
    {"role": "reassemble", "source": "phases.T_RE", "note": "Springs carry every part home."},
    {"role": "bar_pulse", "source": "grid.downbeats", "note": "One pulse per bar, for lights or a HUD tick."},
    {"role": "beat_pulse", "source": "grid.beats", "note": "One pulse per beat."},
]
# What each kind of sound reads as on the dryer's fault log.
FAULT_TEXT = {
    "kick": "DRUM IMPACT", "snare": "BELT SLAP", "hihat": "BEARING CHATTER", "transient": "FASTENER STRESS",
    "impact": "STRUCTURAL SHOCK", "sub_boom": "MOTOR STALL", "metallic_transient": "PANEL STRIKE",
    "noisy_burst": "EXHAUST BLOWBACK", "synth_stab": "HARMONIC RESONANCE", "harmonic_pad": "RESONANCE BUILD-UP",
    "high_riser": "THERMAL RUNAWAY", "vocal_chop": "OPERATOR ALARM",
}
# How the Dryer engine's nine SignalBus channels are fed (see to_engine_track for the shaping applied).
_ENGINE_SOURCES = {"kick": "curves.kick_transient", "snare": "curves.snare_transient", "bass": "curves.bass",
                   "vocals": "curves.pitch_norm", "other_perc": "curves.perc_transient", "other_harm": "curves.other_harm",
                   "air": "curves.air", "brightness": "curves.brightness", "stress": "curves.stress"}


def _exists(source: str, curves: set[str], tags: set[str]) -> bool:
    kind, _, name = source.partition(".")
    if kind == "curves":
        return name in curves
    if kind == "tag_curves":
        return name in tags
    if kind == "phases":
        return name in PHASE_KEYS
    return source in ("novelty_events", "grid.beats", "grid.downbeats")


def build_bindings(curve_names: Iterable[str], tag_names: Iterable[str]) -> dict:
    """The `suggested_3d_bindings` block for a package that has these curves and tag curves."""
    curves, tags = set(curve_names), set(tag_names)
    out: dict = {
        "version": BINDINGS_VERSION,
        "how_to_read": {
            "frame": "value at time t is array[min(num_frames - 1, floor(t * meta.fps))]",
            "range": "every curve is 0..1 except curves.f0_hz and curves.f0_hz_raw, which are Hz (0 = no pitch)",
            "modes": {"impulse": "apply value * gain as an impulse each frame (spikes are a frame wide with a short tail)",
                      "amplitude": "scale an oscillation or noise by the value", "level": "use the value directly",
                      "target": "ease towards the value", "rate": "emit value * gain per second", "offset": "add (value - 0.5) * gain",
                      "phase": "wraps 0 -> 1; use for cyclic motion"},
            "gate": "when a binding has a gate, multiply by it (or hold the last value while the gate is 0)",
        },
    }
    for group, roles in _PRESET.items():
        block = {}
        for role, spec in roles.items():
            source, mode, note = spec[0], spec[1], spec[2]
            gate = spec[3] if len(spec) > 3 else None
            if not _exists(source, curves, tags):
                continue
            entry = {"source": source, "mode": mode, "note": note}
            if gate and _exists(gate, curves, tags):
                entry["gate"] = gate
            block[role] = entry
        out[group] = block
    out["events"] = [dict(rule) for rule in _EVENT_RULES if _exists(rule["source"], curves, tags)]
    out["engine_channels"] = {ch: src for ch, src in _ENGINE_SOURCES.items() if _exists(src, curves, tags)}
    return out


def validate_bindings(bindings: dict, curve_names: Iterable[str], tag_names: Iterable[str]) -> list[str]:
    """Errors for every binding that points at a signal the package does not contain."""
    curves, tags = set(curve_names), set(tag_names)
    errors: list[str] = []

    def walk(node, path: str) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                if key in ("source", "gate") and isinstance(value, str):
                    if not _exists(value, curves, tags):
                        errors.append(f"suggested_3d_bindings{path}.{key} points at '{value}', which is not in the package")
                elif path == ".engine_channels" and isinstance(value, str):
                    if not _exists(value, curves, tags):
                        errors.append(f"suggested_3d_bindings.engine_channels.{key} points at '{value}', which is not in the package")
                else:
                    walk(value, f"{path}.{key}")
        elif isinstance(node, list):
            for i, value in enumerate(node):
                walk(value, f"{path}[{i}]")

    walk({k: v for k, v in bindings.items() if k != "how_to_read"}, "")
    return errors


# ----------------------------------------------------------------------------------- engine hand-off
def to_engine_track(package: dict) -> dict:
    """A package as the track object `SignalBus.loadTrack()` takes: `{fps, phases, frames, events}`.

    The engine's nine channels mean specific things to the dryer, so the curves are shaped to tell its
    story rather than copied across:

      kick, other_perc  transient spikes, scaled by stress: the machine hops and rattles harder as it wears
      snare             snare spikes, scaled by stress: sparks belong to the failing machine, not the new one
      bass              drum speed: an idle creep during the self test (see ENGINE_IDLE_BASS), never below a
                        slow tumble once running, faster with the bass line; after the blast the freed drum
                        coasts on the bass and stops for reassembly
      vocals            camera sway: melody height around the centre, returning there when nothing is pitched
      other_harm, air   smoke: harmony as is, air let through as stress rises
      brightness        picture gain; stress: wear

    Lifecycle events (latch, sock, blast, reassemble) are placed on the package's phases, and novelty
    events before the blast become sparks, popped screws and fault lines.
    """
    c, fps, n = package["curves"], float(package["meta"]["fps"]), int(package["meta"]["num_frames"])
    ph = package["phases"]
    t = (np.arange(n) + 0.5) / fps
    arr = {k: np.asarray(c[k], dtype=np.float64) for k in ("kick_transient", "snare_transient", "perc_transient", "bass",
                                                           "other_harm", "air", "brightness", "stress", "pitch_norm")}
    conf = np.asarray(c.get("pitch_confidence", np.ones(n)), dtype=np.float64)
    stress, pre = arr["stress"], t < ph["T_BOOM"]
    wear = 0.3 + 0.7 * stress
    bass_slow = dsp.smooth(arr["bass"], int(round(0.4 * fps)))
    running = dsp.smoothstep(0.3 * ph["T_RUN"], max(ph["T_RUN"], 1e-3), t)
    voiced = np.clip(dsp.smooth(conf > 0.05, int(round(0.5 * fps))) * 1.5, 0.0, 1.0)
    channels = {
        "kick": arr["kick_transient"] * np.where(pre, wear, 0.6),
        "snare": arr["snare_transient"] * np.where(pre, stress, 0.0),
        "bass": np.where(pre, np.maximum(running * (0.35 + 0.65 * bass_slow), ENGINE_IDLE_BASS),
                         (0.1 + 0.9 * bass_slow) * (1.0 - dsp.smoothstep(ph["T_RE"], ph["T_RE"] + 1.5, t))),
        "vocals": 0.5 + (arr["pitch_norm"] - 0.5) * voiced,
        "other_perc": arr["perc_transient"] * wear,
        "other_harm": arr["other_harm"],
        "air": arr["air"] * np.where(pre, dsp.smoothstep(0.25, 0.75, stress), 1.0),
        "brightness": arr["brightness"],
        "stress": stress,
    }
    cols = {k: np.round(np.clip(v, 0.0, 1.0), 3).tolist() for k, v in channels.items()}
    frames = [{k: cols[k][i] for k in ENGINE_CHANNELS} for i in range(n)]

    events: list[dict] = [{"t": ph["T_LATCH"], "type": "latch"}, {"t": ph["T_SOCK"], "type": "sock"},
                          {"t": ph["T_BOOM"], "type": "blast"}, {"t": ph["T_RE"], "type": "reassemble"}]
    code = 10
    for e in package["novelty_events"]:
        if not ph["T_RUN"] <= e["t"] < ph["T_BOOM"]:
            continue
        s = float(stress[min(n - 1, int(e["t"] * fps))])
        if e["label"] in ("metallic_transient", "snare", "noisy_burst", "impact") and s > 0.25:
            events.append({"t": e["t"], "type": "spark", "n": int(round(8 + 24 * e["intensity"]))})
        if e["t"] >= ph["T_FAIL"] and e["intensity"] >= 0.5:
            code += max(1, int(round(9 * e["intensity"])))
            text = FAULT_TEXT.get(e["label"], str(e["label"]).replace("_", " ").upper())
            events.append({"t": e["t"], "type": "fault", "label": f"E{min(code, 98):02d} {text}".encode("ascii", "replace").decode()})
            if e["label"] in ("impact", "sub_boom", "kick") and e["intensity"] >= 0.7:
                events.append({"t": e["t"], "type": "screw"})
    events.append({"t": max(ph["T_BOOM"] - 0.02, 0.0), "type": "fault", "label": "*** CONTAINMENT LOST ***"})
    events.sort(key=lambda e: (e["t"], e["type"]))
    return {"fps": int(fps) if fps == int(fps) else fps, "phases": dict(ph), "frames": frames, "events": events,
            "meta": {"source": package["meta"].get("source", {}).get("file"), "bpm": package["meta"]["bpm"],
                     "duration": package["meta"]["duration"], "channels": list(ENGINE_CHANNELS)}}

