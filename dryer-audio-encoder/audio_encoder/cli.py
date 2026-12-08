"""Command line: `python -m audio_encoder.cli --audio song.wav --out audio_data.json --fps 60`."""
from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from pathlib import Path

from . import __version__
from .audio_io import AudioDecodeError
from .features import PITCH_BACKENDS
from .pipeline import EncoderConfig, encode_detailed
from .serializer import PackageValidationError, write_package
from .stems import DEFAULT_MODEL, MODEL_STEMS, default_cache_dir
from .structure import PhaseError
from .tagger import BACKENDS, TOP_CATEGORIES


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python -m audio_encoder.cli",
        description="Encode an audio file into audio_data.json: frame-accurate curves, events, beat grid, "
                    "sections and lifecycle phases for the Dryer 3D engine.")
    p.add_argument("--audio", required=True, help="audio file to analyse (.mp3, .wav, .flac, .ogg; other containers via ffmpeg)")
    p.add_argument("--out", default="audio_data.json", help="where to write the package (default: audio_data.json)")
    p.add_argument("--fps", type=float, default=60.0, help="frame rate of every curve (default: 60)")
    p.add_argument("--model", default=DEFAULT_MODEL, choices=list(MODEL_STEMS),
                   help="stem separation: htdemucs (4 stems, default), htdemucs_6s (adds guitar and piano), "
                        "htdemucs_ft (4 stems, fine-tuned, slower), dsp (no neural network)")
    p.add_argument("--cache-dir", default=None, help=f"where separated stems are cached (default: {default_cache_dir()})")
    p.add_argument("--boom-time", type=float, default=None, metavar="SECONDS",
                   help="pin T_BOOM here instead of detecting the climax between 55%% and 85%% of the track")
    p.add_argument("--overrides", default=None, metavar="FILE.json",
                   help='JSON file that pins phases and injects events: {"phases": {"T_FAIL": 40}, "events": [{"t": 12.5, "label": "x"}]}')
    p.add_argument("--tagger", default="auto", choices=list(BACKENDS),
                   help="semantic tagger: auto (CLAP or PANNs if their weights are already here, else spectral), "
                        "panns / clap (downloads weights on first use), spectral (offline heuristics)")
    p.add_argument("--pitch", default="auto", choices=["auto", *PITCH_BACKENDS], dest="pitch_backend",
                   help="pitch tracker (default: auto = pyin, falling back to yin, then autocorr)")
    p.add_argument("--device", default="auto", choices=["auto", "cpu", "mps", "cuda"], help="device for the neural models")
    p.add_argument("--max-events", type=int, default=None, help="ceiling on novelty_events (default: 40 per minute)")
    p.add_argument("--max-hits-per-minute", type=float, default=None, metavar="N",
                   help="ceiling on hit_chart, all six lanes together; the weakest hits go first (default: no ceiling)")
    p.add_argument("--tags", type=int, default=TOP_CATEGORIES, dest="top_tags", help=f"ceiling on tag_curves (default: {TOP_CATEGORIES})")
    p.add_argument("--engine-track", default=None, metavar="FILE.json",
                   help="also write the track in the form the engine's SignalBus.loadTrack() accepts")
    p.add_argument("--no-cache", action="store_true", help="neither read nor write the stem cache")
    p.add_argument("--offline", action="store_true", help="never download anything: models whose weights are not already here fall back")
    p.add_argument("--pretty", action="store_true", help="indent the JSON (several times larger)")
    p.add_argument("-v", "--verbose", action="store_true", help="log each stage and its timing")
    p.add_argument("-q", "--quiet", action="store_true", help="print nothing but errors")
    p.add_argument("--version", action="version", version=f"dryer-audio-encoder {__version__}")
    return p


def _summary(result, out: Path, seconds: float) -> str:
    pkg, m = result.package, result.package["meta"]
    ph = pkg["phases"]
    size = out.stat().st_size / 1e6
    stem = m["stem_model"] + (f" (asked for {m['stem_model_requested']})" if m["stem_model"] != m["stem_model_requested"] else "")
    tags = m["tags_backend"] + (f" (asked for {m['tags_backend_requested']})" if m["tags_fallback"] else "")
    ss = result.stemset
    hc, bg = m["hit_chart"], m["beat_grid"]
    cache = "cache disabled" if ss.cache_path is None else f"cache hit: {ss.cache_path}" if ss.cache_hit else f"separated in {ss.seconds:.1f} s on {ss.device}, cached: {ss.cache_path}"
    lines = [
        f"wrote {out}  ({size:.2f} MB, {len(pkg['curves'])} curves + {len(pkg['tag_curves'])} tag curves x {m['num_frames']} frames at {m['fps']} fps)",
        f"  audio     {m['source']['file']}  {m['duration']:.2f} s",
        f"  stems     {stem}: {', '.join(m['stems'])}  [{cache}]",
        f"  tempo     {m['bpm']} BPM, {len(pkg['grid']['beats'])} beats, {len(pkg['grid']['downbeats'])} bars ({m['beat_grid']['method']} grid)",
        f"  pitch     {m['pitch_backend']}: voiced {m['pitch'].get('voiced_fraction', 0):.0%}, range {m['pitch'].get('range_hz', [0, 0])[0]:.0f}-{m['pitch'].get('range_hz', [0, 0])[1]:.0f} Hz",
        f"  tags      {tags}: {', '.join(pkg['tag_curves']) or 'none'}",
        f"  events    {len(pkg['novelty_events'])}: " + ", ".join(f"{k} {v}" for k, v in list(m['event_labels'].items())[:6]),
        f"  hits      {hc['total']} ({hc['per_minute']:.0f}/min, {hc['resolution_ms']:g} ms envelope): " + ", ".join(f"{k} {v}" for k, v in hc["lanes"].items()),
        f"  grid      {bg['method']} from {bg['source']}: beats_on_hits {bg['beats_on_hits']} of {len(pkg['grid']['beats'])} beats, "
        f"{hc['beats_on_chart']:.0%} of beats within 35 ms of a chart kick or snare",
        "  sections  " + " | ".join(f"{s['label']} {s['start']:.0f}-{s['end']:.0f}" for s in pkg["sections"]),
        "  phases    " + "  ".join(f"{k[2:]} {ph[k]:.2f}" for k in ph) + f"   (T_BOOM: {m['climax']['method']})",
        f"  time      {seconds:.1f} s  (" + ", ".join(f"{k} {v:.1f}" for k, v in result.timings.items() if k != "total" and v >= 0.05) + ")",
    ]
    for key, what in (("stem_fallback", "stems"), ("tags_fallback", "tags")):
        if m.get(key):
            lines.append(f"  note      {what}: {m[key]}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(level=logging.WARNING, format="%(message)s", stream=sys.stderr)
    logging.getLogger("audio_encoder").setLevel(logging.ERROR if args.quiet else logging.INFO if args.verbose else logging.WARNING)
    cfg = EncoderConfig(fps=args.fps, model=args.model, cache_dir=args.cache_dir, boom_time=args.boom_time, overrides=args.overrides,
                        tagger=args.tagger, pitch_backend=args.pitch_backend, device=args.device, use_cache=not args.no_cache,
                        max_events=args.max_events, max_hits_per_minute=args.max_hits_per_minute, top_tags=args.top_tags, allow_download=not args.offline,
                        progress=args.verbose and sys.stderr.isatty())
    started = time.perf_counter()
    try:
        result = encode_detailed(args.audio, cfg)
        out = write_package(result.package, args.out, pretty=args.pretty)
        if args.engine_track:
            from .mapping import to_engine_track
            track_path = Path(args.engine_track).expanduser()
            track_path.parent.mkdir(parents=True, exist_ok=True)
            track_path.write_text(json.dumps(to_engine_track(result.package), separators=(",", ":"), allow_nan=False), encoding="utf-8")
    except (AudioDecodeError, PhaseError, PackageValidationError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130
    if not args.quiet:
        print(_summary(result, out, time.perf_counter() - started))
        if args.engine_track:
            print(f"  engine    wrote {args.engine_track} for SignalBus.loadTrack()")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
