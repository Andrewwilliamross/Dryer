"""Semantic tagging: what kind of sound is this, and when.

Two outputs, for two uses:

    novelty_events   the moments that stand out, each with a time, an intensity, a label, a confidence and
                     the band it lives in, for discrete actions (sparks, ejections, fault callouts, cuts)
    tag_curves       a 0..1 activation envelope per sound category across the whole track, for
                     continuous modulation ("how metallic is it right now")

Three backends share one vocabulary (`LABELS`, grouped into `CATEGORIES`):

    spectral   always available, no weights, deterministic. Classifies each event from what it adds to the
               spectrum (band ratios, centroid, tonality, attack sharpness, decay) and builds the curves
               from band energies, harmonic/percussive separation and trend detectors.
    panns      AudioSet tagger (Cnn14) on sliding windows, its 527 classes mapped onto the vocabulary.
    clap       zero-shot audio-text model on sliding windows, one text prompt set per label.

A neural backend refines the spectral result rather than replacing it: a two-second window cannot tell a
kick from the hi-hat beside it, but it can tell singing from a synth. If the requested backend cannot be
used, the spectral one is, and the reason is reported.
"""
from __future__ import annotations

import importlib.util
import logging
import math
import os
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import dsp
from .serializer import shape_envelope, unit

log = logging.getLogger(__name__)

LABELS = ("kick", "snare", "hihat", "sub_boom", "impact", "metallic_transient", "noisy_burst", "synth_stab",
          "harmonic_pad", "high_riser", "vocal_chop", "transient")
LABEL_CATEGORY = {
    "kick": "percussive", "snare": "percussive", "hihat": "percussive", "impact": "percussive", "transient": "percussive",
    "sub_boom": "sub", "metallic_transient": "metallic", "noisy_burst": "noise",
    "synth_stab": "harmonic", "harmonic_pad": "harmonic", "high_riser": "riser", "vocal_chop": "vocal",
}
CATEGORIES = ("percussive", "harmonic", "vocal", "metallic", "riser", "sub", "noise")
BAND_EDGES = {"sub": (20.0, 120.0), "low_mid": (120.0, 500.0), "mid": (500.0, 2500.0), "high": (2500.0, 6000.0),
              "air": (6000.0, 20000.0)}
BAND_NAMES = tuple(BAND_EDGES)
BACKENDS = ("auto", "panns", "clap", "spectral")

N_FFT = 2048
HOP = 512
EVENTS_PER_MINUTE = 40           # default ceiling on how many events are kept
TOP_CATEGORIES = 8               # default ceiling on how many tag curves are kept (there are seven categories)
EVENT_MIN_GAP = 0.08             # s, events closer than this are one event
HABITUATION_WINDOW = 4.0         # s, a sound heard this recently is less of an event
CLAP_MODEL = "laion/clap-htsat-unfused"
PANNS_DIR = Path.home() / "panns_data"
PANNS_CHECKPOINT = PANNS_DIR / "Cnn14_mAP=0.431.pth"
PANNS_LABELS = PANNS_DIR / "class_labels_indices.csv"
PANNS_CHECKPOINT_URL = "https://zenodo.org/record/3987831/files/Cnn14_mAP%3D0.431.pth?download=1"
PANNS_LABELS_URL = "https://storage.googleapis.com/us_audioset/youtube_corpus/v1/csv/class_labels_indices.csv"
WINDOW_S = 2.0                   # sliding window of the neural taggers
WINDOW_HOP_S = 1.0


@dataclass
class TagResult:
    backend: str                              # the backend that produced the labels: panns, clap or spectral
    requested: str
    fallback_reason: str | None
    events: list[dict]
    curves: dict[str, np.ndarray]             # category -> activation, most active first
    detail: dict = field(default_factory=dict)


@dataclass
class Spectral:
    """Frame-level description of one signal (frame j is centred on j / rate seconds)."""
    rate: float
    power: np.ndarray                         # (bins, frames) float32
    freqs: np.ndarray
    bands: np.ndarray                         # (5, frames) power per band, in BAND_NAMES order
    total: np.ndarray                         # (frames,) total power
    centroid: np.ndarray                      # Hz
    flatness: np.ndarray                      # 0..1, 100 Hz - 16 kHz
    hf_flatness: np.ndarray                   # 0..1, above 2.5 kHz
    harmonic: np.ndarray                      # (frames,) power in the harmonic part
    percussive: np.ndarray                    # (frames,) power in the percussive part
    ref: float                                # 98th-percentile total power of the non-silent frames
    envelope: np.ndarray                      # rectified signal at 2.5 ms resolution, for attack times
    envelope_rate: float

    @property
    def frames(self) -> int:
        return self.power.shape[1]


# ------------------------------------------------------------------------------------------- analysis
def _band_slices(freqs: np.ndarray) -> list[slice]:
    out = []
    for lo, hi in BAND_EDGES.values():
        a, b = int(np.searchsorted(freqs, lo)), int(np.searchsorted(freqs, hi))
        out.append(slice(a, max(b, a + 1)))
    return out


def _flatness(power: np.ndarray) -> np.ndarray:
    """Geometric over arithmetic mean along the frequency axis."""
    p = np.maximum(power, 1e-12)
    return np.exp(np.mean(np.log(p), axis=0)) / np.mean(p, axis=0)


def analyse(y: np.ndarray, sr: int, full: bool = True) -> Spectral:
    """Short-time spectrum of `y` and the frame-level quantities every rule below reads.
    `full=False` skips the flatness and harmonic/percussive measures, which only the curves need."""
    import librosa
    y = np.asarray(y, dtype=np.float32)
    if len(y) < N_FFT:
        y = np.pad(y, (0, N_FFT - len(y)))
    S = np.abs(librosa.stft(y, n_fft=N_FFT, hop_length=HOP))
    power = (S * S).astype(np.float32)
    freqs = librosa.fft_frequencies(sr=sr, n_fft=N_FFT)
    slices = _band_slices(freqs)
    bands = np.stack([power[s].sum(axis=0) for s in slices]).astype(np.float64)
    total = power.sum(axis=0).astype(np.float64)
    centroid = (freqs[:, None] * power).sum(axis=0) / np.maximum(total, 1e-12)
    a, b, c = (int(np.searchsorted(freqs, f)) for f in (100.0, 16000.0, 2500.0))
    ref = dsp.percentile_active(total, 98.0)
    env, env_rate = dsp.fine_envelope(y, sr, max(1, int(round(sr / 400.0))), 120.0)
    zeros = np.zeros(power.shape[1])
    if full:
        # harmonic / percussive energy from a mel-reduced spectrogram: cheap, and only the split is needed
        mel = librosa.feature.melspectrogram(S=power, sr=sr, n_mels=96, fmax=sr / 2)
        harm, perc = librosa.decompose.hpss(np.sqrt(mel), kernel_size=(17, 13))
        harmonic, percussive = (harm * harm).sum(axis=0).astype(np.float64), (perc * perc).sum(axis=0).astype(np.float64)
        flat, hf_flat = _flatness(power[a:b]), _flatness(power[c:b])
    else:
        harmonic, percussive, flat, hf_flat = zeros, zeros, zeros, zeros
    return Spectral(rate=sr / HOP, power=power, freqs=freqs, bands=bands, total=total, centroid=centroid,
                    flatness=flat, hf_flatness=hf_flat, harmonic=harmonic, percussive=percussive,
                    ref=ref, envelope=env, envelope_rate=env_rate)


def _tonality(added: np.ndarray, freqs: np.ndarray, lo: float = 150.0, hi: float = 16000.0) -> float:
    """How much of a spectrum is narrow peaks rather than broadband fill, 0..1.

    The spectrum is cut into third-octave bands; in each, the peak is compared with the mean. Partials
    stand far above their band's mean, noise does not. Bands are weighted by the energy they hold.
    """
    edges = lo * 2.0 ** (np.arange(0, int(math.log2(hi / lo) * 3) + 1) / 3.0)
    idx = np.searchsorted(freqs, edges)
    score = weight = 0.0
    for a, b in zip(idx[:-1], idx[1:]):
        if b - a < 4:
            continue
        seg = added[a:b]
        s = float(seg.sum())
        if s <= 0:
            continue
        crest = float(seg.max()) / (s / (b - a))
        score += s * float(np.clip((crest - 2.5) / 6.0, 0.0, 1.0))
        weight += s
    return score / weight if weight > 0 else 0.0


def _stability(sp: Spectral, j0: int, before: np.ndarray) -> float:
    """Harmonicity as persistence: do the spectral peaks a sound adds stay in the same place?

    Two frames 46 ms apart (they share no samples) are compared after the pre-onset spectrum is taken
    away and each is divided by its own smoothed outline, which leaves only the fine structure. Partials
    are still there in the second frame, so the two correlate; noise has moved on, so they do not.
    Returns the correlation, 0..1.
    """
    a, b = min(sp.frames - 1, j0 + 2), min(sp.frames - 1, j0 + 6)
    if b <= a:
        return 0.0
    lo, hi = int(np.searchsorted(sp.freqs, 150.0)), int(np.searchsorted(sp.freqs, 8000.0))
    kernel = np.ones(15) / 15.0
    fine = []
    for j in (a, b):
        added = np.maximum(sp.power[lo:hi, j].astype(np.float64) - before[lo:hi], 0.0)
        if float(added.sum()) <= 0:
            return 0.0
        logp = np.log(added + 1e-3 * float(added.max()))
        fine.append(logp - np.convolve(np.pad(logp, 7, mode="edge"), kernel, mode="valid"))
    den = float(np.linalg.norm(fine[0]) * np.linalg.norm(fine[1]))
    return float(np.clip(np.dot(fine[0], fine[1]) / den, 0.0, 1.0)) if den > 0 else 0.0


def describe_event(sp: Spectral, t: float) -> dict:
    """What a sound starting at `t` adds to the spectrum, measured against the 100 ms before it.

    Everything is differential, so a hit is described by itself and not by whatever else is playing:
    `bands` (share of the added energy per band), `centroid` (Hz), `tonality` (0 fill .. 1 narrow peaks),
    `stability` (harmonicity: 0 noise .. 1 partials that hold still), `spread` (share of the spectrum that
    is filled), `sharpness` (0 slow .. 1 instant attack), `decay` (seconds until the added energy is down
    10 dB), `level` (added energy against the track's loud level).
    """
    j0 = int(np.clip(round(t * sp.rate), 0, sp.frames - 1))
    pre = slice(max(0, j0 - 12), max(1, j0 - 2))
    body = slice(j0, min(sp.frames, j0 + 20))
    before = sp.power[:, pre].mean(axis=1) if j0 >= 3 else np.zeros(sp.power.shape[0], dtype=np.float32)
    added = np.maximum(sp.power[:, body].mean(axis=1) - before, 0.0).astype(np.float64)
    total = float(added.sum())
    slices = _band_slices(sp.freqs)
    if total <= 0:
        return {"bands": np.full(5, 0.2), "centroid": 0.0, "tonality": 0.0, "stability": 0.0, "spread": 0.0,
                "sharpness": 0.0, "decay": 0.0, "level": 0.0, "top_band": 2}
    share = np.array([added[s].sum() for s in slices]) / total
    top = int(np.argmax(share))
    centroid = float((sp.freqs * added).sum() / total)
    a, b = int(np.searchsorted(sp.freqs, 100.0)), int(np.searchsorted(sp.freqs, 16000.0))
    seg = added[a:b]
    spread = float(seg.sum() ** 2 / (np.sum(seg * seg) * len(seg) + 1e-30))
    # decay, in the band that carries the sound, so that other instruments do not hold it up
    span = slice(j0, min(sp.frames, j0 + int(1.5 * sp.rate)))
    env = np.maximum(sp.power[slices[top], span].sum(axis=0) - float(before[slices[top]].sum()), 0.0)
    peak_i = int(np.argmax(env[:8])) if len(env) else 0
    peak = float(env[peak_i]) if len(env) else 0.0
    below = np.flatnonzero(env[peak_i:] < 0.1 * peak)
    decay = (float(below[0]) if len(below) else float(len(env) - peak_i)) / sp.rate if peak > 0 else 0.0
    # attack time from the fine envelope: 10 % to 90 % of the rise around t
    e, r = sp.envelope, sp.envelope_rate
    i = int(np.clip(round(t * r), 0, len(e) - 1))
    lo_i, hi_i = max(0, i - int(0.04 * r)), min(len(e), i + int(0.10 * r) + 1)
    i_min = lo_i + int(np.argmin(e[lo_i:i + 1]))
    i_max = i + int(np.argmax(e[i:hi_i])) if hi_i > i else i
    rise = e[i_max] - e[i_min]
    if rise > 0 and i_max > i_min:
        ramp = e[i_min:i_max + 1]
        t10 = int(np.argmax(ramp >= e[i_min] + 0.1 * rise))
        t90 = int(np.argmax(ramp >= e[i_min] + 0.9 * rise))
        attack = max(t90 - t10, 0) / r
    else:
        attack = 0.1
    return {"bands": share, "centroid": centroid, "tonality": _tonality(added, sp.freqs),
            "stability": _stability(sp, j0, before.astype(np.float64)), "spread": spread,
            "sharpness": float(np.clip(1.0 - (attack - 0.006) / 0.05, 0.0, 1.0)), "decay": decay,
            "level": float(np.clip(math.sqrt(total / max(sp.ref, 1e-30)), 0.0, 4.0)), "top_band": top}


# ---------------------------------------------------------------------------------------- label rules
# Which labels an event may take, by the stem its onset was found in. "mix" is used when there are no stems.
FAMILY_LABELS = {
    "drums": ("kick", "snare", "hihat", "sub_boom", "metallic_transient", "noisy_burst", "impact", "transient"),
    "sample": ("metallic_transient", "noisy_burst", "synth_stab", "harmonic_pad", "sub_boom", "impact", "transient"),
    "bass": ("sub_boom", "transient"),
    "vocals": ("vocal_chop",),
    "mix": tuple(l for l in LABELS if l not in ("vocal_chop", "high_riser")),
}


def _up(x: float, a: float, b: float) -> float:
    return float(np.clip((x - a) / (b - a), 0.0, 1.0))


def _down(x: float, a: float, b: float) -> float:
    return 1.0 - _up(x, a, b)


def bell_score(d: dict) -> float:
    """Struck metal with clear partials (a bell, a clang): narrow peaks that hold still, a sharp attack,
    bright, and it rings."""
    return (_up(d["tonality"], 0.40, 0.55) * _up(d["stability"], 0.35, 0.60) * _up(d["sharpness"], 0.40, 0.70)
            * _up(d["centroid"], 1200.0, 1800.0) * _up(d["decay"], 0.03, 0.09))


def score_labels(d: dict, family: str = "mix") -> np.ndarray:
    """Heuristic membership of an event in each label, 0..1, from its descriptor (see `describe_event`).

    Each rule is a product of soft thresholds on the band shares, centroid, harmonicity (stability and
    tonality), spread, attack sharpness and decay time. `family` restricts the candidates to what the
    source stem can contain.
    """
    sub, lm, mid, hi, air = (float(x) for x in d["bands"])
    bright = hi + air
    cen, spread, sharp, dec, level = d["centroid"], d["spread"], d["sharpness"], d["decay"], d["level"]
    harmonic = _up(d["stability"], 0.40, 0.65)               # the added partials hold still: a note, not noise
    s = dict.fromkeys(LABELS, 0.0)
    s["kick"] = _up(sub + 0.6 * lm, 0.35, 0.60) * _down(dec, 0.20, 0.35) * _down(bright, 0.30, 0.60)
    s["sub_boom"] = _up(sub, 0.50, 0.75) * _up(dec, 0.20, 0.30) * _down(cen, 150.0, 400.0)
    s["snare"] = _up(lm + mid + hi, 0.45, 0.70) * _down(sub, 0.20, 0.45) * _down(dec, 0.30, 0.60) * _up(sharp, 0.20, 0.50)
    if family != "drums":                                    # outside the drum stem a set of steady partials is a note, not a snare
        s["snare"] *= 1.0 - harmonic
    s["hihat"] = _up(bright, 0.50, 0.75) * _down(dec, 0.10, 0.20)
    cymbal = _up(bright, 0.45, 0.70) * _up(dec, 0.12, 0.25)                                    # bright and ringing
    s["metallic_transient"] = max(cymbal, bell_score(d))
    s["noisy_burst"] = _up(spread, 0.15, 0.35) * (1.0 - harmonic) * _up(dec, 0.08, 0.20)
    s["synth_stab"] = (harmonic * _up(lm + mid, 0.45, 0.70) * _up(sharp, 0.30, 0.60)
                       * _down(dec, 0.25, 0.50) * _down(spread, 0.10, 0.25) * _down(cen, 1200.0, 1800.0))
    s["harmonic_pad"] = harmonic * _down(sharp, 0.20, 0.50) * _up(dec, 0.40, 0.80)
    s["impact"] = _up(level, 0.60, 1.00) * _up(2.0 * min(sub + lm, mid + bright), 0.30, 0.60)
    s["vocal_chop"] = 1.0 if family == "vocals" else 0.0
    s["transient"] = 0.15                                    # so that something always answers
    allowed = FAMILY_LABELS.get(family, FAMILY_LABELS["mix"])
    return np.array([s[l] if l in allowed else 0.0 for l in LABELS])


def classify_sound(y: np.ndarray, sr: int, t: float | None = None, family: str = "mix") -> dict:
    """Label one sound with the spectral rules alone: {"label", "confidence", "band", "scores"}.
    `t` is where it starts (default: the loudest rise in the clip)."""
    sp = analyse(y, sr)
    if t is None:
        from .features import detect_onsets
        on = detect_onsets(y, sr)
        t = float(on["times"][int(np.argmax(on["jumps"]))]) if len(on["times"]) else 0.0
    d = describe_event(sp, t)
    scores = score_labels(d, family)
    label, conf = _decide(scores)
    return {"label": label, "confidence": conf, "band": _band_name(d), "scores": dict(zip(LABELS, np.round(scores, 3).tolist())),
            "descriptor": {k: (v.tolist() if isinstance(v, np.ndarray) else v) for k, v in d.items()}}


def _decide(scores: np.ndarray) -> tuple[str, float]:
    """Winning label, and a confidence that is high when the winner is both strong and unrivalled."""
    order = np.argsort(scores)[::-1]
    top, second = float(scores[order[0]]), float(scores[order[1]]) if len(order) > 1 else 0.0
    if top <= 0:
        return "transient", 0.0
    return LABELS[int(order[0])], round(float(np.clip(top * (0.5 + 0.5 * (top - second) / top), 0.0, 1.0)), 3)


def _band_name(d: dict) -> str:
    share = np.asarray(d["bands"], dtype=np.float64)
    return BAND_NAMES[int(np.argmax(share))] if float(share.max()) >= 0.40 else "full"


# ---------------------------------------------------------------------------------------- risers
def _rolling_fit(y: np.ndarray, n: int) -> tuple[np.ndarray, np.ndarray]:
    """Slope (per sample) and r^2 of the least-squares line through each centred window of `n` samples."""
    n = max(3, int(n) | 1)
    x = np.arange(n) - (n - 1) / 2.0
    sxx = float(np.sum(x * x))
    pad = n // 2
    yp = np.pad(np.asarray(y, dtype=np.float64), pad, mode="edge")
    ones = np.ones(n)
    mean = np.convolve(yp, ones / n, mode="valid")
    slope = np.convolve(yp, x[::-1], mode="valid") / sxx
    var = np.maximum(np.convolve(yp * yp, ones, mode="valid") - n * mean * mean, 1e-12)
    return slope, np.clip(slope * slope * sxx / var, 0.0, 1.0)


def riser_activation(sp: Spectral, step: float = 0.05) -> tuple[np.ndarray, float]:
    """How much the signal is in the middle of a riser, 0..1, at `1 / step` Hz.

    A riser gets brighter and louder at once, continuously, for seconds. For 2 s and 4 s windows the
    trend of the spectral centroid (octaves per second) and of the level (dB per second, of the whole
    signal or of what lies above 2 kHz, whichever climbs more convincingly) are fitted. The activation is
    high where both climb, both fits are clean lines, and the climb is there in every quarter of the
    window: instruments entering one after another also make a track brighter and louder, but in steps.
    """
    hop = max(1, int(round(step * sp.rate)))
    n = sp.frames // hop
    if n < 8:
        return np.zeros(max(n, 1)), sp.rate / hop
    rate = sp.rate / hop
    weight = sp.total[: n * hop].reshape(n, hop)
    tot = weight.mean(axis=1)
    cen = (sp.centroid[: n * hop].reshape(n, hop) * weight).sum(axis=1) / np.maximum(weight.sum(axis=1), 1e-12)
    hf = sp.power[int(np.searchsorted(sp.freqs, 2000.0)):].sum(axis=0).astype(np.float64)[: n * hop].reshape(n, hop).mean(axis=1)
    floor = max(sp.ref * 1e-4, 1e-12)                        # 40 dB under the loud level: a fade-in from nothing is not a 60 dB climb
    med = int(round(0.35 * rate))
    logc = dsp.median_filter(np.log2(np.maximum(cen, 50.0)), med)
    levels = [dsp.median_filter(10.0 * np.log10(np.maximum(x, floor)), med) for x in (hf, tot)]
    present = np.clip((10.0 * np.log10(np.maximum(tot, 1e-30) / max(sp.ref, 1e-30)) + 45.0) / 15.0, 0.0, 1.0)

    def climb(series: np.ndarray, w: int, per_second: float, r2_from: float, r2_span: float) -> np.ndarray:
        """0..1: rising by `per_second` or more, as a clean line, in every quarter of the window."""
        slope, r2 = _rolling_fit(series, w)
        part, _ = _rolling_fit(series, max(3, w // 4))
        least = np.full(len(series), np.inf)
        for shift in (-3 * w // 8, -w // 8, w // 8, 3 * w // 8):
            idx = np.clip(np.arange(len(series)) + shift, 0, len(series) - 1)
            least = np.minimum(least, part[idx])
        throughout = np.clip(least / np.maximum(0.5 * slope, 1e-9), 0.0, 1.0)
        return np.clip(slope * rate / per_second, 0.0, 1.0) * np.clip((r2 - r2_from) / r2_span, 0.0, 1.0) * throughout

    out = np.zeros(n)
    for seconds in (2.0, 4.0):
        w = int(round(seconds * rate))
        if n < w:
            continue
        brighter = climb(logc, w, 0.2, 0.60, 0.25)           # a fifth of an octave per second
        louder = np.maximum(climb(levels[0], w, 2.0, 0.50, 0.30), climb(levels[1], w, 2.0, 0.50, 0.30))   # 2 dB per second
        out = np.maximum(out, np.sqrt(brighter * louder))
    return dsp.smooth(out * present, int(round(0.4 * rate))), rate


# ------------------------------------------------------------------------------------- category curves
# Least level (as amplitude, against the track's loud level) at which a category counts as present.
# Below it the curve is left out: stretching a noise floor to full scale would invent a sound.
PRESENCE = {"percussive": 0.05, "harmonic": 0.05, "sub": 0.06, "noise": 0.04}


def _present_and_scaled(raw: np.ndarray, threshold: float) -> np.ndarray | None:
    level = dsp.percentile_active(raw, 98.0)
    if level < threshold:
        return None
    return np.clip(raw / level, 0.0, 1.0)


def spectral_category_curves(sp: Spectral, fps: float, num_frames: int, riser_source: Spectral | None = None,
                             context: dict | None = None) -> dict[str, np.ndarray]:
    """Frame-rate activation of each sound category, from the spectrum alone (plus the vocal stem's curve
    and voicing when `context` carries them). Categories that are not in the track are not returned."""
    context = context or {}
    ref = max(sp.ref, 1e-30)
    split = np.maximum(sp.harmonic + sp.percussive, 1e-30)
    amp = np.sqrt(sp.total / ref)                            # frame loudness, 1 at the track's loud level
    fine = {
        "percussive": amp * np.sqrt(sp.percussive / split),
        "harmonic": amp * np.sqrt(sp.harmonic / split) * np.sqrt(np.clip(1.0 - sp.bands[0] / np.maximum(sp.total, 1e-30), 0.0, 1.0)),
        "sub": dsp.smooth(np.sqrt(sp.bands[0] / ref), int(round(0.10 * sp.rate))),
        # broadband and featureless for at least a fifth of a second: sweeps, crashes, bursts (a snare is shorter)
        "noise": dsp.median_filter(amp * np.clip((sp.flatness - 0.02) / 0.18, 0.0, 1.0), int(round(0.20 * sp.rate))),
    }
    shaping = {"percussive": (0.0, 0.18), "harmonic": (0.03, 0.30), "sub": (0.01, 0.20), "noise": (0.01, 0.20)}
    out: dict[str, np.ndarray] = {}
    for name, raw in fine.items():
        scaled = _present_and_scaled(np.nan_to_num(raw), PRESENCE[name])
        if scaled is not None:
            out[name] = shape_envelope(dsp.aggregate(scaled, sp.rate, fps, num_frames, "max" if name == "percussive" else "mean"), fps, *shaping[name])

    src = riser_source or sp
    rise, rate = riser_activation(src)
    if rise.size and float(rise.max()) >= 0.30:
        out["riser"] = shape_envelope(np.clip(dsp.aggregate(rise, rate, fps, num_frames, "interp") / max(0.6, float(rise.max())), 0.0, 1.0), fps, 0.05, 0.25)

    vocals, voicing = context.get("vocals"), context.get("pitch_confidence")
    if vocals is not None and context.get("vocals_db", -120.0) > -35.0 and float(np.max(vocals)) > 0:
        gate = np.ones(num_frames) if voicing is None else np.clip(0.35 + 0.65 * dsp.smooth(np.asarray(voicing) > 0.05, int(round(0.4 * fps))) * 1.5, 0.0, 1.0)
        out["vocal"] = shape_envelope(np.asarray(vocals, dtype=np.float64) * gate, fps, 0.02, 0.25)
    return out


def rank_curves(curves: dict[str, np.ndarray], top_k: int, fps: float) -> dict[str, np.ndarray]:
    """The `top_k` most active categories, most active first. A category that is flat, or active for
    less than a second in the whole track, is not a category of this track and is dropped."""
    alive = {k: v for k, v in curves.items()
             if float(np.std(v)) >= 0.01 and float(np.sum(np.asarray(v) >= 0.3)) / fps >= 1.0}
    order = sorted(alive, key=lambda k: (-float(np.mean(alive[k])), k))
    return {k: unit(alive[k]) for k in order[: max(1, top_k)]}


# -------------------------------------------------------------------------------------------- events
FAMILY_OF_LAYER = {"kick": "drums", "snare": "drums", "hihat": "drums", "other_perc": "sample", "vocals": "vocals", "bass": "bass"}
FAMILY_WEIGHT = {"sample": 1.15, "drums": 1.0, "bass": 0.9, "vocals": 0.85, "mix": 0.7}


def _flux_at(novelty: np.ndarray, rate: float, t: float, ref: float) -> float:
    if novelty.size == 0 or ref <= 0:
        return 0.0
    a, b = int(max(0, (t - 0.03) * rate)), int(min(len(novelty), (t + 0.04) * rate + 1))
    return float(np.clip(novelty[a:b].max() / ref, 0.0, 1.0)) if b > a else 0.0


def collect_candidates(onsets: dict[str, dict[str, np.ndarray]], novelty: np.ndarray, novelty_rate: float,
                       duration: float) -> list[dict]:
    """Every onset found in a stem, plus the peaks of the mix's spectral flux that no stem onset
    explains, grouped so that sounds starting together are one candidate.

    Each candidate is {"t", "flux", "members"}: `members` lists the stems that hit, strongest first, as
    (family, strength, time); `flux` is the size of the change in the mix, 0..1.
    """
    ref = float(np.percentile(novelty[novelty > 0], 99.9)) if np.any(novelty > 0) else 0.0
    raw: list[tuple[float, str, float]] = []
    for layer, on in onsets.items():
        family = FAMILY_OF_LAYER.get(layer)
        if family is not None:
            raw += [(float(t), family, float(st)) for t, st in zip(on["times"], on["strengths"])]
    known = np.sort(np.array([t for t, _, _ in raw])) if raw else np.zeros(0)
    if novelty.size and ref > 0:
        for p in dsp.pick_peaks(novelty, novelty_rate, 0.10, 0.35 * ref):
            t = p / novelty_rate
            if len(known) == 0 or float(np.min(np.abs(known - t))) > 0.05:
                raw.append((float(t), "mix", float(np.clip(novelty[p] / ref, 0, 1))))
    raw = sorted(r for r in raw if 0.0 <= r[0] < duration)
    groups: list[list[tuple[float, str, float]]] = []
    for r in raw:
        if groups and r[0] - groups[-1][0][0] < EVENT_MIN_GAP:
            groups[-1].append(r)
        else:
            groups.append([r])
    out = []
    for g in groups:
        best: dict[str, tuple[float, float]] = {}
        for t, family, strength in g:                        # one entry per family: its strongest hit
            if family not in best or strength > best[family][1]:
                best[family] = (t, strength)
        members = sorted(((f, st, t) for f, (t, st) in best.items()), key=lambda m: -m[1] * FAMILY_WEIGHT[m[0]])
        t = members[0][2]
        out.append({"t": t, "members": members, "flux": max(_flux_at(novelty, novelty_rate, m[2], ref) for m in members)})
    return out


def label_candidates(cands: list[dict], spectra: dict[str, Spectral], neural: tuple[np.ndarray, np.ndarray] | None = None) -> list[dict]:
    """Give each candidate its intensity, label, confidence and band (and, for internal use, its decay)."""
    mix = spectra["mix"]
    i_impact, i_boom = LABELS.index("impact"), LABELS.index("sub_boom")
    out = []
    for c in cands:
        chosen = None
        for family, strength, t in c["members"]:
            sp = spectra.get(family, mix)
            d = describe_event(sp, t)
            scores = score_labels(d, family)
            # a bass note is only an event when it is a boom; otherwise the next stem in the group speaks
            if family == "bass" and scores[i_boom] < 0.3:
                continue
            chosen = (family, strength, t, sp, d, scores)
            break
        if chosen is None:
            continue
        family, strength, t, sp, d, scores = chosen
        dm = d if sp is mix else describe_event(mix, t)
        # A drum stem holds only the strike of a bell or a clang; the ring is in another stem. If the mix
        # shows a sharp hit with bright partials that the drum reading does not already explain, it is metal.
        if family == "drums":
            i_metal = LABELS.index("metallic_transient")
            scores[i_metal] = max(scores[i_metal], 0.9 * bell_score(dm))
        # several stems hitting together, loud and across the spectrum, is an impact whatever its parts are
        if sum(1 for _, st, _ in c["members"] if st >= 0.5) >= 2:
            scores[i_impact] = max(scores[i_impact], score_labels(dm, "mix")[i_impact])
        if neural is not None:
            times, probs = neural
            q = np.array([np.interp(t, times, probs[:, k]) for k in range(len(LABELS))])
            scores = scores * (0.35 + 0.65 * q / max(float(q.max()), 1e-9))
        label, conf = _decide(scores)
        out.append({"t": t, "intensity": float(np.clip(0.6 * c["flux"] + 0.4 * strength, 0.0, 1.0)), "label": label,
                    "confidence": conf, "band": _band_name(dm if family in ("vocals", "mix") else d), "decay": d["decay"]})
    return out


def select_events(events: list[dict], limit: int) -> list[dict]:
    """Keep the `limit` events that stand out most.

    Standing out is being strong and being unexpected: an event loses weight for every event with the
    same label in the 4 s before it, so the four-hundredth kick of a track is not an event but the first
    kick after a break is.
    """
    recent: dict[str, list[tuple[float, float]]] = {}
    scored = []
    for e in events:
        hist = [(t, i) for t, i in recent.get(e["label"], []) if e["t"] - t < HABITUATION_WINDOW]
        heard = sum(i for _, i in hist)
        score = e["intensity"] * (0.2 + 0.8 / (1.0 + 1.5 * heard))
        hist.append((e["t"], e["intensity"]))
        recent[e["label"]] = hist
        scored.append((score, e))
    keep = sorted(scored, key=lambda p: (-p[0], p[1]["t"]))[: max(0, limit)]
    return sorted((e for s, e in keep if s >= 0.10), key=lambda e: e["t"])


def sustained_events(curves: dict[str, np.ndarray], fps: float, mix: Spectral) -> list[dict]:
    """Events for sounds that have no sharp attack: the start of each riser, and each entrance of a
    sustained harmonic bed after a stretch without one."""
    out = []
    for name, label, on, off, min_len in (("riser", "high_riser", 0.45, 0.25, 1.0), ("harmonic", "harmonic_pad", 0.55, 0.20, 2.0)):
        c = curves.get(name)
        if c is None:
            continue
        active, start, quiet = False, 0, int(2.0 * fps)
        for i, v in enumerate(c):
            if not active and v >= on and (name == "riser" or (i >= quiet and float(c[i - quiet:i].max()) < on)):
                active, start = True, i
            elif active and v < off:
                active = False
                _push_sustained(out, c, start, i, fps, label, min_len, mix)
        if active:
            _push_sustained(out, c, start, len(c), fps, label, min_len, mix)
    return out


def _push_sustained(out: list[dict], c: np.ndarray, start: int, end: int, fps: float, label: str, min_len: float, mix: Spectral) -> None:
    if (end - start) / fps < min_len:
        return
    back = start                                             # the sound began where the curve left the floor
    while back > 0 and c[back - 1] > 0.08 and start - back < 6 * fps:
        back -= 1
    t = back / fps
    j = int(np.clip(round((t + 0.5 * (end / fps - t)) * mix.rate), 0, mix.frames - 1))
    share = mix.bands[:, j] / max(float(mix.bands[:, j].sum()), 1e-30)
    out.append({"t": t, "intensity": float(np.clip(c[start:end].max(), 0, 1)), "label": label,
                "confidence": round(float(np.clip(c[start:end].mean(), 0, 1)), 3),
                "band": BAND_NAMES[int(np.argmax(share))] if float(share.max()) >= 0.40 else "full"})


# ------------------------------------------------------------------------------------ neural backends
class TaggerUnavailable(RuntimeError):
    """A neural tagger cannot be used here (package or weights missing, no network, ...)."""


# Text prompts per label for the zero-shot model; the prompts of a label are averaged.
CLAP_PROMPTS = {
    "kick": ("a kick drum hit", "a bass drum"),
    "snare": ("a snare drum hit", "a hand clap"),
    "hihat": ("a hi-hat cymbal", "a shaker"),
    "sub_boom": ("a deep sub bass boom", "an 808 bass drop"),
    "impact": ("a cinematic impact hit", "an explosion"),
    "metallic_transient": ("a metallic clang", "a bell or a cymbal crash", "metal being struck"),
    "noisy_burst": ("a burst of white noise", "static noise"),
    "synth_stab": ("a synthesizer chord stab", "a plucked synthesizer note"),
    "harmonic_pad": ("a sustained synthesizer pad", "an ambient drone of chords"),
    "high_riser": ("a rising synthesizer riser sweep", "a whoosh rising in pitch"),
    "vocal_chop": ("a person singing", "a rap vocal", "a chopped vocal sample"),
    "transient": ("a short percussive click",),
}
# AudioSet class names (as in class_labels_indices.csv) that count towards each label.
PANNS_CLASSES = {
    "kick": ("Bass drum",),
    "snare": ("Snare drum", "Rimshot", "Drum roll", "Clapping"),
    "hihat": ("Hi-hat", "Maraca", "Tambourine", "Rattle (instrument)"),
    "sub_boom": ("Boom", "Rumble", "Thump, thud", "Bass guitar"),
    "impact": ("Explosion", "Bang", "Burst, pop", "Smash, crash", "Thunk", "Slam"),
    "metallic_transient": ("Cymbal", "Gong", "Bell", "Tubular bells", "Cowbell", "Chime", "Wind chime", "Jingle bell",
                           "Glockenspiel", "Vibraphone", "Clang", "Ding", "Singing bowl", "Steelpan", "Mallet percussion"),
    "noisy_burst": ("White noise", "Pink noise", "Static", "Noise", "Hiss"),
    "synth_stab": ("Synthesizer", "Sampler", "Keyboard (musical)", "Electric piano", "Piano", "Plucked string instrument",
                   "Guitar", "Electric guitar"),
    "harmonic_pad": ("Organ", "Electronic organ", "Hammond organ", "Ambient music", "New-age music", "Bowed string instrument",
                     "String section"),
    "high_riser": ("Whoosh, swoosh, swish", "Chirp tone", "Sine wave", "Sound effect"),
    "vocal_chop": ("Singing", "Male singing", "Female singing", "Rapping", "Speech", "Vocal music", "Humming", "Chant",
                   "Child singing", "Synthetic singing", "A capella"),
    "transient": ("Percussion", "Drum", "Drum kit", "Drum machine"),
}


def _torch_device(torch, requested: str) -> str:
    if requested == "auto":
        if torch.cuda.is_available():
            return "cuda"
        return "mps" if getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available() else "cpu"
    return requested


def _windows(y: np.ndarray, sr: int, window_s: float = WINDOW_S, hop_s: float = WINDOW_HOP_S) -> tuple[np.ndarray, list[np.ndarray]]:
    """Overlapping windows of `y` and the time of each one's centre."""
    win, hop = int(round(window_s * sr)), int(round(hop_s * sr))
    if len(y) <= win:
        return np.array([len(y) / sr / 2]), [np.pad(y, (0, win - len(y))).astype(np.float32)]
    starts = list(range(0, len(y) - win + 1, hop))
    if starts[-1] + win < len(y):
        starts.append(len(y) - win)
    return np.array([(a + win / 2) / sr for a in starts]), [y[a:a + win].astype(np.float32) for a in starts]


def _download(url: str, path: Path, what: str) -> None:
    """Fetch `url` to `path` (through a temporary file, so a broken download is never mistaken for the real one)."""
    import ssl
    import urllib.request
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    log.info("tagger: downloading %s from %s", what, url.split("?")[0])
    try:
        ctx = ssl.create_default_context()
        try:
            import certifi
            ctx.load_verify_locations(certifi.where())
        except Exception:
            pass
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "dryer-audio-encoder"}), timeout=60, context=ctx) as r, open(tmp, "wb") as f:
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        os.replace(tmp, path)
    except Exception as exc:
        if tmp.exists():
            tmp.unlink()
        raise TaggerUnavailable(f"could not download {what} ({type(exc).__name__}: {exc})") from exc


class ClapBackend:
    """LAION CLAP through `transformers`: each window is compared with a set of text prompts per label."""
    name = "clap"
    sample_rate = 48000
    floor = 0.25                                   # three times chance (12 labels): below this a label is not being heard

    @staticmethod
    def cached() -> bool:
        """True when the package is installed and the weights are already on disk (nothing is downloaded)."""
        if not (importlib.util.find_spec("transformers") and importlib.util.find_spec("torch")):
            return False
        try:
            from huggingface_hub import try_to_load_from_cache
        except Exception:
            return False

        def has(name: str) -> bool:
            return isinstance(try_to_load_from_cache(CLAP_MODEL, name), str)
        return has("config.json") and (has("model.safetensors") or has("pytorch_model.bin"))

    def __init__(self, allow_download: bool = False, device: str = "auto"):
        try:
            import torch
            from transformers import ClapModel, ClapProcessor
            from transformers.utils import logging as hf_logging
        except Exception as exc:
            raise TaggerUnavailable(f"transformers is not installed ({type(exc).__name__}: {exc})") from exc
        hf_logging.set_verbosity_error()
        hf_logging.disable_progress_bar()
        try:
            self.model = ClapModel.from_pretrained(CLAP_MODEL, local_files_only=not allow_download).eval()
            self.processor = ClapProcessor.from_pretrained(CLAP_MODEL, local_files_only=not allow_download)
        except Exception as exc:
            raise TaggerUnavailable(f"the {CLAP_MODEL} weights are not available ({type(exc).__name__}: {str(exc).splitlines()[0]})") from exc
        self.torch = torch
        self.device = _torch_device(torch, device)
        prompts = [p for label in LABELS for p in CLAP_PROMPTS[label]]
        owner = np.array([k for k, label in enumerate(LABELS) for _ in CLAP_PROMPTS[label]])
        tokens = self.processor.tokenizer(prompts, padding=True, return_tensors="pt")
        with torch.inference_mode():
            emb = torch.nn.functional.normalize(self._pooled(self.model.get_text_features(**tokens)), dim=-1)
        self.text = torch.stack([torch.nn.functional.normalize(emb[torch.from_numpy(np.flatnonzero(owner == k))].mean(dim=0), dim=-1)
                                 for k in range(len(LABELS))])
        self.scale = float(self.model.logit_scale_a.detach().exp())

    @staticmethod
    def _pooled(out):
        return out.pooler_output if hasattr(out, "pooler_output") else out   # older releases return the tensor itself

    def _embed(self, batch: list[np.ndarray], device: str):
        torch = self.torch
        feats = self.processor.feature_extractor(batch, sampling_rate=self.sample_rate, return_tensors="pt")
        feats = {k: v.to(device) for k, v in feats.items()}
        with torch.inference_mode():
            return torch.nn.functional.normalize(self._pooled(self.model.to(device).get_audio_features(**feats)), dim=-1).cpu()

    def label_scores(self, y: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray]:
        """(window centre times, probability of each label per window)."""
        from .audio_io import resample
        torch = self.torch
        centres, wins = _windows(resample(np.asarray(y, dtype=np.float32), sr, self.sample_rate), self.sample_rate)
        out = []
        for i in range(0, len(wins), 16):
            try:
                audio = self._embed(wins[i:i + 16], self.device)
            except (RuntimeError, NotImplementedError) as exc:
                if self.device == "cpu":
                    raise
                log.warning("tagger: CLAP failed on %s (%s); continuing on cpu", self.device, str(exc).splitlines()[0])
                self.device = "cpu"
                audio = self._embed(wins[i:i + 16], "cpu")
            out.append(torch.softmax(self.scale * audio @ self.text.T, dim=-1).numpy())
        return centres, np.concatenate(out).astype(np.float64)


class PannsBackend:
    """PANNs Cnn14 (AudioSet, 527 classes) on sliding windows, its classes mapped onto the label vocabulary."""
    name = "panns"
    sample_rate = 32000
    floor = 0.15                                   # AudioSet probabilities under this are noise, not a detection

    @staticmethod
    def cached() -> bool:
        return (importlib.util.find_spec("panns_inference") is not None and PANNS_LABELS.is_file()
                and PANNS_CHECKPOINT.is_file() and PANNS_CHECKPOINT.stat().st_size > 3e8)

    def __init__(self, allow_download: bool = False, device: str = "auto"):
        if importlib.util.find_spec("panns_inference") is None or importlib.util.find_spec("torch") is None:
            raise TaggerUnavailable("panns_inference is not installed")
        for path, url, least, what in ((PANNS_LABELS, PANNS_LABELS_URL, 1e3, "the AudioSet class list (14 kB)"),
                                       (PANNS_CHECKPOINT, PANNS_CHECKPOINT_URL, 3e8, "the PANNs Cnn14 checkpoint (327 MB)")):
            if not path.is_file() or path.stat().st_size < least:
                if not allow_download:
                    raise TaggerUnavailable(f"{path.name} is not in {PANNS_DIR}")
                _download(url, path, what)
        try:
            import csv
            import torch
            from panns_inference.models import Cnn14     # the package reads the class list on import: it must exist first
            with open(PANNS_LABELS, newline="") as f:
                names = [row[2] for row in list(csv.reader(f))[1:]]
            model = Cnn14(sample_rate=32000, window_size=1024, hop_size=320, mel_bins=64, fmin=50, fmax=14000, classes_num=len(names))
            state = torch.load(str(PANNS_CHECKPOINT), map_location="cpu", weights_only=True)
            model.load_state_dict(state["model"])
        except TaggerUnavailable:
            raise
        except Exception as exc:
            raise TaggerUnavailable(f"could not load the PANNs model ({type(exc).__name__}: {str(exc).splitlines()[0]})") from exc
        self.torch, self.model = torch, model.eval()
        self.index = [[i for i, n in enumerate(names) if n in PANNS_CLASSES[label]] for label in LABELS]

    def label_scores(self, y: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray]:
        from .audio_io import resample
        torch = self.torch
        centres, wins = _windows(resample(np.asarray(y, dtype=np.float32), sr, self.sample_rate), self.sample_rate)
        rows = []
        for i in range(0, len(wins), 8):
            with torch.no_grad():
                clip = self.model(torch.from_numpy(np.stack(wins[i:i + 8])), None)["clipwise_output"].numpy()
            rows.append(np.stack([clip[:, idx].max(axis=1) if idx else np.zeros(len(clip)) for idx in self.index], axis=1))
        return centres, np.concatenate(rows).astype(np.float64)


def resolve_backend(requested: str = "auto", device: str = "auto", allow_download: bool = True):
    """The neural backend to use, or None for spectral only. Returns (backend, reason it fell back or None).

    "auto" uses CLAP or PANNs (in that order) only if its weights are already on this machine, and
    never downloads.
    Asking for one by name allows the download; if it still cannot be used, the reason is returned and
    the caller carries on with the spectral tagger.
    """
    if requested not in BACKENDS:
        raise ValueError(f"unknown tagger {requested!r}; choose from {', '.join(BACKENDS)}")
    if requested == "spectral":
        return None, None
    if requested == "auto":
        for cls in (ClapBackend, PannsBackend):              # CLAP first: its prompts are this vocabulary; PANNs' classes only map onto it
            if cls.cached():
                try:
                    return cls(allow_download=False, device=device), None
                except Exception as exc:
                    log.warning("tagger: %s is installed but could not be loaded (%s)", cls.name, exc)
        return None, None
    cls = PannsBackend if requested == "panns" else ClapBackend
    try:
        return cls(allow_download=allow_download, device=device), None
    except Exception as exc:                                 # missing package, missing weights, no network, bad file
        reason = f"{requested} unavailable: {exc}"
        log.warning("tagger: %s; using the spectral tagger instead", reason)
        return None, reason


def _normalise_scores(scores: np.ndarray, floor: float) -> np.ndarray:
    """Per label, 0..1 against that label's own strongest windows, or against `floor` if it never gets
    that far, so that a label the model barely registers stays small instead of being stretched."""
    top = np.maximum(np.percentile(scores, 98.0, axis=0), floor)
    return np.clip(scores / top, 0.0, 1.0)


def neural_category_curves(times: np.ndarray, norm: np.ndarray, fps: float, num_frames: int) -> dict[str, np.ndarray]:
    """Window-level label scores gathered into categories and brought to the frame rate."""
    t = (np.arange(num_frames) + 0.5) / fps
    out = {}
    for cat in CATEGORIES:
        cols = [k for k, label in enumerate(LABELS) if LABEL_CATEGORY[label] == cat]
        if not cols:
            continue
        curve = np.interp(t, times, norm[:, cols].max(axis=1))
        if float(curve.max()) >= 0.75:                       # the model must actually hear the category somewhere
            out[cat] = dsp.smooth(curve, int(round(0.5 * fps)))
    return out


# ------------------------------------------------------------------------------------------------ main
def tag(mix: np.ndarray, sr: int, fps: float, num_frames: int, duration: float, onsets: dict[str, dict[str, np.ndarray]],
        novelty: np.ndarray, novelty_rate: float, stems: dict[str, np.ndarray] | None = None,
        layers: dict[str, np.ndarray] | None = None, context: dict | None = None, backend: str = "auto",
        max_events: int | None = None, top_k: int = TOP_CATEGORIES, device: str = "auto", allow_download: bool = True) -> TagResult:
    """Tag a track: `novelty_events` and `tag_curves`.

    `onsets` are the hits found per layer by the feature stage, `novelty` the mix's spectral flux.
    `stems` (drums, other, ...) let each event be read from the stem it was found in; `layers` (vocals,
    bass) add vocal entries and bass hits as candidates; `context` carries the frame-rate `vocals` and
    `pitch_confidence` curves and `vocals_db`, for the vocal category. All three are optional.
    """
    from .features import detect_onsets, rate_onsets
    neural_backend, reason = resolve_backend(backend, device, allow_download)
    context = dict(context or {})
    spectra = {"mix": analyse(mix, sr)}
    if stems:
        if "drums" in stems:
            spectra["drums"] = analyse(stems["drums"], sr, full=False)
        rest = [stems[k] for k in ("other", "guitar", "piano") if k in stems]
        if rest:
            spectra["sample"] = analyse(np.sum(rest, axis=0) if len(rest) > 1 else rest[0], sr, full=False)

    all_onsets = {k: v for k, v in onsets.items() if k in FAMILY_OF_LAYER}
    floor = math.sqrt(max(spectra["mix"].ref, 0.0) / N_FFT) * 0.01          # about -40 dB below the mix
    for layer, smooth_hz, gap in (("vocals", 40.0, 0.15), ("bass", 45.0, 0.10)):
        if layers and layer in layers and layer not in all_onsets:
            found = detect_onsets(layers[layer], sr, smooth_hz, gap, floor=floor)
            rate_onsets(found, floor)
            all_onsets[layer] = found
    cands = collect_candidates(all_onsets, novelty, novelty_rate, duration)

    neural, neural_curves = None, {}
    if neural_backend is not None:
        try:
            times, scores = neural_backend.label_scores(mix, sr)
            norm = _normalise_scores(scores, neural_backend.floor)
            neural, neural_curves = (times, norm), neural_category_curves(times, norm, fps, num_frames)
        except Exception as exc:                             # a model that loads but cannot run is a fallback too
            reason = f"{neural_backend.name} failed during inference: {type(exc).__name__}: {str(exc).splitlines()[0]}"
            log.warning("tagger: %s; using the spectral tagger instead", reason)
            neural_backend = None

    events = label_candidates(cands, spectra, neural)
    curves = spectral_category_curves(spectra["mix"], fps, num_frames, spectra.get("sample"), context)
    # Struck metal is recognised hit by hit (bright and ringing, or sharp with bright partials); the
    # curve is those hits ringing out. A frame-level "tonal treble" measure was tried and reads lossy
    # codecs' spectral holes as partials, so it is not used.
    hits = [e for e in events if e["label"] == "metallic_transient" and e["confidence"] >= 0.25]
    if len(hits) >= 2:
        ring = np.zeros(num_frames)
        top = max(float(np.percentile([e["intensity"] for e in hits], 95)), 1e-6)
        for e in hits:
            i0 = min(num_frames - 1, int(e["t"] * fps))
            tail = float(np.clip(1.5 * e["decay"], 0.15, 1.0))           # seconds for the ring to fall to 1/e
            n = min(num_frames - i0, int(5 * tail * fps) + 1)
            ring[i0:i0 + n] = np.maximum(ring[i0:i0 + n], min(e["intensity"] / top, 1.0) * np.exp(-np.arange(n) / (tail * fps)))
        curves["metallic"] = ring
    for cat, curve in neural_curves.items():                 # the model's view and the spectrum's, averaged
        curves[cat] = 0.5 * curves[cat] + 0.5 * curve if cat in curves else curve

    limit = int(round(EVENTS_PER_MINUTE * duration / 60.0)) if max_events is None else int(max_events)
    chosen = select_events(events, limit) + sustained_events(curves, fps, spectra["mix"])
    chosen.sort(key=lambda e: e["t"])
    final = [{"t": round(float(np.clip(e["t"], 0.0, duration)), 3), "intensity": round(float(e["intensity"]), 3), "label": e["label"],
              "confidence": round(float(e["confidence"]), 3), "band": e["band"]} for e in chosen]
    ranked = rank_curves(curves, top_k, fps)
    counts: dict[str, int] = {}
    for e in final:
        counts[e["label"]] = counts.get(e["label"], 0) + 1
    return TagResult(backend=neural_backend.name if neural_backend is not None else "spectral", requested=backend,
                     fallback_reason=reason, events=final, curves=ranked,
                     detail={"candidates": len(cands), "labels": dict(sorted(counts.items(), key=lambda kv: -kv[1])),
                             "categories": list(ranked), "dropped_categories": [c for c in curves if c not in ranked]})
