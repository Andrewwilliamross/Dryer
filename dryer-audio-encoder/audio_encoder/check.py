"""Check a written package: `python -m audio_encoder.check audio_data.json`.

Validates the file against the contract (keys, lengths, bounds, phase order, cross-references) and prints
what is in it, curve by curve, so that a flat or empty signal is visible at a glance. Exits 0 if the
package is valid, 1 if it is not, 2 with `--strict` if it is valid but a core signal is flat.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np

from .serializer import CORE_CURVES, HZ_CURVES, PHASE_KEYS, validate_package

RICHNESS_CURVES = ("other_perc", "air", "pitch_norm")     # the signals the spec singles out as not allowed to collapse


def curve_stats(values: list) -> dict:
    a = np.asarray(values, dtype=np.float64)
    return {"min": float(a.min()), "max": float(a.max()), "mean": float(a.mean()), "std": float(a.std()),
            "distinct": int(len(np.unique(a))), "active": float(np.mean(a > 0.05 * max(float(a.max()), 1e-12)))}


def flat_curves(package: dict) -> list[str]:
    """Names of curves that carry no information: fewer than 5 distinct values or no spread."""
    out = []
    for group in ("curves", "tag_curves"):
        for name, values in package[group].items():
            s = curve_stats(values)
            if s["distinct"] < 5 or s["std"] < 1e-3:
                out.append(f"{group}.{name}")
    return out


def report(package: dict) -> str:
    m, n = package["meta"], package["meta"]["num_frames"]
    lines = [f"{m.get('source', {}).get('file', '?')}: {m['duration']} s, {n} frames at {m['fps']} fps "
             f"(ceil(duration * fps) = {max(1, math.ceil(m['duration'] * m['fps']))}), {m['bpm']} BPM",
             f"backends: stems {m['stem_model']}, tags {m['tags_backend']}, pitch {m['pitch_backend']}",
             "phases:   " + "  ".join(f"{k} {package['phases'][k]}" for k in PHASE_KEYS),
             f"grid:     {len(package['grid']['beats'])} beats, {len(package['grid']['downbeats'])} downbeats",
             "sections: " + ", ".join(f"{s['label']} {s['start']}-{s['end']} (energy {s['energy']})" for s in package["sections"]),
             "", f"{'curve':<26}{'len':>7}{'min':>9}{'max':>10}{'mean':>9}{'std':>8}{'distinct':>10}{'active':>8}"]
    for group in ("curves", "tag_curves"):
        for name, values in package[group].items():
            s = curve_stats(values)
            tag = "core" if name in CORE_CURVES else "tag" if group == "tag_curves" else "extra"
            unit = " Hz" if name in HZ_CURVES else ""
            lines.append(f"{(group + '.' + name):<26}{len(values):>7}{s['min']:>9.3f}{s['max']:>10.3f}{s['mean']:>9.3f}{s['std']:>8.3f}"
                         f"{s['distinct']:>10}{s['active']:>8.0%}  {tag}{unit}")
    ev = package["novelty_events"]
    labels: dict[str, int] = {}
    bands: dict[str, int] = {}
    for e in ev:
        labels[e["label"]] = labels.get(e["label"], 0) + 1
        bands[e["band"]] = bands.get(e["band"], 0) + 1
    lines += ["", f"novelty_events: {len(ev)}" + (f", {ev[0]['t']} s to {ev[-1]['t']} s" if ev else ""),
              "  labels: " + ", ".join(f"{k} {v}" for k, v in sorted(labels.items(), key=lambda kv: -kv[1])),
              "  bands:  " + ", ".join(f"{k} {v}" for k, v in sorted(bands.items(), key=lambda kv: -kv[1]))]
    if ev:
        inten = np.array([e["intensity"] for e in ev])
        lines.append(f"  intensity {inten.min():.2f} .. {inten.max():.2f} (median {np.median(inten):.2f}), "
                     f"{len(set(round(float(x), 2) for x in inten))} distinct values")
    chart = package["hit_chart"]
    lines.append(f"hit_chart: {sum(len(v) for v in chart.values())} hits: " + ", ".join(f"{k} {len(v)}" for k, v in chart.items())
                 + f"; beats_on_hits {m.get('beat_grid', {}).get('beats_on_hits', '?')}")
    b = package["suggested_3d_bindings"]
    lines.append("bindings: " + ", ".join(f"{k} {len(v)}" for k, v in b.items() if isinstance(v, (dict, list)) and k != "how_to_read"))
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m audio_encoder.check", description="Validate and summarise an audio_data.json.")
    ap.add_argument("path")
    ap.add_argument("--strict", action="store_true", help="also fail (exit 2) if other_perc, air, pitch_norm, the events or the tag curves are flat or empty")
    ap.add_argument("-q", "--quiet", action="store_true", help="print only the verdict")
    a = ap.parse_args(argv)
    try:
        package = json.loads(Path(a.path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"error: cannot read {a.path}: {exc}", file=sys.stderr)
        return 1
    errors = validate_package(package)
    if errors:
        print(f"INVALID: {len(errors)} contract violation(s)")
        for e in errors[:40]:
            print("  - " + e)
        return 1
    if not a.quiet:
        print(report(package))
    flat = flat_curves(package)
    problems = [f"curves.{c} is flat" for c in RICHNESS_CURVES if f"curves.{c}" in flat]
    if not package["novelty_events"]:
        problems.append("novelty_events is empty")
    if not package["tag_curves"]:
        problems.append("tag_curves is empty")
    problems += [f"{c} is flat" for c in flat if c.startswith("tag_curves.")]
    if len({e["label"] for e in package["novelty_events"]}) < 2 and package["novelty_events"]:
        problems.append("every novelty event has the same label")
    print(f"\nVALID: every curve has {package['meta']['num_frames']} values, bounds and phase order hold"
          + (f"; flat: {', '.join(flat)}" if flat else "; no flat curves"))
    if problems:
        print("richness: " + "; ".join(problems))
        return 2 if a.strict else 0
    print("richness: other_perc, air, pitch_norm, novelty_events and tag_curves all vary")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
