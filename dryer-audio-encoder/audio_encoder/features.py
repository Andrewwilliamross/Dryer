"""Frame-rate curves: stem and band energies, transient spikes, spectral flux, pitch, timbre, stress.

Every curve has exactly `num_frames = ceil(duration * fps)` values, frame `i` describing the audio in
`[i / fps, (i + 1) / fps)`. Normalised curves are 0..1 (98th-percentile scaling of the non-silent frames,
then clamped); `f0_hz` and `f0_hz_raw` are in Hertz, 0 where there is no pitch.
"""
from __future__ import annotations

import logging
import math
from dataclasses import dataclass, field

import numpy as np

from . import dsp
from .serializer import minmax_normalize, robust_normalize, shape_envelope, unit

log = logging.getLogger(__name__)

# name -> (minimum RMS window s, attack s, release s, noise floor in dB relative to the mix).
# The window is widened for low layers so a 40 Hz tail does not ripple; the floor keeps a stem that is
# nothing but separation residue from being stretched to full scale.
ENERGY_LAYERS: dict[str, tuple[float, float, float, float]] = {
    "kick": (0.040, 0.0, 0.09, -45.0),
    "snare": (0.0, 0.0, 0.08, -50.0),
    "hihat": (0.0, 0.0, 0.05, -55.0),
    "bass": (0.040, 0.005, 0.12, -45.0),
    "vocals": (0.0, 0.005, 0.12, -45.0),
    "other_perc": (0.0, 0.0, 0.08, -55.0),
    "other_harm": (0.0, 0.010, 0.15, -50.0),
    "low_mid": (0.030, 0.010, 0.15, -50.0),
    "mid": (0.0, 0.010, 0.15, -50.0),
    "air": (0.0, 0.005, 0.12, -60.0),
    "guitar": (0.0, 0.005, 0.12, -45.0),
    "piano": (0.0, 0.005, 0.12, -45.0),
}
# curve -> (source layer, envelope smoothing Hz, minimum gap between hits s, spike release s)
TRANSIENT_LAYERS: dict[str, tuple[str, float, float, float]] = {
    "kick_transient": ("kick", 45.0, 0.070, 0.060),
    "snare_transient": ("snare", 90.0, 0.060, 0.050),
    "hihat_transient": ("hihat", 120.0, 0.035, 0.030),
    "perc_transient": ("other_perc", 90.0, 0.060, 0.050),
}
PERCENTILE = 98.0
FINE_RATE = 400.0                # Hz, resolution of the onset detector's envelope
ONSET_COMPRESSION = 20.0         # log1p(k * env / ref): makes a quiet hit after silence count
ONSET_THRESHOLD = 0.25           # minimum rise, in compressed units (a loud hit from silence is ~3)
ONSET_LAG = 0.012                # s, the rise is measured against the envelope this long ago
LEAK_RATIO_DB = 12.0             # a coincident hit this much weaker than its neighbour band is spill

FLUX_N_FFT = 1024
FLUX_HOP = 256
SPEC_N_FFT = 2048
SPEC_HOP = 512

PITCH_SR = 22050
PITCH_FRAME = 2048               # 93 ms: two periods of the lowest pitch tracked
PITCH_HOP = 256                  # 11.6 ms
PITCH_RESOLUTION = 0.2           # semitones per pYIN pitch bin
VOCAL_RANGE = (70.0, 1400.0)     # Hz
MELODY_RANGE = (98.0, 2100.0)    # the bass register belongs to the bass stem
PITCH_BACKENDS = ("pyin", "yin", "autocorr")
PITCH_GATE_DB = -30.0            # frames quieter than this (relative to the layer's own level) have no pitch
PITCH_LAYER_GATE_DB = -40.0      # a layer this far below the mix is not tracked at all
MIN_PITCH_SPAN = 5.0             # semitones: the least range pitch_norm is spread over
PITCH_EDGE_SEMITONES = 1.0       # estimates this close to either end of the search range are discarded
PITCH_MIN_PERIODICITY = 0.72     # normalised autocorrelation a frame needs at its period to count as pitched
MELODY_HOLDOFF = 0.5             # s, the melody layer is ignored this long before and after the voice
STRESS_AT_FAIL = 0.35            # how worn the machine is when the failure cascade begins


@dataclass
class PitchTrack:
    """One layer's pitch at the tracker's own frame rate."""
    f0: np.ndarray                # Hz, 0 where unvoiced
    confidence: np.ndarray        # 0..1
    rate: float                   # frames per second; frame j is centred on j / rate


@dataclass
class FeatureSet:
    fps: float
    num_frames: int
    duration: float
    sr: int
    curves: dict[str, np.ndarray] = field(default_factory=dict)
    onsets: dict[str, dict[str, np.ndarray]] = field(default_factory=dict)   # layer -> times, strengths
    novelty: np.ndarray = field(default_factory=lambda: np.zeros(0))          # mix onset strength, fine rate
    novelty_rate: float = 0.0
    pitch: dict = field(default_factory=dict)                                 # backend, range, voiced fraction
    levels_db: dict[str, float] = field(default_factory=dict)                 # each layer's level against the mix
    scales: dict[str, float] = field(default_factory=dict)                    # divisors used by the normaliser
    ranges: dict[str, list[float]] = field(default_factory=dict)              # Hz mapped to 0 and 1 by timbre curves


# --------------------------------------------------------------------------------------------- energy
def energy_curve(x: np.ndarray, sr: int, fps: float, num_frames: int, *, min_window: float = 0.0, attack: float = 0.0,
                 release: float = 0.1, floor: float = 0.0) -> tuple[np.ndarray, float, float]:
    """Normalised RMS envelope of one layer. Returns (curve, divisor, the layer's own 98th-percentile level)."""
    rms = dsp.framewise_rms(x, sr, fps, num_frames, min_window)
    level = dsp.percentile_active(rms, PERCENTILE)
    norm, scale = robust_normalize(rms, PERCENTILE, floor)
    return shape_envelope(norm, fps, attack, release), scale, level


# ------------------------------------------------------------------------------------------ transients
def detect_onsets(x: np.ndarray, sr: int, smooth_hz: float = 90.0, min_gap: float = 0.06,
                  threshold: float = ONSET_THRESHOLD, floor: float = 0.0) -> dict[str, np.ndarray]:
    """The hits in a band-limited signal: {"times": seconds, "jumps": envelope rise, "strengths": zeros}.

    The detector follows the rectified signal at 2.5 ms resolution, smooths it without delay, compresses
    it logarithmically and looks for rises. A hit is timed where the envelope is halfway up its attack
    (which, for a zero-phase smoother, is where the attack actually is); its jump is how far the envelope
    rose, in the units of `x`. `floor` is a level below which nothing counts as a hit. Strengths are
    filled in afterwards by `rate_onsets`, once spill between bands has been removed.
    """
    hop = max(1, int(round(sr / FINE_RATE)))
    env, rate = dsp.fine_envelope(x, sr, hop, smooth_hz)
    ref = max(dsp.percentile_active(env, PERCENTILE), floor)
    if ref <= dsp.EPS or len(env) < 8:
        return _no_onsets()
    c = np.log1p(ONSET_COMPRESSION * env / ref)
    lag = max(1, int(round(ONSET_LAG * rate)))
    d = np.zeros_like(c)
    d[lag:] = np.maximum(c[lag:] - c[:-lag], 0.0)
    local = dsp.smooth(d, int(round(1.5 * rate)))          # a busy passage raises its own threshold
    peaks = dsp.pick_peaks(d - 1.5 * local, rate, min_gap, threshold)
    if len(peaks) == 0:
        return _no_onsets()

    back, ahead = int(round(0.030 * rate)), int(round(0.045 * rate))
    times, jumps = [], []
    for k, p in enumerate(peaks):
        lo = max(0, p - back, peaks[k - 1] + 1 if k else 0)
        hi = min(len(env), p + ahead, peaks[k + 1] if k + 1 < len(peaks) else len(env))
        i_min = lo + int(np.argmin(env[lo:p + 1]))
        i_max = p + int(np.argmax(env[p:hi])) if hi > p else p
        e0, e1 = env[i_min], env[i_max]
        if e1 - e0 <= 0:
            continue
        half = e0 + 0.5 * (e1 - e0)
        j = i_min
        while j < i_max and env[j + 1] < half:
            j += 1
        frac = (half - env[j]) / (env[j + 1] - env[j]) if j < i_max and env[j + 1] > env[j] else 0.0
        times.append((j + frac + 0.5) * hop / sr)            # +0.5: an envelope sample sits mid-block
        jumps.append(e1 - e0)
    if not times:
        return _no_onsets()
    return {"times": np.asarray(times), "jumps": np.asarray(jumps), "strengths": np.zeros(len(times))}


def _no_onsets() -> dict[str, np.ndarray]:
    return {"times": np.zeros(0), "jumps": np.zeros(0), "strengths": np.zeros(0)}


def drop_leakage(onsets: dict[str, dict[str, np.ndarray]], pairs=(("snare", "kick"), ("kick", "snare")),
                 ratio_db: float = LEAK_RATIO_DB, tolerance: float = 0.020) -> None:
    """Remove hits that are only another drum's spill into a neighbouring band (in place).

    A kick's beater click lands in the snare band; it is recognised by coinciding with a kick-band hit
    that is `ratio_db` or more stronger. A snare played together with a kick is far closer in level than
    that, so it survives. Hi-hats are not tested against the snare: a snare's sizzle above 4.5 kHz is only
    a few dB below the snare itself, which no threshold tells apart from a hat struck at the same time.
    """
    ratio = 10 ** (-ratio_db / 20)
    for band, source in pairs:
        a, b = onsets.get(band), onsets.get(source)
        if not a or not b or len(a["times"]) == 0 or len(b["times"]) == 0:
            continue
        near = _nearest(b["times"], a["times"])
        coincide = np.abs(b["times"][near] - a["times"]) <= tolerance
        keep = ~(coincide & (a["jumps"] < ratio * b["jumps"][near]))
        for key in ("times", "jumps", "strengths"):
            a[key] = a[key][keep]


def _nearest(sorted_times: np.ndarray, t: np.ndarray) -> np.ndarray:
    """Index of the entry of `sorted_times` closest to each value of `t`."""
    if len(sorted_times) == 1:
        return np.zeros(len(t), dtype=np.int64)
    j = np.clip(np.searchsorted(sorted_times, t), 1, len(sorted_times) - 1)
    return np.where(np.abs(sorted_times[j - 1] - t) <= np.abs(sorted_times[j] - t), j - 1, j)


def rate_onsets(onsets: dict[str, np.ndarray], floor: float = 0.0) -> None:
    """Fill in `strengths`: each hit's jump relative to the strong hits of its own band (in place)."""
    if len(onsets["times"]) == 0:
        return
    top = max(float(np.percentile(onsets["jumps"], 95)), floor, dsp.EPS)
    strengths = np.clip(onsets["jumps"] / top, 0.0, 1.0)
    keep = strengths >= 0.05
    onsets["times"], onsets["jumps"], onsets["strengths"] = onsets["times"][keep], onsets["jumps"][keep], strengths[keep]


def spike_curve(times: np.ndarray, strengths: np.ndarray, fps: float, num_frames: int, release: float) -> np.ndarray:
    """A frame-rate impulse train: each hit lands at full strength in its own frame and then decays."""
    v = np.zeros(num_frames)
    if len(times):
        idx = np.clip(np.floor(np.asarray(times) * fps + 1e-9).astype(np.int64), 0, num_frames - 1)
        np.maximum.at(v, idx, np.asarray(strengths, dtype=np.float64))
    return shape_envelope(v, fps, 0.0, release)


# -------------------------------------------------------------------------------------------- spectral
def spectral_flux(mix: np.ndarray, sr: int) -> tuple[np.ndarray, float]:
    """Onset-strength envelope of the mix (half-wave rectified log-mel flux) and its frame rate."""
    import librosa
    if len(mix) < FLUX_N_FFT:
        return np.zeros(1), sr / FLUX_HOP
    env = librosa.onset.onset_strength(y=mix, sr=sr, hop_length=FLUX_HOP, n_fft=FLUX_N_FFT, n_mels=80, fmax=sr / 2)
    return np.nan_to_num(env.astype(np.float64)), sr / FLUX_HOP


def timbre_curves(mix: np.ndarray, sr: int, fps: float, num_frames: int, rms: np.ndarray) -> tuple[dict[str, np.ndarray], dict]:
    """`brightness` (spectral centroid) and `rolloff` (85 % roll-off), both mapped logarithmically onto
    0..1 across the range the track actually uses, and held through silence, where neither is defined."""
    import librosa
    out = {"brightness": np.zeros(num_frames), "rolloff": np.zeros(num_frames)}
    info: dict = {}
    if len(mix) < SPEC_N_FFT:
        return out, info
    S = np.abs(librosa.stft(mix, n_fft=SPEC_N_FFT, hop_length=SPEC_HOP))
    power = np.sum(S * S, axis=0).astype(np.float64)
    rate = sr / SPEC_HOP
    level = dsp.percentile_active(rms, PERCENTILE)
    active = rms > level * 10 ** (-50 / 20) if level > 0 else np.zeros(num_frames, dtype=bool)
    if not np.any(active):
        return out, info
    weight = np.maximum(dsp.aggregate(power, rate, fps, num_frames, "mean"), dsp.EPS)
    raw = {"brightness": librosa.feature.spectral_centroid(S=S, sr=sr)[0],
           "rolloff": librosa.feature.spectral_rolloff(S=S, sr=sr, roll_percent=0.85)[0]}
    for name, hz in raw.items():
        hz = np.nan_to_num(hz.astype(np.float64))
        per_frame = dsp.aggregate(hz * power, rate, fps, num_frames, "mean") / weight   # power-weighted mean
        logf = np.log2(np.maximum(per_frame, 20.0))
        idx = np.where(active, np.arange(num_frames), -1)
        idx = np.maximum.accumulate(idx)                    # hold the last audible value through silence
        idx[idx < 0] = int(np.argmax(active))
        norm, lo, hi = minmax_normalize(logf[idx], mask=active, min_span=0.5)
        out[name] = shape_envelope(norm, fps, 0.03, 0.03)
        info[name + "_hz"] = [round(2.0 ** lo, 1), round(2.0 ** hi, 1)]
    return out, info


# ----------------------------------------------------------------------------------------------- pitch
def _pitch_pyin(y: np.ndarray, sr: int, fmin: float, fmax: float) -> PitchTrack:
    import librosa
    f0, flag, prob = librosa.pyin(y, fmin=fmin, fmax=fmax, sr=sr, frame_length=PITCH_FRAME, hop_length=PITCH_HOP,
                                  resolution=PITCH_RESOLUTION, fill_na=np.nan)
    flag = np.asarray(flag, dtype=bool) & np.isfinite(f0)
    return PitchTrack(np.where(flag, np.nan_to_num(f0), 0.0), np.where(flag, np.clip(np.nan_to_num(prob), 0.0, 1.0), 0.0), sr / PITCH_HOP)


def _pitch_yin(y: np.ndarray, sr: int, fmin: float, fmax: float) -> PitchTrack:
    import librosa
    f0 = np.nan_to_num(librosa.yin(y, fmin=fmin, fmax=fmax, sr=sr, frame_length=PITCH_FRAME, hop_length=PITCH_HOP))
    return PitchTrack(f0, np.zeros(len(f0)), sr / PITCH_HOP)   # YIN has no voicing of its own: see _clean_track


def _pitch_autocorr(y: np.ndarray, sr: int, fmin: float, fmax: float) -> PitchTrack:
    """Autocorrelation pitch tracker in plain NumPy: the last resort, with no dependency on librosa."""
    half = PITCH_FRAME // 2
    yp = np.pad(y.astype(np.float64), (half, half))
    n = 1 + len(y) // PITCH_HOP
    win = np.hanning(PITCH_FRAME)
    wac = np.fft.irfft(np.abs(np.fft.rfft(win, 2 * PITCH_FRAME)) ** 2)[:PITCH_FRAME]
    wac = np.maximum(wac / wac[0], 0.05)                     # the window's own taper, divided back out
    lo, hi = max(2, int(sr / fmax)), min(PITCH_FRAME - 2, int(math.ceil(sr / fmin)))
    f0 = np.zeros(n)
    for start in range(0, n, 256):
        idx = np.arange(start, min(n, start + 256))
        frames = yp[idx[:, None] * PITCH_HOP + np.arange(PITCH_FRAME)[None, :]] * win
        ac = np.fft.irfft(np.abs(np.fft.rfft(frames, 2 * PITCH_FRAME, axis=1)) ** 2, axis=1)[:, :PITCH_FRAME]
        energy = ac[:, :1]
        ac = np.where(energy > 1e-10, ac / np.maximum(energy, 1e-10), 0.0) / wac
        seg = ac[:, lo:hi + 1]
        best = seg.max(axis=1)
        # the shortest period that is nearly as good as the best one: avoids answering an octave low
        is_peak = (seg >= np.roll(seg, 1, axis=1)) & (seg >= np.roll(seg, -1, axis=1))
        first = np.argmax((seg >= 0.9 * best[:, None]) & is_peak, axis=1)
        for row, k in enumerate(first):
            k = int(k)
            if best[row] <= 0 or k <= 0 or k >= seg.shape[1] - 1:
                continue
            p0, p1, p2 = seg[row, k - 1], seg[row, k], seg[row, k + 1]
            den = p0 - 2 * p1 + p2
            shift = 0.5 * (p0 - p2) / den if abs(den) > 1e-12 else 0.0
            f0[idx[row]] = sr / (lo + k + float(np.clip(shift, -1, 1)))
    return PitchTrack(f0, np.zeros(n), sr / PITCH_HOP)


_PITCH_FUNCS = {"pyin": _pitch_pyin, "yin": _pitch_yin, "autocorr": _pitch_autocorr}


def backend_order(backend: str) -> list[str]:
    """The trackers to try, in order: the requested one, then every simpler one after it."""
    if backend == "auto":
        return list(PITCH_BACKENDS)
    if backend not in PITCH_BACKENDS:
        raise ValueError(f"unknown pitch backend {backend!r}; choose from auto, {', '.join(PITCH_BACKENDS)}")
    return list(PITCH_BACKENDS[PITCH_BACKENDS.index(backend):])


def _periodicity(y: np.ndarray, f0: np.ndarray, sr: int) -> np.ndarray:
    """Normalised autocorrelation of each analysis frame at its estimated period: near 1 for a single
    steady pitch, lower for noise, chords and wrong guesses."""
    half = PITCH_FRAME // 2
    yp = np.pad(y.astype(np.float64), (half, half))
    out = np.zeros(len(f0))
    for t in np.flatnonzero(f0 > 0):
        lag = int(round(sr / f0[t]))
        frame = yp[t * PITCH_HOP: t * PITCH_HOP + PITCH_FRAME]
        if lag < 1 or lag >= len(frame) - 16:
            continue
        a, b = frame[:-lag], frame[lag:]
        den = math.sqrt(float(a @ a) * float(b @ b))
        if den > 1e-12:
            out[t] = float(a @ b) / den
    return out


def _clean_track(track: PitchTrack, y: np.ndarray, sr: int, fmin: float, fmax: float, gate: np.ndarray) -> PitchTrack:
    """Decide which frames really carry a pitch, the same way for every tracker.

    A frame is voiced when the layer is loud enough there, the estimate is not pinned against either end
    of the search range (which is where trackers park when there is nothing to find), and the waveform
    actually repeats at the estimated period, or the tracker itself is confident. Runs shorter than
    50 ms are dropped and octave slips inside a run are median-filtered away.
    """
    n = min(len(track.f0), len(gate))
    f0, own = track.f0[:n].copy(), track.confidence[:n]
    edge = 2.0 ** (PITCH_EDGE_SEMITONES / 12.0)
    candidate = (f0 > fmin * edge) & (f0 < fmax / edge) & gate[:n]
    per = _periodicity(y, np.where(candidate, f0, 0.0), sr)
    conf = np.maximum(np.clip((per - 0.60) / 0.35, 0.0, 1.0), own)
    voiced = candidate & ((per >= PITCH_MIN_PERIODICITY) | (own >= 0.5))
    edges = np.flatnonzero(np.diff(np.concatenate([[0], voiced.astype(np.int8), [0]])))
    logf = np.zeros(n)
    for a, b in zip(edges[::2], edges[1::2]):
        if b - a < 4:                                        # under ~50 ms: not a note
            voiced[a:b] = False
            continue
        logf[a:b] = dsp.median_filter(np.log2(f0[a:b]), 5)
    return PitchTrack(np.where(voiced, 2.0 ** logf, 0.0), np.where(voiced, conf, 0.0), track.rate)


def _resample(y: np.ndarray, sr: int, target: int) -> np.ndarray:
    from .audio_io import resample
    return resample(np.asarray(y, dtype=np.float32), sr, target)


def _frame_gate(y22: np.ndarray, n: int, mix_level: float) -> np.ndarray:
    """Which pitch frames are loud enough to carry a pitch."""
    import librosa
    rms = librosa.feature.rms(y=y22, frame_length=PITCH_FRAME, hop_length=PITCH_HOP)[0].astype(np.float64)
    rms = np.pad(rms, (0, max(0, n - len(rms))))[:n]
    level = dsp.percentile_active(rms, PERCENTILE)
    if level <= mix_level * 10 ** (PITCH_LAYER_GATE_DB / 20):
        return np.zeros(n, dtype=bool)
    return rms > level * 10 ** (PITCH_GATE_DB / 20)


def _track(y22: np.ndarray, fmin: float, fmax: float, name: str, mix_level: float) -> PitchTrack:
    """One tracker on one signal (already at PITCH_SR), cleaned. Raises whatever the tracker raises."""
    n = 1 + len(y22) // PITCH_HOP
    gate = _frame_gate(y22, n, mix_level) if len(y22) >= PITCH_FRAME else np.zeros(n, dtype=bool)
    if not gate.any():
        return PitchTrack(np.zeros(n), np.zeros(n), PITCH_SR / PITCH_HOP)
    return _clean_track(_PITCH_FUNCS[name](y22, PITCH_SR, fmin, fmax), y22, PITCH_SR, fmin, fmax, gate)


def estimate_pitch(y: np.ndarray, sr: int, fmin: float = VOCAL_RANGE[0], fmax: float = VOCAL_RANGE[1],
                   backend: str = "auto", mix_level: float = 0.0) -> tuple[PitchTrack, str]:
    """Pitch of one signal with the requested backend, falling back along pyin -> yin -> autocorr.
    Returns the cleaned track and the name of the backend that produced it."""
    order = backend_order(backend)
    y22 = _resample(y, sr, PITCH_SR)
    last: Exception | None = None
    for name in order:
        try:
            return _track(y22, fmin, fmax, name, mix_level), name
        except Exception as exc:                             # a broken tracker must not stop the encode
            last = exc
            log.warning("pitch: %s failed (%s: %s)%s", name, type(exc).__name__, exc,
                        "" if name == order[-1] else "; trying the next backend")
    raise RuntimeError(f"every pitch backend failed, last error: {last}")


def pitch_curves(layers: dict[str, np.ndarray], sr: int, fps: float, num_frames: int, mix_level: float,
                 backend: str = "auto") -> tuple[dict[str, np.ndarray], dict]:
    """`f0_hz_raw`, `f0_hz`, `pitch_norm` and `pitch_confidence` from the vocal and melodic layers.

    The voice is tracked on the vocal stem and the melody on the harmonic part of everything that is
    neither drums, bass nor voice. Where the voice is singing its pitch is used; the melody takes over
    only in passages the voice has left for a while, so a breath between words does not make the curve
    jump to whatever is playing underneath.
    """
    zeros = {k: np.zeros(num_frames) for k in ("f0_hz_raw", "f0_hz", "pitch_norm", "pitch_confidence")}
    order = backend_order(backend)
    melodic = [layers[k] for k in ("other_harm", "guitar", "piano") if k in layers]
    sources = []
    if "vocals" in layers:
        sources.append(("vocals", _resample(layers["vocals"], sr, PITCH_SR), VOCAL_RANGE))
    if melodic:
        sources.append(("melody", _resample(np.sum(melodic, axis=0) if len(melodic) > 1 else melodic[0], sr, PITCH_SR), MELODY_RANGE))

    tracks: dict[str, PitchTrack] = {}
    used = "none"
    for attempt in order:                                    # one backend for the whole track
        try:
            tracks = {name: _track(y22, fmin, fmax, attempt, mix_level) for name, y22, (fmin, fmax) in sources}
            used = attempt
            break
        except Exception as exc:
            tracks = {}
            log.warning("pitch: %s failed (%s: %s)%s", attempt, type(exc).__name__, exc,
                        "" if attempt == order[-1] else "; trying the next backend")
    info = {"backend": used, "requested": backend, "voiced_fraction": 0.0, "range_hz": [0.0, 0.0],
            "sources": {name: 0.0 for name, _, _ in sources}}
    if not tracks:
        return zeros, info

    rate = PITCH_SR / PITCH_HOP
    n = min(len(t.f0) for t in tracks.values())
    f0, conf, src = np.zeros(n), np.zeros(n), np.zeros(n, dtype=np.int8)
    near_voice = np.zeros(n, dtype=bool)
    if "vocals" in tracks:
        v = tracks["vocals"]
        voiced = v.f0[:n] > 0
        f0, conf, src = np.where(voiced, v.f0[:n], 0.0), np.where(voiced, v.confidence[:n], 0.0), voiced.astype(np.int8)
        hold = int(round(MELODY_HOLDOFF * rate))             # the melody stays out this long around the voice
        near_voice = np.convolve(voiced.astype(np.float64), np.ones(2 * hold + 1), mode="same") > 0.5
    if "melody" in tracks:
        m = tracks["melody"]
        take = (m.f0[:n] > 0) & ~near_voice
        f0, conf, src = np.where(take, m.f0[:n], f0), np.where(take, m.confidence[:n], conf), np.where(take, 2, src).astype(np.int8)
    voiced = f0 > 0
    if not voiced.any():
        return zeros, info

    # smooth inside each run of pitch, never across a gap or a change of source
    logf = np.zeros(n)
    run_id = np.cumsum(np.concatenate([[1], (np.diff(src) != 0).astype(np.int64)]))
    for rid in np.unique(run_id[voiced]):
        sel = np.flatnonzero((run_id == rid) & voiced)
        logf[sel] = dsp.smooth(np.log2(f0[sel]), 5)
    smooth_hz = np.where(voiced, 2.0 ** logf, 0.0)

    centre = np.clip(np.rint((np.arange(num_frames) + 0.5) / fps * rate).astype(np.int64), 0, n - 1)
    raw_f, smooth_f, voiced_f = f0[centre], smooth_hz[centre], voiced[centre]
    if not voiced_f.any():
        return zeros, info

    lo, hi = np.percentile(logf[voiced], [5.0, 95.0])
    span = max(hi - lo, MIN_PITCH_SPAN / 12.0)
    lo, hi = 0.5 * (lo + hi) - span / 2, 0.5 * (lo + hi) + span / 2
    idx = np.where(voiced_f, np.arange(num_frames), -1)
    idx = np.maximum.accumulate(idx)                         # hold the last pitch through a gap...
    idx[idx < 0] = int(np.argmax(voiced_f))                  # ...and the first one before anything has sounded
    norm = np.clip((np.log2(smooth_f[idx]) - lo) / (hi - lo), 0.0, 1.0)
    conf_f = dsp.aggregate(conf, rate, fps, num_frames, "mean")

    info.update(voiced_fraction=round(float(voiced_f.mean()), 4),
                range_hz=[round(float(2.0 ** lo), 2), round(float(2.0 ** hi), 2)],
                sources={name: round(float(np.mean(src[centre] == code)), 4)
                         for name, code in (("vocals", 1), ("melody", 2)) if name in tracks})
    return {
        "f0_hz_raw": np.maximum(raw_f, 0.0),
        "f0_hz": np.maximum(smooth_f, 0.0),
        "pitch_norm": shape_envelope(norm, fps, 0.035, 0.035),
        "pitch_confidence": shape_envelope(np.clip(conf_f, 0.0, 1.0), fps, 0.01, 0.08),
    }, info


# ---------------------------------------------------------------------------------------------- stress
def stress_curve(curves: dict[str, np.ndarray], fps: float, phases: dict[str, float]) -> np.ndarray:
    """Tension, 0..1, shaped to the lifecycle.

    Three things are combined. *Wear* only ever goes up: it follows how much of the track's energy has
    been spent (cumulative energy) and the clock, reaching STRESS_AT_FAIL at T_FAIL after the long run-in
    and then accelerating to exactly 1 at T_BOOM. *The music* pushes that around: busy percussion
    (transient density) and loud passages raise it, quiet ones let it sag, less and less as the climax
    nears, so the approach to 1 is clean. After the climax it rides the music at a high plateau and lets go
    over the reassembly, reaching 0 by T_END.
    """
    rms = curves["rms"]
    n = len(rms)
    t = (np.arange(n) + 0.5) / fps
    t_run, t_fail, t_boom, t_lab, t_re, t_end = (phases[k] for k in ("T_RUN", "T_FAIL", "T_BOOM", "T_LAB", "T_RE", "T_END"))
    energy = dsp.smooth(rms, int(round(2.0 * fps)))
    density = curves.get("transient_density", np.zeros(n))
    music = 0.6 * density + 0.4 * energy
    power = rms * rms

    def spent(a: float, b: float) -> np.ndarray:
        """Share of the energy between `a` and `b` that has been played by each frame."""
        c = np.cumsum(np.where((t >= a) & (t < b), power, 0.0))
        return np.clip(c / c[-1], 0.0, 1.0) if c[-1] > dsp.EPS else np.clip((t - a) / max(b - a, dsp.EPS), 0.0, 1.0)

    run_in = np.clip((t - t_run) / max(t_fail - t_run, dsp.EPS), 0.0, 1.0)
    cascade = np.clip((t - t_fail) / max(t_boom - t_fail, dsp.EPS), 0.0, 1.0)
    wear = (STRESS_AT_FAIL * (0.5 * run_in + 0.5 * spent(t_run, t_fail))
            + (1.0 - STRESS_AT_FAIL) * (0.5 * cascade + 0.5 * spent(t_fail, t_boom)) ** 1.5)
    swing = 0.3 * (music - 0.5) * (1.0 - cascade ** 2) * dsp.smoothstep(0.0, t_run, t)
    rising = dsp.smooth(np.clip(wear + swing, 0.0, 1.0), int(round(0.25 * fps)))
    plateau = 0.6 + 0.4 * music
    release = 1.0 - dsp.smoothstep(t_re, t_re + min(3.0, 0.6 * (t_end - t_re)), t)
    after = (1.0 + (plateau - 1.0) * dsp.smoothstep(t_boom, t_lab, t)) * release
    out = np.where(t < t_boom, rising, after)
    out[min(n - 1, int(math.floor(t_boom * fps)))] = 1.0
    return unit(out)


def transient_density(spikes: list[np.ndarray], fps: float) -> np.ndarray:
    """How busy the percussion is: the summed transient curves, averaged over 2 s and normalised."""
    if not spikes:
        return np.zeros(0)
    total = dsp.smooth(np.sum(spikes, axis=0), int(round(2.0 * fps)))
    return robust_normalize(total, PERCENTILE)[0]


def phase_curves(beats: np.ndarray, downbeats: np.ndarray, fps: float, num_frames: int) -> dict[str, np.ndarray]:
    """`beat_phase` and `bar_phase`: sawtooths that run 0 -> 1 across each beat and each bar.
    Before the first mark and after the last they keep running at the nearest interval's period."""
    t = (np.arange(num_frames) + 0.5) / fps
    out = {}
    for name, marks in (("beat_phase", beats), ("bar_phase", downbeats)):
        marks = np.asarray(marks, dtype=np.float64)
        if len(marks) < 2:
            continue
        k = np.searchsorted(marks, t, side="right") - 1      # the mark at or before t; -1 ahead of the first
        kk = np.clip(k, 0, len(marks) - 2)
        ph = (t - marks[kk]) / np.maximum(marks[kk + 1] - marks[kk], dsp.EPS)
        ph = np.where(k < 0, ((t - marks[0]) / (marks[1] - marks[0])) % 1.0, ph)
        ph = np.where(k >= len(marks) - 1, ((t - marks[-1]) / (marks[-1] - marks[-2])) % 1.0, ph)
        out[name] = np.clip(ph, 0.0, 0.999)
    return out


# ------------------------------------------------------------------------------------------------ main
def extract_features(mix: np.ndarray, layers: dict[str, np.ndarray], sr: int, fps: float, duration: float,
                     num_frames: int, pitch_backend: str = "auto") -> FeatureSet:
    """Everything that can be measured without knowing the song's structure (`stress` and the phase
    curves are added afterwards, once the climax and the beat grid are known)."""
    fs = FeatureSet(fps=fps, num_frames=num_frames, duration=duration, sr=sr)
    c = fs.curves

    mix_rms = dsp.framewise_rms(mix, sr, fps, num_frames)
    mix_level = dsp.percentile_active(mix_rms, PERCENTILE)
    rms_norm, fs.scales["rms"] = robust_normalize(mix_rms, PERCENTILE)
    c["rms"] = shape_envelope(rms_norm, fps, 0.005, 0.10)

    for name, (window, attack, release, floor_db) in ENERGY_LAYERS.items():
        if name not in layers:
            continue
        floor = mix_level * 10 ** (floor_db / 20)
        c[name], fs.scales[name], level = energy_curve(layers[name], sr, fps, num_frames, min_window=window,
                                                       attack=attack, release=release, floor=floor)
        fs.levels_db[name] = round(dsp.db(level, mix_level), 1) if level > 0 and mix_level > 0 else -120.0

    floors = {layer: mix_level * 10 ** (ENERGY_LAYERS[layer][3] / 20) for layer, _, _, _ in TRANSIENT_LAYERS.values()}
    for layer, smooth_hz, gap, _ in TRANSIENT_LAYERS.values():
        fs.onsets[layer] = detect_onsets(layers[layer], sr, smooth_hz, gap, floor=floors[layer]) if layer in layers else _no_onsets()
    drop_leakage(fs.onsets)
    spikes = []
    for curve, (layer, _, _, release) in TRANSIENT_LAYERS.items():
        rate_onsets(fs.onsets[layer], floors[layer])
        c[curve] = spike_curve(fs.onsets[layer]["times"], fs.onsets[layer]["strengths"], fps, num_frames, release)
        spikes.append(c[curve])
    c["transient_density"] = transient_density(spikes, fps)

    fs.novelty, fs.novelty_rate = spectral_flux(mix, sr)
    flux = dsp.aggregate(fs.novelty, fs.novelty_rate, fps, num_frames, "max")
    c["onset_flux"] = shape_envelope(robust_normalize(flux, PERCENTILE)[0], fps, 0.0, 0.04)

    timbre, fs.ranges = timbre_curves(mix, sr, fps, num_frames, mix_rms)
    c.update(timbre)

    pitch, fs.pitch = pitch_curves(layers, sr, fps, num_frames, mix_level, pitch_backend)
    c.update(pitch)

    for name in list(c):
        c[name] = np.maximum(np.nan_to_num(c[name]), 0.0) if name in ("f0_hz", "f0_hz_raw") else unit(c[name])
    return fs
