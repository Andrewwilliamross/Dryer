"""Deterministic multi-layer test track, synthesised from nothing but NumPy, with ground truth.

The encoder is meant for sample-heavy music, and a real song cannot be shipped with the code, so this
module builds one: drums, bass, a vocal-like lead with vibrato and glides, pads, a riser, metallic hits,
sub booms, noise bursts and synth stabs, arranged as intro / verse / breakdown / build-up / drop / outro.
Every sound's onset time, the lead's pitch contour, the tempo and the section boundaries are returned
alongside the audio, so tests can check what the encoder reports against what was actually played.

    python -m audio_encoder.testsignal --out demo_track.wav --bars 32
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

SR = 44100
A_MINOR_PENTATONIC = (0, 3, 5, 7, 10)   # semitone offsets from A


@dataclass
class TestTrack:
    __test__ = False                    # a data class, not a pytest test class

    sr: int
    audio: np.ndarray                   # (2, n) float32, peak 0.89
    layers: dict[str, np.ndarray]       # the true mono layers that were mixed
    events: list[dict]                  # {"t": seconds, "kind": str, ...} for every triggered sound
    sections: list[dict]                # {"start", "end", "label"}
    bpm: float
    f0_times: np.ndarray                # ground-truth lead pitch, sampled at 100 Hz
    f0_hz: np.ndarray                   # 0 where the lead is silent
    climax: float                       # first downbeat of the drop
    meta: dict = field(default_factory=dict)

    @property
    def duration(self) -> float:
        return self.audio.shape[1] / self.sr

    def times(self, kind: str) -> np.ndarray:
        return np.array([e["t"] for e in self.events if e["kind"] == kind], dtype=float)


# ---------------------------------------------------------------------------------------------- voices
def _env(n: int, sr: int, attack: float, decay: float) -> np.ndarray:
    """Linear attack then exponential decay (time constant `decay` seconds)."""
    t = np.arange(n) / sr
    a = np.clip(t / max(attack, 1e-5), 0.0, 1.0)
    return a * np.exp(-np.maximum(t - attack, 0.0) / decay)


def _kick(sr: int, gain: float = 1.0) -> np.ndarray:
    n = int(0.32 * sr)
    t = np.arange(n) / sr
    f = 45.0 + 105.0 * np.exp(-t / 0.035)              # 150 Hz sweeping down to 45 Hz
    body = np.sin(2 * np.pi * np.cumsum(f) / sr) * np.exp(-t / 0.085)
    click = np.sin(2 * np.pi * 1800 * t) * np.exp(-t / 0.0025) * 0.25
    return gain * (body + click) * np.clip(t / 0.0008, 0, 1)


def _snare(sr: int, rng: np.random.Generator, gain: float = 1.0) -> np.ndarray:
    from scipy.signal import butter, sosfilt
    n = int(0.22 * sr)
    t = np.arange(n) / sr
    noise = sosfilt(butter(2, [900, 6000], btype="band", fs=sr, output="sos"), rng.standard_normal(n))
    tone = np.sin(2 * np.pi * 190 * t) * np.exp(-t / 0.05) * 0.5
    return gain * (0.9 * noise * np.exp(-t / 0.06) + tone) * np.clip(t / 0.0008, 0, 1)


def _hat(sr: int, rng: np.random.Generator, gain: float = 1.0, decay: float = 0.018) -> np.ndarray:
    from scipy.signal import butter, sosfilt
    n = int(max(0.07, decay * 5) * sr)
    t = np.arange(n) / sr
    noise = sosfilt(butter(4, 7000, btype="high", fs=sr, output="sos"), rng.standard_normal(n))
    return gain * noise * np.exp(-t / decay) * np.clip(t / 0.0004, 0, 1)


def _metallic(sr: int, base: float, gain: float = 1.0, decay: float = 0.28) -> np.ndarray:
    """Inharmonic partials in bell-like ratios: a sharp attack that rings."""
    n = int(min(1.4, decay * 5) * sr)
    t = np.arange(n) / sr
    ratios = (1.0, 2.76, 4.07, 5.40, 6.73, 8.93)
    out = np.zeros(n)
    for k, r in enumerate(ratios):
        f = base * r
        if f < sr * 0.45:
            out += np.sin(2 * np.pi * f * t + 0.7 * k) * np.exp(-t / (decay / (1 + 0.35 * k))) / (1 + 0.5 * k)
    return gain * out * np.clip(t / 0.0006, 0, 1) / 2.2


def _sub_boom(sr: int, gain: float = 1.0) -> np.ndarray:
    n = int(1.9 * sr)
    t = np.arange(n) / sr
    f = 38.0 + 34.0 * np.exp(-t / 0.12)
    body = np.sin(2 * np.pi * np.cumsum(f) / sr) * np.exp(-t / 0.55)
    return gain * body * np.clip(t / 0.003, 0, 1)


def _noise_burst(sr: int, rng: np.random.Generator, gain: float = 1.0, dur: float = 0.28) -> np.ndarray:
    from scipy.signal import butter, sosfilt
    n = int(dur * sr)
    t = np.arange(n) / sr
    noise = sosfilt(butter(2, [250, 12000], btype="band", fs=sr, output="sos"), rng.standard_normal(n))
    return gain * noise * np.clip(t / 0.004, 0, 1) * np.clip((dur - t) / 0.06, 0, 1) * 0.6


def _saw(phase: np.ndarray, f: float, sr: int, k_max: int = 24) -> np.ndarray:
    """Band-limited sawtooth from a phase ramp (radians)."""
    out = np.zeros_like(phase)
    for k in range(1, k_max + 1):
        if k * f > 0.42 * sr:
            break
        out += np.sin(k * phase) / k
    return out * (2 / np.pi)


def _stab(sr: int, root: float, gain: float = 1.0) -> np.ndarray:
    from scipy.signal import butter, sosfilt
    n = int(0.2 * sr)
    t = np.arange(n) / sr
    out = np.zeros(n)
    for st in (0, 3, 7):                                # minor triad
        f = root * 2 ** (st / 12)
        out += _saw(2 * np.pi * f * t, f, sr)
    out = sosfilt(butter(2, 3200, btype="low", fs=sr, output="sos"), out)
    return gain * out * _env(n, sr, 0.004, 0.07) / 3


def _bass_note(sr: int, f: float, dur: float, gain: float = 1.0) -> np.ndarray:
    n = int(dur * sr)
    t = np.arange(n) / sr
    ph = 2 * np.pi * f * t
    out = np.sin(ph) + 0.35 * np.sin(2 * ph) + 0.12 * np.sin(3 * ph)
    env = np.clip(t / 0.006, 0, 1) * np.clip((dur - t) / 0.02, 0, 1) * (0.75 + 0.25 * np.exp(-t / 0.12))
    return gain * out * env / 1.4


def _lead_note(sr: int, f_from: float, f_to: float, dur: float, gain: float, vibrato: float = 0.3):
    """One note of the vocal-like lead: a glide from the previous pitch, vibrato after the onset, and
    harmonics weighted by two fixed formants, as a sung vowel would be. Returns (samples, f0 per sample)."""
    n = int(dur * sr)
    t = np.arange(n) / sr
    glide = np.clip(t / 0.045, 0, 1)
    f = f_from * (f_to / f_from) ** (glide * glide * (3 - 2 * glide))
    f = f * 2 ** (vibrato / 12 * np.sin(2 * np.pi * 5.6 * t) * np.clip((t - 0.12) / 0.15, 0, 1))
    ph = 2 * np.pi * np.cumsum(f) / sr
    out = np.zeros(n)
    for k in range(1, 22):
        fk = k * f
        if fk.min() > 9000:
            break
        formants = np.exp(-0.5 * ((fk - 720) / 170) ** 2) + 0.7 * np.exp(-0.5 * ((fk - 1240) / 210) ** 2) \
            + 0.25 * np.exp(-0.5 * ((fk - 2650) / 320) ** 2)
        out += (0.16 + formants) / k ** 0.6 * np.sin(k * ph) * (fk < 9000)
    env = np.clip(t / 0.025, 0, 1) * np.clip((dur - t) / 0.04, 0, 1)
    return gain * out * env / 2.6, f


def _pad(sr: int, n: int, root: float, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    """A slow, detuned minor-seventh chord; left and right are detuned differently so it is wide."""
    from scipy.signal import butter, sosfilt
    t = np.arange(n) / sr
    left = np.zeros(n)
    right = np.zeros(n)
    for st in (0, 3, 7, 10):
        f = root * 2 ** (st / 12)
        for det, tgt in ((-0.06, left), (0.07, right)):
            fd = f * 2 ** (det / 12)
            tgt += _saw(2 * np.pi * fd * t + rng.uniform(0, 6.28), fd, sr, 14)
    sos = butter(2, 1500, btype="low", fs=sr, output="sos")
    return sosfilt(sos, left) / 4, sosfilt(sos, right) / 4


def _riser(sr: int, n: int, rng: np.random.Generator) -> np.ndarray:
    """Noise through a band-pass that sweeps upwards, plus a rising tone, both getting louder."""
    t = np.arange(n) / sr
    u = t / (n / sr)
    centre = 400.0 * (11000.0 / 400.0) ** u
    noise = rng.standard_normal(n)
    # a swept band-pass, as a state-variable filter evaluated sample by sample in blocks
    out = np.zeros(n)
    low = band = 0.0
    q = 0.22
    fcoef = 2 * np.sin(np.pi * np.minimum(centre, sr / 6.5) / sr)
    for i in range(n):
        low += fcoef[i] * band
        high = noise[i] - low - q * band
        band += fcoef[i] * high
        out[i] = band
    tone_f = 180.0 * (3400.0 / 180.0) ** u
    tone = np.sin(2 * np.pi * np.cumsum(tone_f) / sr)
    return (0.30 * out + 0.42 * tone) * (0.05 + 0.95 * u ** 1.8)


def _pan(mono: np.ndarray, pos: float) -> tuple[np.ndarray, np.ndarray]:
    """Constant-power pan, pos in -1 (left) .. +1 (right)."""
    a = (pos + 1) * np.pi / 4
    return mono * np.cos(a), mono * np.sin(a)


# ---------------------------------------------------------------------------------------- arrangement
def make_test_track(bars: int = 32, bpm: float = 120.0, sr: int = SR, seed: int = 7) -> TestTrack:
    """Build the track. `bars` must be a multiple of 8: intro 1/8, verse 2/8, breakdown 1/8,
    build-up 1/8, drop 2/8, outro 1/8, so the drop always starts at 62.5 % of the way through."""
    if bars < 8 or bars % 8:
        raise ValueError("bars must be a positive multiple of 8")
    rng = np.random.default_rng(seed)
    beat = 60.0 / bpm
    bar = 4 * beat
    u = bars // 8
    n = int(round(bars * bar * sr))
    plan = [("intro", u), ("verse", 2 * u), ("breakdown", u), ("build_up", u), ("drop", 2 * u), ("outro", u)]
    sections, b0 = [], 0
    for label, length in plan:
        sections.append({"start": b0 * bar, "end": (b0 + length) * bar, "label": label, "bar0": b0, "bars": length})
        b0 += length
    sec = {s["label"]: s for s in sections}

    names = ("kick", "snare", "hihat", "bass", "lead", "pad", "riser", "metallic", "sub", "noise", "stab")
    L = {k: np.zeros(n) for k in names}
    R = {k: np.zeros(n) for k in names}
    events: list[dict] = []
    f0 = np.zeros(n)

    def put(name: str, t: float, mono: np.ndarray, pan: float = 0.0, kind: str | None = None, **extra) -> None:
        i = int(round(t * sr))
        if i >= n:
            return
        m = mono[: n - i]
        l, r = _pan(m, pan)
        L[name][i:i + len(m)] += l
        R[name][i:i + len(m)] += r
        if kind:
            events.append({"t": round(t, 6), "kind": kind, **extra})

    root = 110.0                                            # A2
    scale = [root * 2 ** ((12 * o + s) / 12) for o in (0, 1, 2, 3) for s in A_MINOR_PENTATONIC]

    # --- drums ---------------------------------------------------------------------------------
    for s in sections:
        for b in range(s["bars"]):
            t0 = s["start"] + b * bar
            lab = s["label"]
            if lab == "intro":
                for q in range(4):
                    put("hihat", t0 + q * beat, _hat(sr, rng, 0.35), 0.3, "hihat")
            elif lab == "verse":
                for q in (0, 2):
                    put("kick", t0 + q * beat, _kick(sr, 0.9), 0, "kick")
                if b % 2:
                    put("kick", t0 + 2.75 * beat, _kick(sr, 0.6), 0, "kick")
                for q in (1, 3):
                    put("snare", t0 + q * beat, _snare(sr, rng, 0.8), 0.05, "snare")
                for e in range(8):
                    put("hihat", t0 + e * beat / 2, _hat(sr, rng, 0.55 if e % 2 == 0 else 0.35), 0.3, "hihat")
            elif lab == "breakdown":
                for q in (0, 2):
                    put("hihat", t0 + q * beat, _hat(sr, rng, 0.28, 0.05), -0.25, "hihat")
            elif lab == "build_up":
                frac = b / max(1, s["bars"])                # the roll doubles in speed as the section goes
                div = 1 if frac < 0.34 else 2 if frac < 0.67 else 4
                for q in range(4):
                    put("kick", t0 + q * beat, _kick(sr, 0.75), 0, "kick")
                    for d in range(div):
                        tt = t0 + (q + d / div) * beat
                        if tt < s["end"] - beat / 2 - 1e-9:  # a half-beat of air before the drop
                            g = 0.35 + 0.5 * (tt - s["start"]) / (s["end"] - s["start"])
                            put("snare", tt, _snare(sr, rng, g), 0.05, "snare")
            elif lab == "drop":
                for q in range(4):
                    put("kick", t0 + q * beat, _kick(sr, 1.0), 0, "kick")
                for q in (1, 3):
                    put("snare", t0 + q * beat, _snare(sr, rng, 1.0), 0.05, "snare")
                for e in range(16):
                    put("hihat", t0 + e * beat / 4, _hat(sr, rng, 0.6 if e % 4 == 0 else 0.3 if e % 2 else 0.45), 0.3, "hihat")
            elif lab == "outro":
                put("kick", t0, _kick(sr, 0.7 * (1 - b / s["bars"])), 0, "kick")
                for q in range(4):
                    put("hihat", t0 + q * beat, _hat(sr, rng, 0.3 * (1 - b / s["bars"])), 0.3, "hihat")

    # --- bass: eighth notes, root with an octave lift in the drop ----------------------------------
    prog = (0, 0, 3, 5)                                     # scale degrees per bar: A A C D
    for lab, gain in (("verse", 0.8), ("drop", 1.0)):
        s = sec[lab]
        for b in range(s["bars"]):
            f = 55.0 * 2 ** (prog[b % 4] / 12)
            for e in range(8):
                fo = f * (2 if (lab == "drop" and e % 4 == 3) else 1)
                put("bass", s["start"] + b * bar + e * beat / 2, _bass_note(sr, fo, beat / 2 * 0.92, gain), 0, "bass", f=fo)

    # --- lead: phrases with rests; the drop sings an octave above the verse ------------------------
    def phrase(t0: float, degrees, lengths, base_index: int, gain: float, vib: float = 0.3) -> None:
        t, prev = t0, None
        for d, ln in zip(degrees, lengths):
            if d is None:
                t += ln * beat
                prev = None
                continue
            f = scale[base_index + d]
            dur = ln * beat * 0.94
            y, fi = _lead_note(sr, prev or f, f, dur, gain, vib)
            i = int(round(t * sr))
            m = min(len(y), n - i)
            if m > 0:
                L["lead"][i:i + m] += y[:m] * 0.7071
                R["lead"][i:i + m] += y[:m] * 0.7071
                f0[i:i + m] = fi[:m]
                events.append({"t": round(t, 6), "kind": "lead", "f": float(f), "dur": dur})
            prev = f
            t += ln * beat

    verse_a = ([0, 2, 3, 2, None, 4, 3, 2], [1, 1, 1, 0.5, 0.5, 1.5, 1, 1.5])     # 8 beats = 2 bars
    verse_b = ([3, 4, 6, 4, None, 3, 2, 0], [1, 0.5, 1.5, 1, 0.5, 1, 1, 1.5])
    slow = ([2, None, 4, 3, None], [3, 1, 2.5, 1, 0.5])                           # breakdown, long notes
    intro = sec["intro"]
    phrase(intro["start"] + intro["bars"] * bar / 2, [0, None, 2], [2, 0.5, 1.5], 5, 0.45, 0.2)
    for i in range(0, sec["verse"]["bars"], 2):
        phrase(sec["verse"]["start"] + i * bar, *(verse_a if (i // 2) % 2 == 0 else verse_b), 5, 0.8)
    for i in range(0, sec["breakdown"]["bars"], 2):
        phrase(sec["breakdown"]["start"] + i * bar, *slow, 5, 0.7, 0.45)
    for i in range(0, sec["drop"]["bars"], 2):
        phrase(sec["drop"]["start"] + i * bar, *(verse_b if (i // 2) % 2 == 0 else verse_a), 10, 0.9)

    # --- pad: everywhere but the drop's first half, swelling in the breakdown -----------------------
    for lab, gain in (("intro", 0.7), ("verse", 0.3), ("breakdown", 1.0), ("build_up", 0.6), ("drop", 0.35), ("outro", 0.8)):
        s = sec[lab]
        i0, i1 = int(round(s["start"] * sr)), int(round(s["end"] * sr))
        l, r = _pad(sr, i1 - i0, 220.0, rng)
        t = np.arange(i1 - i0) / sr
        edge = np.clip(t / 0.6, 0, 1) * np.clip((t[-1] - t) / 0.5, 0, 1)
        if lab == "outro":
            edge = edge * (1 - t / t[-1]) ** 1.5
        L["pad"][i0:i1] += gain * l * edge
        R["pad"][i0:i1] += gain * r * edge
        events.append({"t": round(s["start"], 6), "kind": "pad", "dur": s["end"] - s["start"]})

    # --- riser across the build-up, ending on the drop ---------------------------------------------
    s = sec["build_up"]
    i0, i1 = int(round(s["start"] * sr)), int(round(s["end"] * sr))
    rz = _riser(sr, i1 - i0, rng)
    L["riser"][i0:i1] += rz * 0.8
    R["riser"][i0:i1] += np.roll(rz, 37) * 0.8             # a few samples of delay widen it
    events.append({"t": round(s["start"], 6), "kind": "riser", "dur": s["end"] - s["start"]})

    # --- sample hits -------------------------------------------------------------------------------
    drop = sec["drop"]
    put("sub", drop["start"], _sub_boom(sr, 1.0), 0, "sub_boom")
    put("sub", drop["start"] + drop["bars"] / 2 * bar, _sub_boom(sr, 0.9), 0, "sub_boom")
    put("sub", sec["breakdown"]["start"], _sub_boom(sr, 0.75), 0, "sub_boom")
    k = 0
    for lab, every, gain in (("verse", 2, 0.7), ("drop", 1, 1.0), ("outro", 4, 0.8)):
        s = sec[lab]
        for b in range(0, s["bars"], every):
            # off the grid on purpose (beat 2.5), so the hit is not buried under a kick and snare
            put("metallic", s["start"] + b * bar + 1.5 * beat, _metallic(sr, (1150, 1480, 930)[k % 3], gain), (-0.5, 0.5)[k % 2], "metallic")
            k += 1
    bd = sec["breakdown"]
    for frac in (0.375, 0.875):
        put("noise", bd["start"] + frac * (bd["end"] - bd["start"]), _noise_burst(sr, rng, 0.9), 0.0, "noise_burst")
    for b in range(drop["bars"]):
        for q in (0.5, 2.5):
            put("stab", drop["start"] + b * bar + q * beat, _stab(sr, 220.0 * 2 ** (prog[b % 4] / 12), 0.9), -0.2, "stab")

    # --- mix ---------------------------------------------------------------------------------------
    gains = {"kick": 0.95, "snare": 0.5, "hihat": 0.2, "bass": 0.42, "lead": 0.36, "pad": 0.2, "riser": 0.55,
             "metallic": 0.5, "sub": 0.9, "noise": 0.5, "stab": 0.36}
    left = sum(gains[k] * L[k] for k in names)
    right = sum(gains[k] * R[k] for k in names)
    fade = np.ones(n)
    tail = int(0.4 * sr)
    fade[-tail:] = np.linspace(1, 0, tail) ** 2
    audio = np.stack([left * fade, right * fade])
    scale_ = 0.89 / max(1e-9, float(np.abs(audio).max()))
    audio = (audio * scale_).astype(np.float32)
    layers = {k: ((L[k] + R[k]) * 0.5 * gains[k] * scale_ * fade).astype(np.float32) for k in names}

    step = sr // 100
    events.sort(key=lambda e: (e["t"], e["kind"]))
    return TestTrack(sr=sr, audio=audio, layers=layers, events=events,
                     sections=[{k: s[k] for k in ("start", "end", "label")} for s in sections], bpm=bpm,
                     f0_times=np.arange(0, n, step) / sr, f0_hz=f0[::step].copy(), climax=drop["start"],
                     meta={"bars": bars, "seed": seed, "beat": beat, "bar": bar})


def write_audio(path: str | Path, track: TestTrack, subtype: str | None = None) -> Path:
    """Write the track with libsndfile; the container follows the file extension (.wav, .flac, .ogg, .mp3)."""
    import soundfile as sf
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), track.audio.T, track.sr, subtype=subtype or ("PCM_16" if path.suffix.lower() in (".wav", ".flac") else None))
    return path


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Write the synthetic multi-layer test track.")
    ap.add_argument("--out", default="demo_track.wav")
    ap.add_argument("--bars", type=int, default=32, help="length in bars, a multiple of 8 (default 32 = 64 s at 120 BPM)")
    ap.add_argument("--bpm", type=float, default=120.0)
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args(argv)
    tr = make_test_track(a.bars, a.bpm, seed=a.seed)
    p = write_audio(a.out, tr)
    print(f"wrote {p}: {tr.duration:.2f} s, {a.bpm:g} BPM, drop at {tr.climax:.2f} s, {len(tr.events)} annotated sounds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
