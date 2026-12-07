"""Musical time: the beat grid, song sections, the climax, and the dryer's lifecycle laid over them.

    grid      bpm, beats, downbeats            (librosa's beat tracker, then snapped to detected hits)
    sections  intro / verse / build_up / drop / breakdown / outro, each with its mean energy
    climax    the moment the track lets go, searched for between 55 % and 85 % of the way through
    phases    T_RUN < T_FAIL <= T_LATCH <= T_SOCK < T_BOOM < T_LAB <= T_TOUR <= T_RE < T_END

Any phase can be pinned (`--boom-time`, or an overrides file); the others are fitted around the pins.
"""
from __future__ import annotations

import json
import logging
import math
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import dsp
from .serializer import PHASE_KEYS, PHASE_STRICT, SECTION_LABELS, validate_phases

log = logging.getLogger(__name__)

BEAT_SR = 22050
BEAT_HOP = 512
BPM_RANGE = (60.0, 200.0)        # tempi outside this are folded by octaves
STEADY_MIN_COHERENCE = 0.45      # how well the hits must agree with one tempo for a regular grid to be used
STEADY_MAX_DRIFT = 0.08          # and how far, in beats, any stretch of the track may sit from that grid
CLIMAX_WINDOW = (0.55, 0.85)     # fraction of the track in which the automatic climax may fall
# the engine's own 50 s timeline, used as the template for how long each stage of the lifecycle takes
REF_LAB, REF_TOUR, REF_RE, REF_POST = 5.4, 11.0, 6.0, 29.0   # seconds after the blast; 29 = T_END - T_BOOM
REF_LATCH, REF_SOCK = 0.52, 0.70                              # fractions of the way from T_FAIL to T_BOOM
MIN_TOUR = 11.6                  # seconds the engine's camera tour needs between T_TOUR and T_RE


class PhaseError(ValueError):
    """Pinned phase timestamps that cannot be put in lifecycle order."""


@dataclass
class Grid:
    bpm: float = 0.0
    beats: np.ndarray = field(default_factory=lambda: np.zeros(0))
    downbeats: np.ndarray = field(default_factory=lambda: np.zeros(0))
    meter: int = 4
    regularity: float = 0.0       # 1 = perfectly even beats
    source: str = "none"          # which signal the beats were tracked on
    anchors: int = 0              # beats that sit on a detected kick or snare
    method: str = "none"          # "steady": one tempo fitted to the hits; "tracked": the beat tracker's beats
    coherence: float = 0.0        # how tightly the hits agree with the fitted tempo, 0..1 (steady grids only)


@dataclass
class Section:
    start: float
    end: float
    label: str
    energy: float


@dataclass
class Overrides:
    phases: dict[str, float] = field(default_factory=dict)
    events: list[dict] = field(default_factory=list)


@dataclass
class Structure:
    grid: Grid
    sections: list[Section]
    phases: dict[str, float]
    climax: dict                  # time, method, score, window
    phase_sources: dict[str, str]  # how each marker was chosen


# ------------------------------------------------------------------------------------------- the grid
def _fold_tempo(beats: np.ndarray, strength_at) -> np.ndarray:
    """Bring an implausibly slow or fast beat into BPM_RANGE by doubling or halving it."""
    for _ in range(3):
        if len(beats) < 4:
            break
        bpm = 60.0 / float(np.median(np.diff(beats)))
        if bpm < BPM_RANGE[0]:
            mids = 0.5 * (beats[:-1] + beats[1:])
            beats = np.sort(np.concatenate([beats, mids]))
        elif bpm > BPM_RANGE[1]:
            even, odd = beats[::2], beats[1::2]
            beats = even if strength_at(even) >= strength_at(odd) else odd
        else:
            break
    return beats


def _anchor_grid(beats: np.ndarray, hit_times: np.ndarray, hit_strengths: np.ndarray, duration: float,
                 tol: float = 0.035) -> tuple[np.ndarray, int]:
    """Rebuild the beat grid through the beats that coincide with real drum hits.

    The tracker's beats are only as fine as its 23 ms frames, and where nothing is playing it coasts at
    its own idea of the tempo. A beat that has a kick or snare within `tol` of it is an anchor and is
    moved onto that hit; the beats between two anchors are spaced evenly, and the grid is continued to
    both ends of the track at the tempo fitted through all the anchors. Returns (beats, anchor count).
    """
    period = float(np.median(np.diff(beats)))
    anchors: list[float] = []
    if len(hit_times):
        order = np.argsort(hit_times)
        ht, hs = hit_times[order], hit_strengths[order]
        lo, hi = np.searchsorted(ht, beats - tol, side="left"), np.searchsorted(ht, beats + tol, side="right")
        anchors = sorted({float(ht[i + int(np.argmax(hs[i:j]))]) for i, j in zip(lo, hi) if j > i})
    if len(anchors) < 8:                                     # too little percussion to anchor on: keep the tracker's beats
        head = float(np.median(np.diff(beats[: min(9, len(beats))])))
        tail = float(np.median(np.diff(beats[-min(9, len(beats)):])))
        before = beats[0] - head * np.arange(int(math.floor((beats[0] + 1e-6) / head)), 0, -1)
        after = beats[-1] + tail * np.arange(1, int(math.floor((duration - beats[-1] - 1e-6) / tail)) + 1)
        out = np.concatenate([before, beats, after])
        return out[(out >= 0) & (out < duration)], len(anchors)

    times, index = [anchors[0]], [0]
    for t in anchors[1:]:
        step = int(round((t - times[-1]) / period))
        if step >= 1:
            times.append(t)
            index.append(index[-1] + step)
    ta, ia = np.asarray(times), np.asarray(index)
    fit = float(np.polyfit(ia, ta, 1)[0]) if len(ta) >= 2 else period
    step = fit if 0.9 * period < fit < 1.1 * period else period
    inner = [ta[k] + (ta[k + 1] - ta[k]) * np.arange(ia[k + 1] - ia[k]) / (ia[k + 1] - ia[k]) for k in range(len(ta) - 1)]
    before = ta[0] - step * np.arange(int(math.floor((ta[0] + 1e-6) / step)), 0, -1)
    after = ta[-1] + step * np.arange(1, int(math.floor((duration - ta[-1] - 1e-6) / step)) + 1)
    out = np.concatenate([before, *inner, [ta[-1]], after])
    return out[(out >= 0) & (out < duration)], len(ta)


def _nearest_gap(sorted_or_not: np.ndarray, t: np.ndarray) -> np.ndarray:
    """Distance from each value of `t` to the closest entry of the other array (inf if it is empty)."""
    if len(sorted_or_not) == 0:
        return np.full(len(t), np.inf)
    ref = np.sort(sorted_or_not)
    j = np.clip(np.searchsorted(ref, t), 1, len(ref) - 1) if len(ref) > 1 else np.zeros(len(t), dtype=np.int64)
    return np.minimum(np.abs(ref[j] - t), np.abs(ref[j - 1] - t)) if len(ref) > 1 else np.abs(ref[0] - t)


def _steady_grid(hit_times: np.ndarray, hit_strengths: np.ndarray, period0: float, duration: float) -> tuple[np.ndarray, float, float] | None:
    """A perfectly regular grid, if the track keeps a steady tempo. Returns (beats, period, coherence).

    Every kick and snare is a clock hand: at beat period T it points at angle 2*pi*t/T. At the true tempo
    the hands all point the same way, and the length of their strength-weighted sum (0..1) says how well.
    The period is searched within 4 % of the tracker's estimate to a thousandth of a BPM, which is far
    finer than the tracker's 23 ms frames allow, and the direction of the sum gives the phase of the grid.
    The fit is accepted only if the hands also agree window by window, i.e. the tempo does not wander;
    otherwise None is returned and the caller keeps the tracker's beats.
    """
    if len(hit_times) < 16 or period0 <= 0:
        return None
    w = np.maximum(hit_strengths, 0.0)
    total = float(w.sum())
    if total <= 0:
        return None

    def resultant(bpm: np.ndarray, division: int = 1) -> np.ndarray:
        return (w[None, :] * np.exp(2j * np.pi * division * hit_times[None, :] * (bpm[:, None] / 60.0))).sum(axis=1)

    bpm0 = 60.0 / period0
    coarse = np.arange(bpm0 * 0.96, bpm0 * 1.04, 0.02)
    centre = float(coarse[int(np.argmax(np.abs(resultant(coarse))))])
    on_beat = float(abs(resultant(np.array([centre]))[0]))
    if on_beat / total < STEADY_MIN_COHERENCE:
        return None
    # Syncopated hits sit between beats but still on the sixteenth (or triplet) grid; fitting the tempo to
    # the finest grid they keep to uses every hit and is that many times sharper.
    division = next((d for d in (4, 3, 2) if float(np.max(np.abs(resultant(np.arange(centre - 0.1, centre + 0.1, 0.01), d)))) >= 0.6 * on_beat), 1)
    fine = np.arange(centre - 0.12, centre + 0.12, 0.001)
    bpm = float(fine[int(np.argmax(np.abs(resultant(fine, division))))])
    coherence = float(abs(resultant(np.array([bpm]))[0])) / total
    if coherence < STEADY_MIN_COHERENCE:
        return None
    period = 60.0 / bpm
    step = period / division
    z = resultant(np.array([bpm]), division)[0]             # all hits agree on the fine grid, on or off the beat
    # does every stretch of the track agree with the global phase?
    span, num, den = 16 * period, 0.0, 0.0
    for start in np.arange(0.0, duration, span / 2):
        m = (hit_times >= start) & (hit_times < start + span)
        if int(m.sum()) < 6:
            continue
        zj = np.sum(w[m] * np.exp(2j * np.pi * hit_times[m] / step))
        num += abs(zj) * float(np.angle(zj * np.conj(z))) ** 2
        den += abs(zj)
    if den <= 0 or math.sqrt(num / den) / (2 * math.pi * division) > STEADY_MAX_DRIFT:
        return None
    # The fine grid is placed by every hit; which of its lines is the beat is the one carrying the most
    # hits. (The direction of the beat-level sum alone would be dragged off the beat by syncopation.)
    offset = (float(np.angle(z)) / (2 * math.pi) % 1.0) * step
    lines = offset + step * np.arange(division)
    near = np.abs((hit_times[None, :] - lines[:, None] + period / 2) % period - period / 2) < min(0.03, step / 3)
    t0 = float(lines[int(np.argmax((near * w[None, :]).sum(axis=1)))]) % period
    if t0 > period - 0.025:                                 # a beat a hair before zero belongs at the start
        t0 -= period
    beats = t0 + period * np.arange(int(math.ceil((duration - t0) / period)))
    beats[0] = max(beats[0], 0.0)
    return beats[beats < duration], period, coherence


def estimate_grid(mix: np.ndarray, sr: int, duration: float, drums: np.ndarray | None = None,
                  onsets: dict[str, dict[str, np.ndarray]] | None = None) -> Grid:
    """Tempo, beats and downbeats.

    Beats come from librosa's dynamic-programming tracker, run on the drum stem when there is one worth
    the name and on the mix otherwise, and are folded into a sane tempo range. They are then refined
    against the kick and snare hits found by the onset detector, which are timed to a few milliseconds:
    if the track keeps one tempo, that tempo and its phase are fitted to the hits and the grid is exactly
    regular (`method="steady"`); if it does not, the tracker's beats are kept, anchored on the hits and
    spaced evenly between them (`method="tracked"`). The downbeat is the beat of the bar on which kicks
    and chord changes most consistently fall (4/4 is assumed).
    """
    import librosa
    from .audio_io import resample

    def level(x: np.ndarray) -> float:
        return float(np.sqrt(np.mean(np.square(x, dtype=np.float64)))) if x.size else 0.0

    use_drums = drums is not None and level(drums) > 0.05 * max(level(mix), dsp.EPS)
    src = drums if use_drums else mix
    y = resample(np.asarray(src, dtype=np.float32), sr, BEAT_SR)
    if len(y) < BEAT_SR:
        return Grid()
    oenv = librosa.onset.onset_strength(y=y, sr=BEAT_SR, hop_length=BEAT_HOP, aggregate=np.median)
    if not np.any(oenv > 0):
        return Grid()
    _, beats = librosa.beat.beat_track(onset_envelope=oenv, sr=BEAT_SR, hop_length=BEAT_HOP, units="time", trim=False)
    beats = np.asarray(beats, dtype=np.float64)
    if len(beats) < 4:
        return Grid()

    env_rate = BEAT_SR / BEAT_HOP

    def strength_at(times: np.ndarray) -> float:
        idx = np.clip(np.rint(times * env_rate).astype(np.int64), 0, len(oenv) - 1)
        return float(np.mean(oenv[idx])) if len(idx) else 0.0

    beats = _fold_tempo(beats, strength_at)
    hits_t = np.concatenate([onsets[k]["times"] for k in ("kick", "snare") if onsets and k in onsets] or [np.zeros(0)])
    hits_s = np.concatenate([onsets[k]["strengths"] for k in ("kick", "snare") if onsets and k in onsets] or [np.zeros(0)])
    steady = _steady_grid(hits_t, hits_s, float(np.median(np.diff(beats))), duration)
    if steady is not None:
        beats, period, coherence = steady
        near = _nearest_gap(hits_t, beats)
        anchors, method = int(np.sum(near <= 0.035)), "steady"
    else:
        beats, anchors = _anchor_grid(beats, hits_t, hits_s, duration)
        coherence, method = 0.0, "tracked"
        if len(beats) >= 4:
            period = float(np.median(np.diff(beats)))
    if len(beats) < 4:
        return Grid()
    ibi = np.diff(beats)
    regularity = float(np.clip(1.0 - 4.0 * np.std(ibi) / max(np.mean(ibi), dsp.EPS), 0.0, 1.0))
    bpm = round(60.0 / period, 2)

    # --- downbeats: which of the four beat positions carries the bar
    n = len(beats)
    kick_acc = np.zeros(n)
    if onsets and "kick" in onsets and len(onsets["kick"]["times"]):
        kt, ks = onsets["kick"]["times"], onsets["kick"]["strengths"]
        lo, hi = np.searchsorted(kt, beats - 0.06), np.searchsorted(kt, beats + 0.06)
        kick_acc = np.array([ks[a:b].max() if b > a else 0.0 for a, b in zip(lo, hi)])
    tonal = mix - drums if use_drums else mix
    chroma = librosa.feature.chroma_stft(y=resample(np.asarray(tonal, dtype=np.float32), sr, BEAT_SR), sr=BEAT_SR, hop_length=BEAT_HOP)
    frames = np.clip(np.rint(beats * env_rate).astype(np.int64), 0, chroma.shape[1] - 1)
    change = np.zeros(n)
    if n > 2:
        sync = np.stack([chroma[:, a:max(b, a + 1)].mean(axis=1) for a, b in zip(frames[:-1], frames[1:])], axis=1)
        norm = np.linalg.norm(sync, axis=0) + 1e-9
        cos = np.sum(sync[:, 1:] * sync[:, :-1], axis=0) / (norm[1:] * norm[:-1])
        change[1:len(cos) + 1] = np.clip(1.0 - cos, 0.0, 1.0)   # how much the harmony moved going into each beat

    def z(v: np.ndarray) -> np.ndarray:
        return (v - v.mean()) / (v.std() + 1e-9)

    accent = z(kick_acc) + z(change)
    scores = [float(np.mean(accent[p::4])) if len(accent[p::4]) else -np.inf for p in range(4)]
    phase = int(np.argmax(scores))
    return Grid(bpm=bpm, beats=beats, downbeats=beats[phase::4], meter=4, regularity=round(regularity, 3),
                source="drums" if use_drums else "mix", anchors=anchors, method=method, coherence=round(coherence, 3))


# ------------------------------------------------------------------------------------------ sections
SECTION_FEATURES = ("rms", "kick", "snare", "hihat", "bass", "vocals", "other_harm", "other_perc", "low_mid", "mid",
                    "air", "brightness", "transient_density", "guitar", "piano")
SECTION_PENALTY = 1.2            # cost of one more section, in units of one bar's total feature variance
MAX_SECTIONS = 12


def _slope(y: np.ndarray) -> float:
    """Total rise of the best straight line through `y` (positive = going up)."""
    if len(y) < 4:
        return 0.0
    x = np.linspace(-0.5, 0.5, len(y))
    return float(np.polyfit(x, y, 1)[0])


def _change_points(Z: np.ndarray, min_len: int, penalty: float) -> list[int]:
    """Optimal piecewise-constant segmentation of the rows of `Z`: the cut positions that minimise the
    summed squared deviation from each segment's mean plus `penalty` per segment (exact, O(n^2))."""
    m = len(Z)
    c1 = np.concatenate([np.zeros((1, Z.shape[1])), np.cumsum(Z, axis=0)])
    c2 = np.concatenate([[0.0], np.cumsum(np.sum(Z * Z, axis=1))])
    best = np.full(m + 1, np.inf)
    best[0] = 0.0
    prev = np.zeros(m + 1, dtype=np.int64)
    for j in range(min_len, m + 1):
        i = np.arange(0, j - min_len + 1)
        i = i[(i == 0) | (i >= min_len)]
        seg = c1[j] - c1[i]
        cost = best[i] + (c2[j] - c2[i]) - np.sum(seg * seg, axis=1) / (j - i) + penalty
        k = int(np.argmin(cost))
        best[j], prev[j] = cost[k], i[k]
    cuts, j = [], m
    while j > 0 and np.isfinite(best[j]):
        j = int(prev[j])
        if j > 0:
            cuts.append(j)
    return sorted(cuts)


def segment_sections(curves: dict[str, np.ndarray], fps: float, duration: float, grid: Grid) -> list[Section]:
    """Cut the track where its make-up changes, and name the pieces.

    The stem and band curves are averaged over each bar (each two seconds without a grid) and the bars
    are grouped into the piecewise-constant segmentation that explains them best, so a section always
    starts on a downbeat. Each section is then named from its intensity relative to the others, what it
    leads into, and where in the track it sits.
    """
    n_frames = len(curves["rms"])
    if len(grid.downbeats) >= 8:
        bar = float(np.median(np.diff(grid.downbeats)))
        inner = grid.downbeats[(grid.downbeats > 0.5 * bar) & (grid.downbeats < duration - 0.5 * bar)]
    else:
        bar = 2.0
        inner = np.arange(bar, duration - 0.5 * bar, bar)
    marks = np.concatenate([[0.0], inner, [duration]])
    edges = np.clip(np.rint(marks * fps).astype(np.int64), 0, n_frames)
    keep = np.concatenate([[True], np.diff(edges) > 0])
    marks, edges = marks[keep], edges[keep]
    names = [k for k in SECTION_FEATURES if k in curves]
    F = np.array([[curves[k][a:b].mean() for k in names] for a, b in zip(edges[:-1], edges[1:])])
    m = len(F)

    cuts: list[int] = []
    min_len = max(2, int(math.ceil(4.0 / bar)))
    if m >= 2 * min_len:
        Z = (F - F.mean(axis=0)) / (F.std(axis=0) + 0.05)
        Z[:, names.index("rms")] *= 2.0                      # loudness counts double
        # A cut saves more the longer the sections it separates, so a short track, whose sections are a
        # few bars each, gets a proportionally lower bar to clear.
        penalty = SECTION_PENALTY * float(np.clip(m / 40.0, 0.3, 1.0)) * float(np.sum(Z.var(axis=0)))
        for _ in range(12):                                  # a very busy track: raise the bar until it is readable
            cuts = _change_points(Z, min_len, penalty)
            if len(cuts) < MAX_SECTIONS:
                break
            penalty *= 1.5
    bounds = [0.0] + [float(marks[c]) for c in cuts] + [duration]
    spans = list(zip(bounds[:-1], bounds[1:]))

    def frames(a: float, b: float) -> slice:
        ia = int(round(a * fps))
        return slice(ia, max(int(round(b * fps)), ia + 2))

    rms = curves["rms"]
    slow = dsp.smooth(rms, int(round(fps)))
    # intensity: loudness first, then how busy and how bright the section is
    intensity = np.array([0.6 * rms[frames(a, b)].mean() + 0.2 * curves["transient_density"][frames(a, b)].mean()
                          + 0.2 * curves["brightness"][frames(a, b)].mean() for a, b in spans])
    n = len(spans)
    labels = ["verse"] * n
    lo_all, hi_all = float(intensity.min()), float(intensity.max())
    rel_all = (intensity - lo_all) / (hi_all - lo_all) if hi_all - lo_all > 0.05 else np.full(n, 0.5)
    first_is_intro = n > 1 and rel_all[0] < 0.6 and spans[0][1] <= 0.4 * duration
    last_is_outro = n > 1 and spans[-1][0] >= 0.5 * duration and (rel_all[-1] < 0.6 or _slope(slow[frames(*spans[-1])]) < -0.12)
    if first_is_intro:
        labels[0] = "intro"
    if last_is_outro:
        labels[-1] = "outro"
    body = [k for k in range(n) if labels[k] == "verse"]
    if body:
        lo, hi = float(intensity[body].min()), float(intensity[body].max())
        spread = hi - lo
        if spread > 0.06:                                    # otherwise the body is one level: all verse
            for k in body:
                if intensity[k] >= hi - 0.30 * spread:
                    labels[k] = "drop"
                elif intensity[k] <= lo + 0.30 * spread and k > 0:
                    labels[k] = "breakdown"

        def rise(k: int) -> float:
            sl = frames(*spans[k])
            return _slope(slow[sl]) + 0.5 * _slope(curves["transient_density"][sl]) + 0.5 * _slope(curves["brightness"][sl])

        for k in reversed(body):                             # what climbs into a drop is its build-up
            if k + 1 >= n or spans[k][1] - spans[k][0] > 45.0 or intensity[k] >= intensity[k + 1] - 0.02:
                continue
            climbing = rise(k) > 0.10
            if labels[k + 1] == "drop":
                # the loud last bars of a build are still the build, if what came before was climbing too
                tail = labels[k] == "drop" and spans[k][1] - spans[k][0] <= 8.5 and k - 1 in body and rise(k - 1) > 0.10
                if (climbing and labels[k] != "drop") or (labels[k] == "drop" and (rise(k) > 0.25 or tail)):
                    labels[k] = "build_up"
            elif labels[k + 1] == "build_up" and climbing and labels[k] != "drop":
                labels[k] = "build_up"
    merged: list[tuple[float, float, str]] = []
    for (a, b), lab in zip(spans, labels):                   # a build-up is one gesture, however it was cut
        if merged and lab == "build_up" and merged[-1][2] == "build_up":
            merged[-1] = (merged[-1][0], b, lab)
        else:
            merged.append((a, b, lab))
    return [Section(round(a, 3), round(b, 3), lab, round(float(np.clip(rms[frames(a, b)].mean(), 0, 1)), 3)) for a, b, lab in merged]


# -------------------------------------------------------------------------------------------- climax
def detect_climax(curves: dict[str, np.ndarray], fps: float, duration: float, grid: Grid, sections: list[Section],
                  onsets: dict[str, dict[str, np.ndarray]] | None = None, window: tuple[float, float] = CLIMAX_WINDOW) -> dict:
    """The moment the track lets go, searched among the downbeats between 55 % and 85 % of the track.

    A candidate scores for the step up in loudness across it, the step up in low end (the bass coming
    back is what makes a drop a drop), how loud it stays afterwards, how hard the first hit is, how much
    the passage before it was climbing, and whether a section starts there.
    """
    a, b = window[0] * duration, window[1] * duration
    n = len(curves["rms"])
    energy = dsp.smooth(curves["rms"], max(1, int(round(0.5 * fps))))
    low = dsp.smooth(np.maximum(curves["bass"], curves["kick"]), max(1, int(round(0.5 * fps))))
    flux = curves["onset_flux"]
    rise_src = (curves["brightness"] + curves["air"] + curves["transient_density"]) / 3.0
    if len(grid.downbeats) and np.any((grid.downbeats >= a) & (grid.downbeats <= b)):
        cands, kind = grid.downbeats[(grid.downbeats >= a) & (grid.downbeats <= b)], "downbeat"
    elif len(grid.beats) and np.any((grid.beats >= a) & (grid.beats <= b)):
        cands, kind = grid.beats[(grid.beats >= a) & (grid.beats <= b)], "beat"
    else:
        cands, kind = np.arange(a, b + 1e-9, max(0.1, 1.0 / fps)), "time"
    starts = np.array([s.start for s in sections])
    w = max(2, int(round(float(np.clip(0.08 * duration, 1.0, 8.0)) * fps)))
    best: tuple[float, float] | None = None
    for c in cands:
        i = int(np.clip(round(c * fps), 1, n - 2))
        before, after = slice(max(0, i - w), i), slice(i, min(n, i + w))
        contrast = float(energy[after].mean() - energy[before].mean())
        low_contrast = float(low[after].mean() - low[before].mean())
        impact = float(flux[max(0, i - int(0.06 * fps)): min(n, i + int(0.10 * fps) + 1)].max())
        build = float(np.clip(_slope(rise_src[before]), 0.0, 1.0))
        k = int(np.argmin(np.abs(starts - c)))
        at_start = abs(starts[k] - c) <= 0.3
        boundary = 1.0 if at_start and sections[k].label == "drop" else 0.5 if at_start else 0.0
        score = (0.40 * contrast + 0.40 * low_contrast + 0.20 * float(energy[after].mean()) + 0.20 * impact
                 + 0.15 * build + 0.10 * boundary)
        if best is None or score > best[0]:
            best = (score, float(c))
    score, t = best
    hits = np.concatenate([onsets[k]["times"] for k in ("kick", "snare") if onsets and k in onsets] or [np.zeros(0)])
    if len(hits):                                            # land exactly on the hit
        j = int(np.argmin(np.abs(hits - t)))
        if abs(hits[j] - t) <= 0.06:
            t = float(hits[j])
    return {"time": round(float(np.clip(t, a, b)), 3), "method": "auto", "score": round(score, 3), "candidates": kind,
            "window": [round(a, 3), round(b, 3)]}


def align_sections(sections: list[Section], climax: float, rms: np.ndarray, fps: float, grid: Grid) -> list[Section]:
    """Move the section boundary next to the climax onto it.

    Sections are cut where bar-long averages change, which can be a bar away from the hit that the
    climax detector locates exactly. If a boundary lies within two bars of the climax it is that
    boundary, so the build-up ends, and the drop starts, on T_BOOM.
    """
    if len(sections) < 2:
        return sections
    bar = float(np.median(np.diff(grid.downbeats))) if len(grid.downbeats) > 1 else 2.0
    k = int(np.argmin([abs(s.start - climax) for s in sections[1:]])) + 1
    t = round(float(climax), 3)
    least = max(0.5 * bar, 1.0)
    if abs(sections[k].start - t) > 2.05 * bar or t - sections[k - 1].start < least or sections[k].end - t < least:
        return sections

    def energy(a: float, b: float) -> float:
        ia = int(round(a * fps))
        return round(float(np.clip(rms[ia: max(int(round(b * fps)), ia + 2)].mean(), 0.0, 1.0)), 3)

    out = list(sections)
    out[k - 1] = Section(out[k - 1].start, t, out[k - 1].label, energy(out[k - 1].start, t))
    out[k] = Section(t, out[k].end, out[k].label, energy(t, out[k].end))
    return out


# -------------------------------------------------------------------------------------------- phases
def enforce_order(values: dict[str, float], duration: float, pinned: dict[str, float] | None = None,
                  gap: float | None = None) -> dict[str, float]:
    """Put a phase table in lifecycle order, moving only markers that are not pinned.

    Raises PhaseError when the pins themselves cannot be ordered. `gap` is the least distance between
    two markers that must be strictly apart.
    """
    pinned = dict(pinned or {})
    gap = min(0.25, duration / 50.0) if gap is None else gap
    end = math.floor(duration * 1000.0) / 1000.0
    for key, v in pinned.items():
        if key not in PHASE_KEYS:
            raise PhaseError(f"unknown phase '{key}'; the phases are {', '.join(PHASE_KEYS)}")
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v):
            raise PhaseError(f"{key} must be a number of seconds, got {v!r}")
        if not 0 <= v <= duration + 1e-6:
            raise PhaseError(f"{key} = {v:g} s is outside the track (0 .. {duration:.3f} s)")
    pinned.setdefault("T_END", end)                          # the lifecycle ends with the audio unless told otherwise
    need = {k: (gap if PHASE_STRICT[k] else 0.0) for k in PHASE_KEYS[1:]}

    lower, upper = {}, {}
    hi = min(pinned["T_END"], end)
    for i in range(len(PHASE_KEYS) - 1, -1, -1):
        k = PHASE_KEYS[i]
        if i < len(PHASE_KEYS) - 1:
            hi = hi - need[PHASE_KEYS[i + 1]]
        if k in pinned:
            if pinned[k] > hi + 1e-9:
                nxt = PHASE_KEYS[i + 1] if i < len(PHASE_KEYS) - 1 else "the end of the track"
                raise PhaseError(f"{k} = {pinned[k]:g} s is too late: it must come before {nxt} ({hi:.3f} s at the latest)")
            hi = pinned[k]
        upper[k] = hi
    lo = 0.0
    for i, k in enumerate(PHASE_KEYS):
        lo = lo + need[k] if i else 0.0
        if k in pinned:
            if pinned[k] < lo - 1e-9:
                prev = PHASE_KEYS[i - 1]
                raise PhaseError(f"{k} = {pinned[k]:g} s is too early: it must come {'after' if PHASE_STRICT.get(k) else 'at or after'} "
                                 f"{prev}, which cannot be before {lo - need[k]:.3f} s")
            lo = pinned[k]
        lower[k] = lo
    out, prev = {}, None
    for k in PHASE_KEYS:
        lo = lower[k] if prev is None else max(lower[k], out[prev] + need[k])
        v = pinned[k] if k in pinned else float(np.clip(values.get(k, lo), lo, upper[k]))
        out[k] = round(v, 3) if k != "T_END" else math.floor(v * 1000.0 + 1e-6) / 1000.0
        prev = k
    errors = validate_phases(out, duration)
    if errors:                                               # only reachable if rounding closed a gap
        raise PhaseError("; ".join(errors))
    return out


def _nearest(marks: np.ndarray, t: float, tol: float) -> float:
    if len(marks) == 0:
        return t
    j = int(np.argmin(np.abs(marks - t)))
    return float(marks[j]) if abs(marks[j] - t) <= tol else t


def map_phases(duration: float, grid: Grid, sections: list[Section], climax_time: float,
               pinned: dict[str, float] | None = None) -> tuple[dict[str, float], dict[str, str]]:
    """Lay the dryer's lifecycle over the song. Returns (phases, how each one was chosen)."""
    pinned = dict(pinned or {})
    why: dict[str, str] = {}
    beat = float(np.median(np.diff(grid.beats))) if len(grid.beats) > 1 else 0.0
    down, beats = grid.downbeats, grid.beats
    boom = float(pinned.get("T_BOOM", climax_time))
    v: dict[str, float] = {"T_BOOM": boom, "T_END": duration}
    why["T_BOOM"] = "climax"
    why["T_END"] = "end of the audio"

    # --- before the blast: self test, running, the failure cascade
    cap = min(0.15 * duration, 0.5 * boom)
    if sections and sections[0].label == "intro" and 0 < sections[0].end <= cap:
        v["T_RUN"], why["T_RUN"] = sections[0].end, "end of the intro"
    else:
        v["T_RUN"], why["T_RUN"] = min(max(0.05 * duration, 1.0), cap), "5 % of the track"
        snapped = _nearest(down, v["T_RUN"], 2 * beat)
        if 0 < snapped <= cap:
            v["T_RUN"], why["T_RUN"] = snapped, "downbeat near 5 % of the track"
    run = float(pinned.get("T_RUN", v["T_RUN"]))
    lead = max(boom - run, 0.0)
    # the failure cascade is the section that leads into the climax, when that section is a usable length
    before = next((s for s in sections if abs(s.end - boom) <= max(2 * beat, 0.5) and s.label != "intro"), None)
    if before is not None and before.start > run and 6.0 <= boom - before.start <= min(40.0, 0.6 * lead):
        v["T_FAIL"] = before.start
        why["T_FAIL"] = "start of the build-up into the climax" if before.label == "build_up" else "start of the section leading into the climax"
    else:
        length = float(np.clip(0.38 * lead, min(8.0, 0.5 * lead), 32.0))
        v["T_FAIL"], why["T_FAIL"] = boom - length, "38 % of the run-up before the climax"
        snapped = _nearest(down, v["T_FAIL"], 2 * beat)
        if run < snapped < boom:
            v["T_FAIL"], why["T_FAIL"] = snapped, "downbeat, about 38 % of the run-up before the climax"
    fail = float(pinned.get("T_FAIL", v["T_FAIL"]))
    for key, frac in (("T_LATCH", REF_LATCH), ("T_SOCK", REF_SOCK)):
        t = fail + frac * (boom - fail)
        snapped = _nearest(beats, t, 0.5 * beat)
        v[key] = snapped if fail <= snapped < boom else t
        why[key] = f"{frac:.0%} of the way through the failure cascade" + (", on a beat" if v[key] != t else "")

    # --- after the blast: settle, callouts, camera tour, reassembly
    rest = max(duration - boom, 0.0)
    k = min(1.0, rest / REF_POST)
    v["T_LAB"], why["T_LAB"] = boom + REF_LAB * k, "parts settled after the blast"
    v["T_TOUR"], why["T_TOUR"] = boom + REF_TOUR * k, "callouts shown"
    re_len = REF_RE * k
    why["T_RE"] = "reassembly before the end"
    if rest > REF_POST:
        longest = min(12.0, rest - REF_TOUR - MIN_TOUR)
        outro = sections[-1] if sections and sections[-1].label == "outro" else None
        if outro is not None and REF_RE <= duration - outro.start <= longest:
            re_len, why["T_RE"] = duration - outro.start, "start of the outro"
        else:
            target = duration - float(np.clip(0.12 * rest, REF_RE, max(REF_RE, longest)))
            snapped = _nearest(down, target, 2 * beat)
            if REF_RE <= duration - snapped <= max(REF_RE, longest):
                re_len, why["T_RE"] = duration - snapped, "downbeat ahead of the end"
            else:
                re_len = duration - target
    v["T_RE"] = duration - re_len

    for key in pinned:
        why[key] = "pinned"
    if "T_BOOM" not in pinned:                               # the climax is the anchor: the rest is fitted around it
        try:
            return enforce_order(v, duration, {**pinned, "T_BOOM": boom}), why
        except PhaseError:
            pass                                             # it cannot stand exactly there; let it move the least it must
    return enforce_order(v, duration, pinned), why


# ----------------------------------------------------------------------------------------- overrides
def load_overrides(source: str | Path | dict | None) -> Overrides:
    """Read an overrides file: `{"phases": {"T_BOOM": 61.5, ...}, "events": [{"t": 12.0, "label": "..."}]}`.
    Phase keys may also sit at the top level. Anything else is rejected rather than ignored."""
    if source is None:
        return Overrides()
    if isinstance(source, dict):
        data, origin = source, "overrides"
    else:
        path = Path(source).expanduser()
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            raise PhaseError(f"overrides file not found: {path}") from None
        except json.JSONDecodeError as exc:
            raise PhaseError(f"overrides file {path} is not valid JSON: {exc}") from None
        origin = str(path)
    if not isinstance(data, dict):
        raise PhaseError(f"{origin}: expected a JSON object")
    if not isinstance(data.get("phases") or {}, dict):
        raise PhaseError(f"{origin}: 'phases' must be an object")
    phases = dict(data.get("phases") or {})
    for key, value in data.items():
        if key in PHASE_KEYS:
            phases[key] = value
        elif key not in ("phases", "events") and not key.startswith(("_", "$", "comment")):
            raise PhaseError(f"{origin}: unknown key '{key}' (expected 'phases', 'events' or a phase name)")
    for key, value in phases.items():
        if key not in PHASE_KEYS:
            raise PhaseError(f"{origin}: unknown phase '{key}'; the phases are {', '.join(PHASE_KEYS)}")
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
            raise PhaseError(f"{origin}: {key} must be a number of seconds, got {value!r}")
    events = data.get("events") or []
    if not isinstance(events, list):
        raise PhaseError(f"{origin}: 'events' must be an array")
    for i, e in enumerate(events):
        if not isinstance(e, dict) or not isinstance(e.get("t"), (int, float)) or isinstance(e.get("t"), bool) or not math.isfinite(e["t"]):
            raise PhaseError(f"{origin}: events[{i}] needs a numeric 't' (seconds)")
    return Overrides({k: float(x) for k, x in phases.items()}, [dict(e) for e in events])


def analyse_structure(mix: np.ndarray, sr: int, duration: float, fps: float, curves: dict[str, np.ndarray],
                      onsets: dict[str, dict[str, np.ndarray]], drums: np.ndarray | None = None,
                      boom_time: float | None = None, overrides: Overrides | None = None) -> Structure:
    """Grid, sections, climax and phases in one call. `boom_time` beats an overrides file's T_BOOM."""
    overrides = overrides or Overrides()
    pinned = dict(overrides.phases)
    grid = estimate_grid(mix, sr, duration, drums, onsets)
    sections = segment_sections(curves, fps, duration, grid)
    if boom_time is not None:
        if "T_BOOM" in pinned and abs(pinned["T_BOOM"] - boom_time) > 1e-6:
            log.warning("--boom-time %.3f overrides T_BOOM = %.3f from the overrides file", boom_time, pinned["T_BOOM"])
        pinned["T_BOOM"] = float(boom_time)
        climax = {"time": round(float(boom_time), 3), "method": "boom_time"}
    elif "T_BOOM" in pinned:
        climax = {"time": round(pinned["T_BOOM"], 3), "method": "override"}
    else:
        climax = detect_climax(curves, fps, duration, grid, sections, onsets)
        sections = align_sections(sections, climax["time"], curves["rms"], fps, grid)
    phases, why = map_phases(duration, grid, sections, climax["time"], pinned)
    return Structure(grid, sections, phases, climax, why)


assert set(SECTION_LABELS) == {"intro", "verse", "build_up", "drop", "breakdown", "outro"}
