"""Signal conditioning and export: robust normalisation, envelope shaping, schema validation, compact JSON.

The contract of `audio_data.json` lives in this file: `validate_package` is the definition of a valid
package, and `write_package` refuses to write anything that does not pass it.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
from typing import Any

import numpy as np

from .dsp import EPS, follower, percentile_active

DECIMALS = 3

TOP_LEVEL_KEYS = ("meta", "phases", "grid", "sections", "novelty_events", "hit_chart", "tag_curves", "curves", "suggested_3d_bindings")
META_KEYS = ("bpm", "duration", "fps", "num_frames", "sample_rate", "stem_model", "tags_backend", "pitch_backend")

# Lifecycle markers in order, and whether each must be strictly after the one before it:
#   0 <= T_RUN < T_FAIL <= T_LATCH <= T_SOCK < T_BOOM < T_LAB <= T_TOUR <= T_RE < T_END
PHASE_KEYS = ("T_RUN", "T_FAIL", "T_LATCH", "T_SOCK", "T_BOOM", "T_LAB", "T_TOUR", "T_RE", "T_END")
PHASE_STRICT = {"T_FAIL": True, "T_LATCH": False, "T_SOCK": False, "T_BOOM": True,
                "T_LAB": True, "T_TOUR": False, "T_RE": False, "T_END": True}

CORE_CURVES = ("rms", "kick", "snare", "hihat", "bass", "vocals", "other_perc", "other_harm", "low_mid", "mid", "air",
               "kick_transient", "snare_transient", "hihat_transient", "perc_transient", "onset_flux",
               "brightness", "rolloff", "pitch_norm", "f0_hz", "stress")
HZ_CURVES = ("f0_hz", "f0_hz_raw")          # in Hertz: finite and non-negative; every other curve is 0..1
SECTION_LABELS = ("intro", "verse", "build_up", "drop", "breakdown", "outro")
BANDS = ("sub", "low_mid", "mid", "high", "air", "full")
EVENT_KEYS = ("t", "intensity", "label", "confidence", "band")
HIT_LANES = ("kick", "snare", "hihat", "bass_note", "vocal_chop", "perc_stab")
HIT_KEYS = ("t", "vel", "dur")


class PackageValidationError(ValueError):
    """The package breaks the audio_data.json contract."""

    def __init__(self, errors: list[str]):
        self.errors = list(errors)
        shown = "\n  - ".join(self.errors[:12])
        more = f"\n  ... and {len(self.errors) - 12} more" if len(self.errors) > 12 else ""
        super().__init__(f"{len(self.errors)} contract violation(s):\n  - {shown}{more}")


# ------------------------------------------------------------------------------------- normalisation
def robust_normalize(x: np.ndarray, percentile: float = 98.0, floor: float = 0.0) -> tuple[np.ndarray, float]:
    """Scale a non-negative curve so its `percentile` maps to 1, then clamp to [0, 1].

    The percentile is taken over the frames that are not silence, so a sound that is only present for a
    few seconds is scaled by its own level rather than by a sea of zeros. `floor` is a lower bound on the
    divisor (in the units of `x`): a layer that never rises above it stays proportionally small instead
    of having its noise floor stretched to full scale. Returns (curve, divisor used).
    """
    x = np.maximum(np.nan_to_num(np.asarray(x, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0), 0.0)
    scale = max(percentile_active(x, percentile), float(floor))
    if scale <= EPS:
        return np.zeros_like(x), 0.0
    return np.clip(x / scale, 0.0, 1.0), scale


def minmax_normalize(x: np.ndarray, mask: np.ndarray | None = None, low: float = 2.0, high: float = 98.0,
                     min_span: float = 0.0) -> tuple[np.ndarray, float, float]:
    """Map the `low`..`high` percentile range of `x` (over `mask` if given) onto [0, 1].
    Returns (curve, value mapped to 0, value mapped to 1)."""
    x = np.nan_to_num(np.asarray(x, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
    ref = x[mask] if mask is not None and np.any(mask) else x
    if ref.size == 0:
        return np.zeros_like(x), 0.0, 0.0
    lo, hi = float(np.percentile(ref, low)), float(np.percentile(ref, high))
    if hi - lo < max(min_span, 1e-9):
        mid, half = 0.5 * (lo + hi), 0.5 * max(min_span, 1e-9)
        lo, hi = mid - half, mid + half
    return np.clip((x - lo) / (hi - lo), 0.0, 1.0), lo, hi


def shape_envelope(x: np.ndarray, fps: float, attack: float = 0.0, release: float = 0.1) -> np.ndarray:
    """Attack/release shaping of a frame-rate curve, kept inside [0, 1]."""
    return np.clip(follower(x, fps, attack, release), 0.0, 1.0)


def unit(x: np.ndarray) -> np.ndarray:
    """Final guard for a normalised curve: finite and inside [0, 1]."""
    return np.clip(np.nan_to_num(np.asarray(x, dtype=np.float64), nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)


# ------------------------------------------------------------------------------------------- export
def _round_list(a: Any, decimals: int = DECIMALS) -> list:
    arr = np.asarray(a, dtype=np.float64)
    if arr.ndim != 1:
        raise TypeError("only one-dimensional arrays can be exported")
    if not np.all(np.isfinite(arr)):
        raise PackageValidationError(["a curve contains NaN or infinity"])
    return [int(v) if v == int(v) else v for v in np.round(arr, decimals).tolist()]


def to_jsonable(obj: Any, decimals: int = DECIMALS) -> Any:
    """Plain lists, dicts, strings and rounded numbers, ready for json.dumps."""
    if isinstance(obj, dict):
        return {str(k): to_jsonable(v, decimals) for k, v in obj.items()}
    if isinstance(obj, np.ndarray):
        return _round_list(obj, decimals)
    if isinstance(obj, (list, tuple)):
        return [to_jsonable(v, decimals) for v in obj]
    if isinstance(obj, (bool, np.bool_)):
        return bool(obj)
    if isinstance(obj, (int, np.integer)):
        return int(obj)
    if isinstance(obj, (float, np.floating)):
        v = float(obj)
        if not math.isfinite(v):
            raise PackageValidationError(["a value is NaN or infinity"])
        v = round(v, 6)
        return int(v) if v == int(v) and abs(v) < 1e15 else v
    if isinstance(obj, Path):
        return str(obj)
    if obj is None or isinstance(obj, str):
        return obj
    raise TypeError(f"cannot export a value of type {type(obj).__name__}")


def dumps(package: dict, pretty: bool = False) -> str:
    """Serialise a package. The default layout is compact but still greppable: one line per curve, per
    section and per event; `pretty=True` indents everything."""
    if pretty:
        return json.dumps(package, indent=2, allow_nan=False, ensure_ascii=False) + "\n"

    def c(o: Any) -> str:
        return json.dumps(o, separators=(",", ":"), allow_nan=False, ensure_ascii=False)

    parts = []
    for key, val in package.items():
        if isinstance(val, dict) and val and key != "phases":
            rows = ",\n".join(f"{c(k)}:{c(v)}" for k, v in val.items())
            parts.append(f"{c(key)}:{{\n{rows}\n}}")
        elif isinstance(val, list) and val and isinstance(val[0], dict):
            rows = ",\n".join(c(v) for v in val)
            parts.append(f"{c(key)}:[\n{rows}\n]")
        else:
            parts.append(f"{c(key)}:{c(val)}")
    return "{\n" + ",\n".join(parts) + "\n}\n"


def write_package(package: dict, path: str | Path, pretty: bool = False) -> Path:
    """Validate, then write atomically (a failed run never leaves a half-written file behind)."""
    check_package(package)
    path = Path(path).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp{os.getpid()}")
    try:
        tmp.write_text(dumps(package, pretty), encoding="utf-8")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()
    return path


# ----------------------------------------------------------------------------------------- validation
def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _check_curve(name: str, values: Any, n: int, errors: list[str], where: str) -> None:
    if not isinstance(values, list):
        errors.append(f"{where}.{name} is not an array")
        return
    if len(values) != n:
        errors.append(f"{where}.{name} has {len(values)} values, expected num_frames = {n}")
        return
    try:
        arr = np.asarray(values, dtype=np.float64)
    except (TypeError, ValueError):
        errors.append(f"{where}.{name} contains non-numeric values")
        return
    if arr.ndim != 1 or not np.all(np.isfinite(arr)):
        errors.append(f"{where}.{name} contains NaN, infinity or nested values")
        return
    if arr.size and arr.min() < 0:
        errors.append(f"{where}.{name} goes below 0 (min {arr.min():g})")
    if name not in HZ_CURVES and arr.size and arr.max() > 1:
        errors.append(f"{where}.{name} goes above 1 (max {arr.max():g})")


def validate_phases(phases: Any, duration: float | None = None) -> list[str]:
    """Errors in a phase table: missing keys, non-numbers, or markers out of lifecycle order."""
    errors: list[str] = []
    if not isinstance(phases, dict):
        return ["phases is not an object"]
    missing = [k for k in PHASE_KEYS if k not in phases]
    if missing:
        return [f"phases is missing {', '.join(missing)}"]
    for k in PHASE_KEYS:
        if not _is_num(phases[k]):
            errors.append(f"phases.{k} is not a finite number")
    if errors:
        return errors
    if phases["T_RUN"] < 0:
        errors.append(f"phases.T_RUN is negative ({phases['T_RUN']})")
    for prev, key in zip(PHASE_KEYS, PHASE_KEYS[1:]):
        a, b = phases[prev], phases[key]
        if PHASE_STRICT[key] and not a < b:
            errors.append(f"phases must satisfy {prev} < {key}, got {a} and {b}")
        elif not a <= b:
            errors.append(f"phases must satisfy {prev} <= {key}, got {a} and {b}")
    if duration is not None and phases["T_END"] > duration + 1e-3:
        errors.append(f"phases.T_END ({phases['T_END']}) is after the end of the audio ({duration})")
    return errors


def validate_package(package: Any) -> list[str]:
    """Every way in which `package` (as loaded from JSON) breaks the contract; [] means valid."""
    errors: list[str] = []
    if not isinstance(package, dict):
        return ["the package is not a JSON object"]
    for key in TOP_LEVEL_KEYS:
        if key not in package:
            errors.append(f"missing top-level key '{key}'")
    if errors:
        return errors

    # --- meta
    meta = package["meta"]
    if not isinstance(meta, dict):
        return ["meta is not an object"]
    for key in META_KEYS:
        if key not in meta:
            errors.append(f"meta is missing '{key}'")
    if errors:
        return errors
    for key in ("bpm", "duration", "fps", "num_frames", "sample_rate"):
        if not _is_num(meta[key]):
            errors.append(f"meta.{key} is not a finite number")
    for key in ("stem_model", "tags_backend", "pitch_backend"):
        if not isinstance(meta[key], str) or not meta[key]:
            errors.append(f"meta.{key} is not a non-empty string")
    if errors:
        return errors
    duration, fps, n = float(meta["duration"]), float(meta["fps"]), meta["num_frames"]
    if duration <= 0 or fps <= 0:
        errors.append("meta.duration and meta.fps must be positive")
        return errors
    if not isinstance(n, int) or n != max(1, math.ceil(duration * fps)):
        errors.append(f"meta.num_frames is {n}, expected ceil(duration * fps) = {max(1, math.ceil(duration * fps))}")
        return errors
    if meta["bpm"] < 0:
        errors.append("meta.bpm is negative")

    # --- curves
    curves, tags = package["curves"], package["tag_curves"]
    if not isinstance(curves, dict):
        errors.append("curves is not an object")
    else:
        for name in CORE_CURVES:
            if name not in curves:
                errors.append(f"curves is missing '{name}'")
        for name, values in curves.items():
            _check_curve(name, values, n, errors, "curves")
    if not isinstance(tags, dict):
        errors.append("tag_curves is not an object")
    else:
        for name, values in tags.items():
            _check_curve(name, values, n, errors, "tag_curves")

    # --- phases
    errors += validate_phases(package["phases"], duration)

    # --- grid
    grid = package["grid"]
    if not isinstance(grid, dict) or any(k not in grid for k in ("bpm", "beats", "downbeats")):
        errors.append("grid must have bpm, beats and downbeats")
    else:
        if not _is_num(grid["bpm"]) or grid["bpm"] < 0:
            errors.append("grid.bpm is not a non-negative number")
        elif abs(grid["bpm"] - meta["bpm"]) > 1e-6:
            errors.append("grid.bpm and meta.bpm disagree")
        for key in ("beats", "downbeats"):
            seq = grid[key]
            if not isinstance(seq, list) or not all(_is_num(v) for v in seq):
                errors.append(f"grid.{key} is not an array of numbers")
            elif seq and (min(seq) < 0 or max(seq) > duration + 1e-3 or any(b <= a for a, b in zip(seq, seq[1:]))):
                errors.append(f"grid.{key} must be strictly increasing times inside the track")
        if not errors and isinstance(grid["beats"], list) and isinstance(grid["downbeats"], list):
            beats = set(grid["beats"])
            if any(d not in beats for d in grid["downbeats"]):
                errors.append("grid.downbeats must be a subset of grid.beats")

    # --- sections
    sections = package["sections"]
    if not isinstance(sections, list) or not sections:
        errors.append("sections must be a non-empty array")
    else:
        prev_end = 0.0
        for i, s in enumerate(sections):
            if not isinstance(s, dict) or any(k not in s for k in ("start", "end", "label", "energy")):
                errors.append(f"sections[{i}] must have start, end, label and energy")
                break
            if not (_is_num(s["start"]) and _is_num(s["end"]) and _is_num(s["energy"])):
                errors.append(f"sections[{i}] has non-numeric fields")
                break
            if s["label"] not in SECTION_LABELS:
                errors.append(f"sections[{i}].label '{s['label']}' is not one of {', '.join(SECTION_LABELS)}")
            if not s["start"] < s["end"]:
                errors.append(f"sections[{i}] is empty or reversed ({s['start']}..{s['end']})")
            if abs(s["start"] - prev_end) > 1e-3:
                errors.append(f"sections[{i}] starts at {s['start']}, expected {prev_end} (sections must be contiguous from 0)")
            if not 0 <= s["energy"] <= 1:
                errors.append(f"sections[{i}].energy is outside [0, 1]")
            prev_end = s["end"]
        if abs(prev_end - duration) > 2e-3:
            errors.append(f"sections end at {prev_end}, expected the track duration {duration}")

    # --- events
    events = package["novelty_events"]
    if not isinstance(events, list):
        errors.append("novelty_events is not an array")
    else:
        last = -1.0
        for i, e in enumerate(events):
            if not isinstance(e, dict) or any(k not in e for k in EVENT_KEYS):
                errors.append(f"novelty_events[{i}] must have {', '.join(EVENT_KEYS)}")
                break
            if not (_is_num(e["t"]) and _is_num(e["intensity"]) and _is_num(e["confidence"])):
                errors.append(f"novelty_events[{i}] has non-numeric t, intensity or confidence")
                break
            if not 0 <= e["t"] <= duration + 1e-3:
                errors.append(f"novelty_events[{i}].t = {e['t']} is outside the track")
            if e["t"] < last:
                errors.append(f"novelty_events[{i}] is out of time order")
            if not (0 <= e["intensity"] <= 1 and 0 <= e["confidence"] <= 1):
                errors.append(f"novelty_events[{i}] has intensity or confidence outside [0, 1]")
            if not isinstance(e["label"], str) or not e["label"]:
                errors.append(f"novelty_events[{i}].label is not a non-empty string")
            if e["band"] not in BANDS:
                errors.append(f"novelty_events[{i}].band '{e['band']}' is not one of {', '.join(BANDS)}")
            last = e["t"]

    # --- hit chart
    chart = package["hit_chart"]
    if not isinstance(chart, dict):
        errors.append("hit_chart is not an object")
    else:
        for lane in HIT_LANES:
            if lane not in chart:
                errors.append(f"hit_chart is missing the lane '{lane}'")
        for lane, hits in chart.items():
            if not isinstance(hits, list):
                errors.append(f"hit_chart.{lane} is not an array")
                continue
            last = -1.0
            for i, h in enumerate(hits):
                if not isinstance(h, dict) or any(k not in h or not _is_num(h[k]) for k in HIT_KEYS):
                    errors.append(f"hit_chart.{lane}[{i}] must have numeric {', '.join(HIT_KEYS)}")
                    break
                if not 0 <= h["t"] <= duration + 1e-3:
                    errors.append(f"hit_chart.{lane}[{i}].t = {h['t']} is outside the track")
                if h["t"] < last:
                    errors.append(f"hit_chart.{lane}[{i}] is out of time order")
                if not 0 <= h["vel"] <= 1:
                    errors.append(f"hit_chart.{lane}[{i}].vel is outside [0, 1]")
                if h["dur"] < 0:
                    errors.append(f"hit_chart.{lane}[{i}].dur is negative")
                last = h["t"]

    # --- bindings
    bindings = package["suggested_3d_bindings"]
    if not isinstance(bindings, dict) or not bindings:
        errors.append("suggested_3d_bindings must be a non-empty object")
    elif isinstance(curves, dict) and isinstance(tags, dict):
        from .mapping import validate_bindings      # late import: mapping builds on this module's constants
        errors += validate_bindings(bindings, curves.keys(), tags.keys())
    return errors


def check_package(package: Any) -> None:
    errors = validate_package(package)
    if errors:
        raise PackageValidationError(errors)


# A machine-readable outline of the same contract, for tooling that wants JSON Schema (the lengths,
# ordering and cross-references that JSON Schema cannot express are enforced by validate_package).
_UNIT_ARRAY = {"type": "array", "items": {"type": "number", "minimum": 0, "maximum": 1}}
JSON_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "title": "audio_data.json",
    "type": "object",
    "required": list(TOP_LEVEL_KEYS),
    "properties": {
        "meta": {"type": "object", "required": list(META_KEYS), "properties": {
            "bpm": {"type": "number", "minimum": 0}, "duration": {"type": "number", "exclusiveMinimum": 0},
            "fps": {"type": "number", "exclusiveMinimum": 0}, "num_frames": {"type": "integer", "minimum": 1},
            "sample_rate": {"type": "integer"}, "stem_model": {"type": "string"},
            "tags_backend": {"type": "string"}, "pitch_backend": {"type": "string"}}},
        "phases": {"type": "object", "required": list(PHASE_KEYS),
                   "properties": {k: {"type": "number", "minimum": 0} for k in PHASE_KEYS}, "additionalProperties": False},
        "grid": {"type": "object", "required": ["bpm", "beats", "downbeats"], "properties": {
            "bpm": {"type": "number", "minimum": 0},
            "beats": {"type": "array", "items": {"type": "number", "minimum": 0}},
            "downbeats": {"type": "array", "items": {"type": "number", "minimum": 0}}}},
        "sections": {"type": "array", "minItems": 1, "items": {"type": "object", "required": ["start", "end", "label", "energy"], "properties": {
            "start": {"type": "number", "minimum": 0}, "end": {"type": "number", "minimum": 0},
            "label": {"enum": list(SECTION_LABELS)}, "energy": {"type": "number", "minimum": 0, "maximum": 1}}}},
        "novelty_events": {"type": "array", "items": {"type": "object", "required": list(EVENT_KEYS), "properties": {
            "t": {"type": "number", "minimum": 0}, "intensity": {"type": "number", "minimum": 0, "maximum": 1},
            "label": {"type": "string", "minLength": 1}, "confidence": {"type": "number", "minimum": 0, "maximum": 1},
            "band": {"enum": list(BANDS)}}}},
        "hit_chart": {"type": "object", "required": list(HIT_LANES), "additionalProperties": {"type": "array", "items": {
            "type": "object", "required": list(HIT_KEYS), "properties": {
                "t": {"type": "number", "minimum": 0}, "vel": {"type": "number", "minimum": 0, "maximum": 1},
                "dur": {"type": "number", "minimum": 0}}}}},
        "tag_curves": {"type": "object", "additionalProperties": _UNIT_ARRAY},
        "curves": {"type": "object", "required": list(CORE_CURVES),
                   "properties": {k: {"type": "array", "items": {"type": "number", "minimum": 0}} for k in HZ_CURVES},
                   "additionalProperties": _UNIT_ARRAY},
        "suggested_3d_bindings": {"type": "object", "minProperties": 1},
    },
}
