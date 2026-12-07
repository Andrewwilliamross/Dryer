"""Small signal-processing primitives shared by the analysis modules.

Everything here is plain NumPy/SciPy and deterministic. The one convention that matters: output frame `i`
of a curve describes the audio in `[i / fps, (i + 1) / fps)`, which is how the engine reads it back
(`frames[floor(t * fps)]`).
"""
from __future__ import annotations

import math

import numpy as np
from scipy import signal

EPS = 1e-12


# -------------------------------------------------------------------------------------------- filters
def butter_sos(btype: str, cutoff, sr: float, order: int = 4) -> np.ndarray:
    """Butterworth filter as second-order sections. `cutoff` is Hz, or (low, high) for a band."""
    nyq = sr / 2
    if np.ndim(cutoff):
        lo, hi = float(cutoff[0]), min(float(cutoff[1]), nyq * 0.999)
        if lo >= hi:
            raise ValueError(f"empty band {cutoff} at sample rate {sr}")
        return signal.butter(order, [lo, hi], btype=btype, fs=sr, output="sos")
    return signal.butter(order, min(float(cutoff), nyq * 0.999), btype=btype, fs=sr, output="sos")


def zero_phase(x: np.ndarray, sos: np.ndarray) -> np.ndarray:
    """Forward-backward filtering: no phase shift, so transients stay where they are in time."""
    if x.size < 64:
        return np.zeros_like(x, dtype=np.float32)
    return signal.sosfiltfilt(sos, x.astype(np.float64)).astype(np.float32)


def band_filter(x: np.ndarray, sr: float, low: float | None = None, high: float | None = None, order: int = 4) -> np.ndarray:
    """Zero-phase Butterworth: low-pass below `high`, high-pass above `low`, or the band between them."""
    if low is None and high is None:
        return x.astype(np.float32)
    if low is None:
        return zero_phase(x, butter_sos("lowpass", high, sr, order))
    if high is None or high >= sr / 2:
        return zero_phase(x, butter_sos("highpass", low, sr, order))
    return zero_phase(x, butter_sos("bandpass", (low, high), sr, order))


# ------------------------------------------------------------------------------------- frame alignment
def num_frames_for(duration: float, fps: float) -> int:
    """`ceil(duration * fps)`, written the way a consumer of the JSON would compute it."""
    return max(1, math.ceil(duration * fps))


def frame_edges(n_samples: int, sr: float, fps: float, num_frames: int) -> np.ndarray:
    """Sample index where each frame starts, plus the end of the last one; clipped to the audio."""
    edges = np.rint(np.arange(num_frames + 1, dtype=np.float64) * sr / fps).astype(np.int64)
    return np.clip(edges, 0, n_samples)


def framewise_rms(x: np.ndarray, sr: float, fps: float, num_frames: int, min_window: float = 0.0) -> np.ndarray:
    """RMS of `x` over each output frame. With `min_window` (seconds) the window is widened symmetrically
    around the frame when a frame is shorter than that, which keeps low-frequency signals from rippling."""
    n = len(x)
    csum = np.concatenate([[0.0], np.cumsum(np.square(x, dtype=np.float64))])
    edges = frame_edges(n, sr, fps, num_frames)
    a, b = edges[:-1].copy(), edges[1:].copy()
    want = int(round(min_window * sr))
    if want > 0:
        grow = np.maximum(0, want - (b - a))
        a = np.clip(a - grow // 2, 0, n)
        b = np.clip(b + (grow - grow // 2), 0, n)
    count = np.maximum(b - a, 1)
    return np.sqrt(np.maximum(csum[b] - csum[a], 0.0) / count)


def aggregate(values: np.ndarray, rate: float, fps: float, num_frames: int, how: str = "mean", t0: float = 0.0) -> np.ndarray:
    """Bring a curve sampled at `rate` Hz (sample j at time t0 + j / rate) onto the output frame grid.

    how="mean" averages the samples inside each frame, "max" keeps the largest (so a spike survives any
    fps), "interp" reads the curve at each frame's centre. Frames that contain no sample are interpolated.
    """
    values = np.asarray(values, dtype=np.float64)
    out = np.zeros(num_frames)
    if values.size == 0:
        return out
    t = t0 + np.arange(values.size) / rate
    centres = (np.arange(num_frames) + 0.5) / fps
    interp = np.interp(centres, t, values)
    if how == "interp":
        return interp
    idx = np.floor(t * fps + 1e-9).astype(np.int64)
    ok = (idx >= 0) & (idx < num_frames)
    idx, v = idx[ok], values[ok]
    count = np.bincount(idx, minlength=num_frames)
    if how == "mean":
        out = np.bincount(idx, weights=v, minlength=num_frames) / np.maximum(count, 1)
    elif how == "max":
        np.maximum.at(out, idx, v)
    else:
        raise ValueError(f"unknown aggregation {how!r}")
    return np.where(count > 0, out, interp)


# ------------------------------------------------------------------------------------------ smoothing
def follower(x: np.ndarray, rate: float, attack: float = 0.0, release: float = 0.1) -> np.ndarray:
    """Attack/release envelope follower (time constants in seconds; 0 means instantaneous)."""
    x = np.asarray(x, dtype=np.float64)
    if x.size == 0:
        return x
    ka = 0.0 if attack <= 0 else math.exp(-1.0 / (attack * rate))
    kr = 0.0 if release <= 0 else math.exp(-1.0 / (release * rate))
    out = np.empty_like(x)
    y = 0.0
    for i, v in enumerate(x.tolist()):
        k = ka if v > y else kr
        y = v + (y - v) * k
        out[i] = y
    return out


def smooth(x: np.ndarray, n: int) -> np.ndarray:
    """Hann-weighted moving average over `n` samples, with the edges held (no dip towards zero)."""
    n = int(n)
    if n <= 1 or len(x) == 0:
        return np.asarray(x, dtype=np.float64)
    w = np.hanning(n + 2)[1:-1]
    w /= w.sum()
    pad = n // 2
    xp = np.pad(np.asarray(x, dtype=np.float64), (pad, n - 1 - pad), mode="edge")
    return np.convolve(xp, w, mode="valid")


def median_filter(x: np.ndarray, n: int) -> np.ndarray:
    n = int(n) | 1
    if n <= 1 or len(x) < 3:
        return np.asarray(x, dtype=np.float64)
    return signal.medfilt(np.asarray(x, dtype=np.float64), min(n, (len(x) - 1) | 1))


# ------------------------------------------------------------------------------------------ envelopes
def fine_envelope(x: np.ndarray, sr: float, hop: int, smooth_hz: float | None = None) -> tuple[np.ndarray, float]:
    """Mean absolute value over blocks of `hop` samples, optionally low-passed (zero phase).
    Returns (envelope, its sample rate); sample j covers [j * hop, (j + 1) * hop)."""
    n = len(x) // hop
    if n == 0:
        return np.zeros(1), sr / hop
    env = np.abs(x[: n * hop].astype(np.float64)).reshape(n, hop).mean(axis=1)
    rate = sr / hop
    if smooth_hz and n > 32 and smooth_hz < rate / 2:
        env = np.maximum(signal.sosfiltfilt(signal.butter(2, smooth_hz, fs=rate, output="sos"), env), 0.0)
    return env, rate


def pick_peaks(x: np.ndarray, rate: float, min_gap: float, threshold: float, prominence: float | None = None) -> np.ndarray:
    """Indices of local maxima at least `min_gap` seconds apart and above `threshold`."""
    if len(x) < 3:
        return np.zeros(0, dtype=np.int64)
    peaks, _ = signal.find_peaks(x, height=threshold, distance=max(1, int(round(min_gap * rate))),
                                 prominence=prominence)
    return peaks.astype(np.int64)


def percentile_active(x: np.ndarray, q: float, rel_floor: float = 1e-3) -> float:
    """`q`-th percentile of the samples that are not silence (above `rel_floor` of the peak)."""
    x = np.asarray(x, dtype=np.float64)
    if x.size == 0:
        return 0.0
    peak = float(np.max(x))
    if not np.isfinite(peak) or peak <= EPS:
        return 0.0
    active = x[x > peak * rel_floor]
    return float(np.percentile(active, q)) if active.size >= 8 else peak


def db(x: float, ref: float = 1.0) -> float:
    return 20.0 * math.log10(max(float(x), EPS) / max(float(ref), EPS))


def smoothstep(a: float, b: float, x):
    if b <= a:
        return (np.asarray(x) >= b).astype(np.float64)
    u = np.clip((np.asarray(x, dtype=np.float64) - a) / (b - a), 0.0, 1.0)
    return u * u * (3 - 2 * u)
