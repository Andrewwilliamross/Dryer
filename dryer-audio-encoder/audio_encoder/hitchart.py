"""The hit chart: every hit of the song, lane by lane, as a note chart.

`novelty_events` keeps the moments that stand out (40 a minute by default), which is right for a fault log and
wrong for choreography: a repeated kick, a run of hi-hats or a chopped vocal is exactly what it throws away.
The hit chart keeps them all. Six lanes, each a time-ordered list of

    {"t": seconds (to the millisecond), "vel": 0..1, "dur": seconds the hit sustains before it has decayed}

    kick        low band of the drum stem; the beater's click, which lands in the bands above, is not a hit there
    snare       mid band of the drum stem, without kick clicks
    hihat       high band of the drum stem, without kick clicks and without the sizzle of a snare struck at the
                same moment (a hat played together with a snare survives when it adds clearly more than sizzle)
    bass_note   note onsets and sub punches of the bass stem
    vocal_chop  onsets of the vocal stem: chops, syllables that start hard, phrase entrances
    perc_stab   sharp hits that are not drums: the percussive part of the `other` stem (clanks, clicks) and
                hard-edged attacks of the stem as a whole (synth stabs)

Times come from the onset detector's 2.5 ms envelope, interpolated to where the attack is halfway up, so they
are good to a millisecond or two and are not quantised to the frame rate of the curves. `vel` is the size of
the attack relative to the strong hits of the same lane, compressed (a hit at a quarter of the level is not a
quarter as visible). Nothing is capped unless a ceiling is asked for; then the weakest hits go first.
"""
from __future__ import annotations

import numpy as np

from . import dsp
from .serializer import HIT_LANES
from .features import FINE_RATE, _nearest, detect_onsets, drop_leakage

LANES = HIT_LANES

# lane -> (layer, envelope smoothing Hz, minimum gap s, minimum rise, noise floor dB re the mix, longest dur s)
LANE_SPEC: dict[str, tuple[str, float, float, float, float, float]] = {
    "kick": ("kick", 45.0, 0.070, 0.20, -45.0, 0.60),
    "snare": ("snare", 90.0, 0.060, 0.20, -50.0, 0.50),
    "hihat": ("hihat", 120.0, 0.035, 0.18, -55.0, 0.40),
    "bass_note": ("bass", 45.0, 0.090, 0.25, -45.0, 2.00),
    "vocal_chop": ("vocals", 40.0, 0.110, 0.30, -40.0, 2.00),
    "perc_stab": ("other_perc", 90.0, 0.060, 0.35, -50.0, 0.80),
}
STAB = (60.0, 0.080, 0.60, -40.0)   # the `other` stem as a whole: only a hard attack is a stab
COINCIDE = 0.020                    # s: two hits this close are one stroke heard in two bands
CLICK_LEAD = 0.045                  # s: how far a kick's click may come before the low band's attack
BALANCE_GAP_DB = 10.0               # snare-band / hat-band balance: the two kinds of stroke must differ by this much
RING_RATIO = 1.6                    # ...and a snare must ring this many times longer than a click
BLEED_VEL = 0.5                     # a stab on a drum stroke must be at least this strong to be its own hit
MERGE = 0.030                       # s: stab and percussive detections of the same hit
VEL_POWER = 0.6
VEL_FLOOR = 0.05
DECAY_TO = 0.30                     # a hit lasts until its envelope is back to this share of its rise
MIN_DUR = 0.015


def _split(x: np.ndarray, least: int = 4) -> tuple[float, float, float] | None:
    """Otsu's threshold of a one-dimensional sample: (threshold, mean below, mean above), or None when one
    side would hold fewer than `least` values."""
    x = np.sort(np.asarray(x, dtype=np.float64))
    n = len(x)
    if n < 2 * least:
        return None
    c = np.cumsum(x)
    k = np.arange(least, n - least + 1)
    lo, hi = c[k - 1] / k, (c[-1] - c[k - 1]) / (n - k)
    i = int(np.argmax(k * (n - k) * (hi - lo) ** 2))
    return 0.5 * (x[k[i] - 1] + x[k[i]]), float(lo[i]), float(hi[i])


def _partner(times: np.ndarray, other: np.ndarray, before: float, after: float) -> np.ndarray:
    """For each of `times`, the index of the nearest of `other` that is no more than `before` s earlier or
    `after` s later, or -1."""
    if len(times) == 0 or len(other) == 0:
        return np.full(len(times), -1, dtype=np.int64)
    j = _nearest(other, times)
    d = other[j] - times
    return np.where((d >= -before) & (d <= after), j, -1)


def _drop(f: dict, gone: np.ndarray) -> None:
    for key in [k for k, v in f.items() if isinstance(v, np.ndarray)]:
        f[key] = f[key][~gone]


def attribute_strokes(found: dict[str, dict[str, np.ndarray]]) -> dict[str, int]:
    """One stroke, one lane (in place; `found` holds kick, snare and hihat, each with times, jumps and durs).

    A drum is heard in more than one band. A kick's beater click is a short hit in the bands above it; a
    snare or clap puts sizzle in the hi-hat band; an open hat has a body in the snare band. The hits are told
    apart by what distinguishes them in the track at hand, found by splitting the strokes into two groups:

      snare band and hat band together    by the balance of the two bands: where the snare band dominates it
                                          is a snare (or a click) and the hat is its sizzle, where the hat band
                                          does it is a hat and the snare-band hit is its body
      snare band and kick together        by how long the snare band rings: a click is over in about 20 ms, a
                                          snare or clap layered on the kick lasts several times longer

    A split only counts when the two groups are clearly apart; otherwise the hits are left where they are (a
    kit in which every kick carries the same snare has nothing to separate). Lastly a kick is timed by its
    click when it has one: the low band's attack lags the stroke by some 20 ms.
    """
    k, s, h = found["kick"], found["snare"], found["hihat"]
    n0 = {name: len(found[name]["times"]) for name in ("snare", "hihat")}
    upper = np.sort(np.concatenate([s["times"], h["times"]]))            # before anything is removed: clicks included
    report = {"snare_was_hat_body": 0, "hihat_was_sizzle_or_click": 0, "snare_was_kick_click": 0, "kick_timed_by_click": 0}

    # --- hat or snare?
    sp = _partner(s["times"], h["times"], COINCIDE / 2, COINCIDE / 2)
    both = sp >= 0
    if int(both.sum()):
        balance = 20 * np.log10(np.maximum(s["jumps"][both], dsp.EPS) / np.maximum(h["jumps"][sp[both]], dsp.EPS))
        cut = _split(balance)
        if cut and cut[2] - cut[1] >= BALANCE_GAP_DB:
            is_hat = balance < cut[0]
            s_gone = np.zeros(len(s["times"]), dtype=bool)
            s_gone[np.nonzero(both)[0][is_hat]] = True
            h_gone = np.zeros(len(h["times"]), dtype=bool)
            h_gone[sp[both][~is_hat]] = True
            _drop(s, s_gone)
            _drop(h, h_gone)
            report["snare_was_hat_body"], report["hihat_was_sizzle_or_click"] = int(s_gone.sum()), int(h_gone.sum())

    # --- click or snare? (the kick's low-band attack comes after its click)
    kp = _partner(s["times"], k["times"], 0.010, CLICK_LEAD)
    on_kick = kp >= 0
    if int(on_kick.sum()):
        ring = np.log(np.maximum(s["durs"][on_kick], 1e-3))
        cut = _split(ring)
        if cut and cut[2] - cut[1] >= np.log(RING_RATIO):
            click = ring < cut[0]
        else:                                                            # nothing to tell them apart by: the level rule
            click = s["jumps"][on_kick] < 10 ** (-12 / 20) * k["jumps"][kp[on_kick]]
        gone = np.zeros(len(s["times"]), dtype=bool)
        gone[np.nonzero(on_kick)[0][click]] = True
        _drop(s, gone)
        report["snare_was_kick_click"] = int(gone.sum())
    # a click seen only in the hat band: far weaker than the hats that stand alone
    hk = _partner(h["times"], k["times"], 0.010, CLICK_LEAD) >= 0
    if int(hk.sum()) and int((~hk).sum()) >= 4:
        gone = hk & (h["jumps"] < 0.25 * float(np.median(h["jumps"][~hk])))
        _drop(h, gone)
        report["hihat_was_sizzle_or_click"] += int(gone.sum())

    # --- the kick is where its click is
    if len(upper) and len(k["times"]):
        j = _partner(k["times"], upper, CLICK_LEAD, 0.005)
        # the earliest upper-band onset of the stroke
        for i in np.nonzero(j >= 0)[0]:
            a = j[i]
            while a > 0 and k["times"][i] - upper[a - 1] <= CLICK_LEAD:
                a -= 1
            k["times"][i] = min(k["times"][i], upper[a])
        report["kick_timed_by_click"] = int((j >= 0).sum())
    report["snare_kept"], report["hihat_kept"] = len(s["times"]), len(h["times"])
    report["snare_found"], report["hihat_found"] = n0["snare"], n0["hihat"]
    return report


def _durations(x: np.ndarray, sr: int, smooth_hz: float, times: np.ndarray, longest: float) -> np.ndarray:
    """How long each hit sustains: from its attack to where the envelope has fallen back to DECAY_TO of the
    rise, cut short by the next hit of the lane and by `longest`."""
    hop = max(1, int(round(sr / FINE_RATE)))
    env, rate = dsp.fine_envelope(x, sr, hop, min(smooth_hz, 40.0))
    out = np.full(len(times), MIN_DUR)
    n = len(env)
    for k, t in enumerate(times):
        i = int(np.clip(round(t * rate), 0, n - 1))
        end = min(n, i + int(round(longest * rate)) + 1)
        if k + 1 < len(times):
            end = min(end, max(i + 2, int(round(times[k + 1] * rate))))
        seg = env[i:end]
        if len(seg) < 2:
            continue
        base = float(env[max(0, i - int(round(0.03 * rate))):i + 1].min())
        pk = int(np.argmax(seg[: max(2, int(round(0.08 * rate)))]))
        level = base + DECAY_TO * (float(seg[pk]) - base)
        below = np.nonzero(seg[pk:] < level)[0]
        j = pk + (int(below[0]) if len(below) else len(seg) - pk)
        out[k] = max(MIN_DUR, min(longest, (i + j) / rate - t))
    return out


def _velocities(jumps: np.ndarray, floor: float) -> np.ndarray:
    if len(jumps) == 0:
        return jumps
    top = max(float(np.percentile(jumps, 95)), floor, dsp.EPS)
    return np.clip(jumps / top, 0.0, 1.0) ** VEL_POWER


def build_hit_chart(layers: dict[str, np.ndarray], stems: dict[str, np.ndarray], sr: int, duration: float,
                    mix_level: float, max_per_minute: float | None = None) -> tuple[dict[str, list[dict]], dict]:
    """(hit_chart, a summary for meta). `layers` as from stems.decompose, `stems` the separated stems."""
    found: dict[str, dict[str, np.ndarray]] = {}
    for lane, (layer, smooth_hz, gap, rise, floor_db, _) in LANE_SPEC.items():
        floor = mix_level * 10 ** (floor_db / 20)
        found[lane] = detect_onsets(layers[layer], sr, smooth_hz, gap, rise, floor) if layer in layers else \
            {"times": np.zeros(0), "jumps": np.zeros(0), "strengths": np.zeros(0)}

    # one stroke, one lane
    n_kick = len(found["kick"]["times"])
    drop_leakage(found, pairs=(("kick", "snare"),))        # a snare's thump in the kick band
    for lane in ("kick", "snare", "hihat"):
        layer, smooth_hz, _, _, _, longest = LANE_SPEC[lane]
        f = found[lane]
        f["durs"] = _durations(layers[layer], sr, smooth_hz, f["times"], longest) if layer in layers and len(f["times"]) else np.zeros(0)
    suppressed = {"kick_was_snare_thump": n_kick - len(found["kick"]["times"]), **attribute_strokes(found)}
    # ...and a drum that bled into the `other` stem is not a stab
    drums = np.sort(np.concatenate([found[k]["times"] for k in ("kick", "snare", "hihat")]))

    # stabs: hard attacks of everything that is neither drums, bass nor voice, merged with the percussive layer's hits
    rest = [stems[k] for k in ("other", "guitar", "piano") if k in stems]
    whole = np.sum(rest, axis=0) if len(rest) > 1 else rest[0] if rest else None
    if whole is not None and float(np.max(np.abs(whole))) > 1e-6:
        s_hz, s_gap, s_rise, s_db = STAB
        stab = detect_onsets(whole, sr, s_hz, s_gap, s_rise, mix_level * 10 ** (s_db / 20))
        p = found["perc_stab"]
        if len(stab["times"]):
            # jumps of the two detectors are on different scales; each is put on its own lane's before merging
            pv, sv = _velocities(p["jumps"], 0.0), _velocities(stab["jumps"], 0.0)
            if len(p["times"]):
                near = _nearest(p["times"], stab["times"])
                dup = np.abs(p["times"][near] - stab["times"]) <= MERGE
                np.maximum.at(pv, near[dup], sv[dup])
            else:
                dup = np.zeros(len(stab["times"]), dtype=bool)
            t = np.concatenate([p["times"], stab["times"][~dup]])
            v = np.concatenate([pv, sv[~dup]])
            order = np.argsort(t, kind="stable")
            found["perc_stab"] = {"times": t[order], "jumps": v[order], "strengths": v[order], "rated": True}

    chart: dict[str, list[dict]] = {}
    for lane, (layer, smooth_hz, _, _, floor_db, longest) in LANE_SPEC.items():
        f = found[lane]
        times = f["times"]
        ok = (times >= 0.0) & (times <= duration)
        times = times[ok]
        vel = f["jumps"][ok] if f.get("rated") else _velocities(f["jumps"][ok], mix_level * 10 ** (floor_db / 20) * 0.5)
        keep = vel >= VEL_FLOOR
        if lane == "perc_stab" and len(drums) and len(times):
            keep &= ~((np.abs(drums[_nearest(drums, times)] - times) <= COINCIDE) & (vel < BLEED_VEL))
        times, vel = times[keep], vel[keep]
        if lane == "kick" and len(times):                    # retimed by their clicks: still in order, but make sure
            order = np.argsort(times, kind="stable")
            times, vel = times[order], vel[order]
        if len(times) > 1:                                    # two detections of one hit: the stronger stays
            keep = np.ones(len(times), dtype=bool)
            last = 0
            for i in range(1, len(times)):
                if times[i] - times[last] < COINCIDE:
                    if vel[i] > vel[last]:
                        keep[last] = False
                        last = i
                    else:
                        keep[i] = False
                else:
                    last = i
            times, vel = times[keep], vel[keep]
        source = whole if lane == "perc_stab" and whole is not None else layers.get(layer)
        durs = _durations(source, sr, smooth_hz, times, longest) if source is not None and len(times) else np.zeros(0)
        chart[lane] = [{"t": float(t), "vel": float(v), "dur": float(d)} for t, v, d in zip(times, vel, durs)]

    total = sum(len(v) for v in chart.values())
    limit = int(round(max_per_minute * duration / 60.0)) if max_per_minute and max_per_minute > 0 else None
    if limit is not None and total > limit:
        cut = sorted((h["vel"] for v in chart.values() for h in v), reverse=True)[limit - 1] if limit > 0 else 2.0
        chart = {k: [h for h in v if h["vel"] >= cut] for k, v in chart.items()}
        total = sum(len(v) for v in chart.values())
    summary = {"lanes": {k: len(v) for k, v in chart.items()}, "total": total,
               "per_minute": round(total * 60.0 / max(duration, 1e-9), 1), "resolution_ms": round(1000.0 / FINE_RATE, 2),
               "ceiling_per_minute": max_per_minute if limit is not None else None, "suppressed": suppressed}
    return chart, summary


def beats_on_chart(chart: dict[str, list[dict]], beats, tolerance: float = 0.035) -> float:
    """Share of the grid's beats that land on a kick or snare of the chart (0..1): how well the two agree."""
    hits = np.sort(np.asarray([h["t"] for lane in ("kick", "snare") for h in chart.get(lane, [])], dtype=np.float64))
    beats = np.asarray(beats, dtype=np.float64)
    if len(hits) == 0 or len(beats) == 0:
        return 0.0
    return float(np.mean(np.abs(hits[_nearest(hits, beats)] - beats) <= tolerance))
