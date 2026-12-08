"""The encode itself: audio file in, validated signal package out.

    load -> separate (cached) -> decompose -> curves -> grid / sections / phases -> stress -> tags -> package
"""
from __future__ import annotations

import logging
import math
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import SCHEMA_VERSION, __version__
from . import dsp, features, hitchart, mapping, serializer, stems, structure, tagger
from .audio_io import Audio, load_audio
from .tagger import TOP_CATEGORIES

log = logging.getLogger(__name__)

EXTRA_CURVES = ("guitar", "piano", "f0_hz_raw", "pitch_confidence", "transient_density", "beat_phase", "bar_phase")


@dataclass
class EncoderConfig:
    fps: float = 60.0
    model: str = stems.DEFAULT_MODEL            # htdemucs | htdemucs_6s | htdemucs_ft | dsp
    cache_dir: str | Path | None = None         # default: ~/.cache/dryer-audio-encoder (or $DRYER_AUDIO_CACHE)
    boom_time: float | None = None              # pin T_BOOM, in seconds
    overrides: str | Path | dict | None = None  # overrides file (or its contents): pinned phases, injected events
    tagger: str = "auto"                        # auto | panns | clap | spectral
    pitch_backend: str = "auto"                 # auto | pyin | yin | autocorr
    device: str = "auto"                        # auto | cpu | mps | cuda
    use_cache: bool = True
    max_events: int | None = None               # ceiling on novelty_events (default: 40 per minute)
    max_hits_per_minute: float | None = None    # ceiling on hit_chart, all lanes together (default: none)
    top_tags: int = TOP_CATEGORIES              # ceiling on tag_curves
    allow_download: bool = True                 # may model weights be fetched (False: only what is already here)
    progress: bool = False                      # show Demucs' progress bar


@dataclass
class EncodeResult:
    package: dict
    stemset: stems.StemSet
    timings: dict[str, float] = field(default_factory=dict)


def _override_events(events: list[dict], duration: float) -> list[dict]:
    """Injected events, completed with defaults; anything extra the user wrote is passed through."""
    out = []
    for i, e in enumerate(events):
        t = float(e["t"])
        if not 0.0 <= t <= duration:
            raise structure.PhaseError(f"overrides: events[{i}].t = {t:g} s is outside the track (0 .. {duration:.3f} s)")
        band = e.get("band", "full")
        if band not in serializer.BANDS:
            raise structure.PhaseError(f"overrides: events[{i}].band '{band}' is not one of {', '.join(serializer.BANDS)}")
        for key in ("intensity", "confidence"):
            v = e.get(key, 1.0)
            if not isinstance(v, (int, float)) or isinstance(v, bool) or not 0.0 <= v <= 1.0:
                raise structure.PhaseError(f"overrides: events[{i}].{key} must be a number from 0 to 1")
        label = e.get("label", "custom")
        if not isinstance(label, str) or not label:
            raise structure.PhaseError(f"overrides: events[{i}].label must be a non-empty string")
        out.append({**e, "t": round(t, 3), "intensity": float(e.get("intensity", 1.0)), "label": label,
                    "confidence": float(e.get("confidence", 1.0)), "band": band, "source": "override"})
    return out


def encode_detailed(audio_path: str | Path | Audio, config: EncoderConfig | None = None) -> EncodeResult:
    """Run the whole pipeline. Returns the package (plain, JSON-ready, already validated), the stems that
    were used and how long each stage took."""
    cfg = config or EncoderConfig()
    if not (isinstance(cfg.fps, (int, float)) and math.isfinite(cfg.fps) and 1.0 <= cfg.fps <= 1000.0):
        raise ValueError(f"fps must be between 1 and 1000, got {cfg.fps!r}")
    if cfg.model not in stems.MODEL_STEMS:
        raise ValueError(f"unknown stem model {cfg.model!r}; choose from {', '.join(stems.MODEL_STEMS)}")
    if cfg.tagger not in tagger.BACKENDS:
        raise ValueError(f"unknown tagger {cfg.tagger!r}; choose from {', '.join(tagger.BACKENDS)}")
    features.backend_order(cfg.pitch_backend)
    overrides = structure.load_overrides(cfg.overrides)      # before any heavy work: a typo should fail in a second
    timings: dict[str, float] = {}
    clock = time.perf_counter()

    def lap(name: str) -> None:
        nonlocal clock
        now = time.perf_counter()
        timings[name] = round(now - clock, 2)
        log.info("%-10s %.1f s", name, now - clock)
        clock = now

    audio = audio_path if isinstance(audio_path, Audio) else load_audio(audio_path)
    fps = float(cfg.fps)
    duration = round(audio.duration, 6)
    num_frames = dsp.num_frames_for(duration, fps)
    if cfg.boom_time is not None and not 0.0 < float(cfg.boom_time) < duration:
        raise structure.PhaseError(f"--boom-time {cfg.boom_time:g} is outside the track (0 .. {duration:.3f} s)")
    injected = _override_events(overrides.events, duration)
    lap("load")

    stemset = stems.separate(audio, cfg.model, cfg.cache_dir, cfg.device, cfg.use_cache, cfg.progress, cfg.allow_download)
    lap("separate")
    layers = stems.decompose(stemset)
    lap("decompose")

    fs = features.extract_features(audio.mono, layers, audio.sr, fps, duration, num_frames, cfg.pitch_backend)
    lap("features")

    st = structure.analyse_structure(audio.mono, audio.sr, duration, fps, fs.curves, fs.onsets,
                                     drums=stemset.stems.get("drums"), boom_time=cfg.boom_time, overrides=overrides)
    curves = fs.curves
    curves["stress"] = features.stress_curve(curves, fps, st.phases)
    curves.update(features.phase_curves(st.grid.beats, st.grid.downbeats, fps, num_frames))
    lap("structure")

    tags = tagger.tag(audio.mono, audio.sr, fps, num_frames, duration, fs.onsets, fs.novelty, fs.novelty_rate,
                      stems=stemset.stems, layers=layers,
                      context={"vocals": curves["vocals"], "pitch_confidence": curves["pitch_confidence"],
                               "vocals_db": fs.levels_db.get("vocals", -120.0)},
                      backend=cfg.tagger, max_events=cfg.max_events, top_k=cfg.top_tags, device=cfg.device,
                      allow_download=cfg.allow_download)
    lap("tags")

    mix_level = dsp.percentile_active(dsp.framewise_rms(audio.mono, audio.sr, fps, num_frames), features.PERCENTILE)
    chart, chart_info = hitchart.build_hit_chart(layers, stemset.stems, audio.sr, duration, mix_level, cfg.max_hits_per_minute)
    chart_info["beats_on_chart"] = round(hitchart.beats_on_chart(chart, st.grid.beats), 3)
    lap("hit chart")

    beats = np.round(st.grid.beats, 3)
    keep = np.concatenate([[True], np.diff(beats) > 0]) if len(beats) else np.zeros(0, dtype=bool)
    beats = beats[keep]
    phase = int(np.argmin(np.abs(st.grid.beats - st.grid.downbeats[0]))) if len(st.grid.downbeats) else 0
    downbeats = beats[phase::st.grid.meter] if len(beats) else beats

    ordered = [k for k in serializer.CORE_CURVES if k in curves] + [k for k in EXTRA_CURVES if k in curves]
    ordered += sorted(k for k in curves if k not in ordered)
    events = sorted(tags.events + injected, key=lambda e: e["t"])
    labels: dict[str, int] = {}
    for e in events:
        labels[e["label"]] = labels.get(e["label"], 0) + 1

    meta = {
        "schema_version": SCHEMA_VERSION,
        "encoder_version": __version__,
        "source": {"file": audio.path.name, "sha256": audio.sha256, "sample_rate": audio.source_sr, "channels": int(audio.samples.shape[0])},
        "bpm": st.grid.bpm,
        "duration": duration,
        "fps": fps,
        "num_frames": num_frames,
        "sample_rate": audio.sr,
        "stem_model": stemset.model,
        "stem_model_requested": stemset.requested_model,
        "stem_fallback": stemset.fallback_reason,
        "stems": list(stemset.names),
        "tags_backend": tags.backend,
        "tags_backend_requested": tags.requested,
        "tags_fallback": tags.fallback_reason,
        "pitch_backend": fs.pitch.get("backend", "none"),
        "pitch_backend_requested": cfg.pitch_backend,
        "pitch": {k: fs.pitch[k] for k in ("range_hz", "voiced_fraction", "sources") if k in fs.pitch},
        "beat_grid": {"method": st.grid.method, "source": st.grid.source, "meter": st.grid.meter, "regularity": st.grid.regularity,
                      "coherence": st.grid.coherence, "beats_on_hits": st.grid.anchors},
        "climax": st.climax,
        "phase_sources": st.phase_sources,
        "overrides": {"phases": sorted(overrides.phases), "boom_time": cfg.boom_time, "events": len(injected)},
        "levels_db": fs.levels_db,
        "ranges_hz": {k.replace("_hz", ""): v for k, v in fs.ranges.items()},
        "hit_chart": chart_info,
        "event_labels": dict(sorted(labels.items(), key=lambda kv: (-kv[1], kv[0]))),
        "units": {"curves": "0..1 per frame", "hit_chart": "t and dur in seconds, vel 0..1", "f0_hz": "Hz, 0 = unvoiced", "f0_hz_raw": "Hz, 0 = unvoiced", "times": "seconds"},
    }
    package = serializer.to_jsonable({
        "meta": meta,
        "phases": st.phases,
        "grid": {"bpm": st.grid.bpm, "beats": beats, "downbeats": downbeats},
        "sections": [{"start": s.start, "end": s.end, "label": s.label, "energy": s.energy} for s in st.sections],
        "novelty_events": events,
        "hit_chart": chart,
        "tag_curves": tags.curves,
        "curves": {k: curves[k] for k in ordered},
        "suggested_3d_bindings": mapping.build_bindings(ordered, tags.curves),
    })
    serializer.check_package(package)
    lap("assemble")
    timings["total"] = round(sum(timings.values()), 2)
    return EncodeResult(package, stemset, timings)


def encode(audio_path: str | Path | Audio, config: EncoderConfig | None = None) -> dict:
    """Audio file -> signal package (the dict that `serializer.write_package` writes as audio_data.json)."""
    return encode_detailed(audio_path, config).package
