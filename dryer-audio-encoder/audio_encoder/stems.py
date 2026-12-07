"""Source separation and layer decomposition.

1. `separate`  : Demucs (`htdemucs`, 4 stems, or `htdemucs_6s`, 6 stems) with the result cached on disk
                 under `<audio sha256>-<model>`. If the requested model cannot be used the next one in
                 its fallback chain is tried, ending in a DSP-only split that needs no weights at all.
2. `decompose` : drums -> kick / snare / hihat (zero-phase Butterworth bands);
                 other -> other_perc / other_harm (HPSS) and low_mid / mid / air (bands).
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .audio_io import Audio, resample
from .dsp import band_filter

log = logging.getLogger(__name__)

CACHE_VERSION = 2
FOUR_STEMS = ("drums", "bass", "other", "vocals")
SIX_STEMS = FOUR_STEMS + ("guitar", "piano")
MODEL_STEMS = {"htdemucs": FOUR_STEMS, "htdemucs_ft": FOUR_STEMS, "htdemucs_6s": SIX_STEMS, "dsp": FOUR_STEMS}
# what to try, in order, when a model cannot be loaded or run
FALLBACKS = {"htdemucs_6s": ("htdemucs", "dsp"), "htdemucs_ft": ("htdemucs", "dsp"), "htdemucs": ("dsp",), "dsp": ()}
DEFAULT_MODEL = "htdemucs"

# band edges in Hz
KICK_BELOW = 120.0
SNARE_BAND = (250.0, 4000.0)
HIHAT_ABOVE = 4500.0
LOW_MID_BAND = (120.0, 500.0)
MID_BAND = (500.0, 2500.0)
AIR_ABOVE = 4000.0

# HPSS on the `other` stem. At 44.1 kHz a 2048-point frame with a 1024 hop gives 23 ms steps; the
# harmonic median then spans 0.39 s and the percussive one 667 Hz. The percussive margin of 2 keeps
# sustained noise (risers, sweeps) out of `other_perc`, which is meant to hold sharp hits only.
HPSS_N_FFT = 2048
HPSS_HOP = 1024
HPSS_KERNEL = (17, 31)
HPSS_MARGIN = (1.0, 2.0)

SILENCE_PEAK = 1e-6


class SeparationUnavailable(RuntimeError):
    """A separation backend cannot be used here (not installed, no weights, no network, ...)."""


@dataclass
class StemSet:
    sr: int
    stems: dict[str, np.ndarray]        # mono float32, all the same length as the mix
    model: str                          # the backend that produced them
    requested_model: str
    cache_hit: bool = False
    cache_path: Path | None = None
    fallback_reason: str | None = None  # why `model` differs from `requested_model`
    device: str | None = None
    seconds: float = 0.0                # time spent separating (0 on a cache hit)

    @property
    def names(self) -> tuple[str, ...]:
        return tuple(self.stems)


def default_cache_dir() -> Path:
    env = os.environ.get("DRYER_AUDIO_CACHE")
    return Path(env).expanduser() if env else Path.home() / ".cache" / "dryer-audio-encoder"


def cache_key(sha256: str, model: str) -> str:
    """Stems are cached per audio content and per model, never per file name."""
    return f"{sha256[:16]}-{model}"


# ------------------------------------------------------------------------------------------- cache
def _cache_load(cache_dir: Path, audio: Audio, model: str) -> tuple[dict[str, np.ndarray], Path, dict] | None:
    entry = cache_dir / cache_key(audio.sha256, model)
    manifest_path = entry / "manifest.json"
    if not manifest_path.is_file():
        return None
    try:
        import soundfile as sf
        manifest = json.loads(manifest_path.read_text())
        if (manifest.get("version") != CACHE_VERSION or manifest.get("sha256") != audio.sha256
                or manifest.get("model") != model or manifest.get("sample_rate") != audio.sr
                or manifest.get("n_samples") != audio.n_samples):
            log.info("stem cache entry %s does not match this audio or encoder version; ignoring it", entry.name)
            return None
        stems: dict[str, np.ndarray] = {}
        for name in MODEL_STEMS[model]:
            info = manifest["stems"][name]
            data, sr = sf.read(str(entry / info["file"]), dtype="float32", always_2d=False)
            if sr != audio.sr or data.ndim != 1 or len(data) != audio.n_samples:
                raise ValueError(f"{info['file']} has the wrong shape or sample rate")
            stems[name] = data * np.float32(info.get("gain", 1.0))
        return stems, entry, manifest
    except Exception as exc:                              # a damaged entry is a cache miss, not an error
        log.warning("stem cache entry %s is unreadable (%s); it will be rebuilt", entry.name, exc)
        return None


def _flac_gain(data: np.ndarray) -> float:
    """FLAC is fixed-point: a stem that peaks above full scale is stored scaled down by this factor."""
    peak = float(np.max(np.abs(data))) if data.size else 0.0
    return peak / 0.98 if peak > 0.98 else 1.0


def _through_flac(data: np.ndarray, sr: int) -> np.ndarray:
    """What `data` reads back as after being cached, without touching the disk: with the cache off,
    the analysis still sees exactly the samples a cached run would."""
    import io
    import soundfile as sf
    gain = _flac_gain(data)
    buf = io.BytesIO()
    sf.write(buf, (data / gain).astype(np.float32), sr, format="FLAC", subtype="PCM_24")
    buf.seek(0)
    back, _ = sf.read(buf, dtype="float32", always_2d=False)
    return back * np.float32(gain)


def _cache_store(cache_dir: Path, audio: Audio, model: str, stems: dict[str, np.ndarray], extra: dict) -> Path:
    import soundfile as sf
    entry = cache_dir / cache_key(audio.sha256, model)
    tmp = cache_dir / f".tmp-{entry.name}-{os.getpid()}"
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)
    manifest = {"version": CACHE_VERSION, "sha256": audio.sha256, "model": model, "sample_rate": audio.sr,
                "n_samples": audio.n_samples, "source_name": audio.path.name, "stems": {}, **extra}
    try:
        for name, data in stems.items():
            gain = _flac_gain(data)
            sf.write(str(tmp / f"{name}.flac"), (data / gain).astype(np.float32), audio.sr, format="FLAC", subtype="PCM_24")
            manifest["stems"][name] = {"file": f"{name}.flac", "gain": gain}
        (tmp / "manifest.json").write_text(json.dumps(manifest, indent=1))
        if entry.exists():                                # a stale or damaged entry for this same key
            shutil.rmtree(entry)
        os.replace(tmp, entry)
    finally:
        if tmp.exists():
            shutil.rmtree(tmp, ignore_errors=True)
    return entry


# ------------------------------------------------------------------------------------------ demucs
_MODELS: dict[str, object] = {}


def _load_demucs_model(name: str):
    """Load pretrained Demucs weights (from the local cache when present, else from the network)."""
    if name not in _MODELS:
        from demucs.pretrained import get_model
        _MODELS[name] = get_model(name)
    return _MODELS[name]


def weights_present(name: str) -> bool:
    """True if the model's weights are already on this machine, so loading it needs no network."""
    try:
        from demucs.pretrained import REMOTE_ROOT, _parse_remote_files
        import torch
        import yaml
    except Exception:
        return False
    try:                                                     # Demucs 4.1 keeps its models on the Hugging Face hub
        from demucs.hf import DEFAULT_NAMESPACE, hf_repo_name
        from huggingface_hub import try_to_load_from_cache
        repo = f"{DEFAULT_NAMESPACE}/{hf_repo_name(name)}"
        bag_file = try_to_load_from_cache(repo, f"{name}.yaml")
        if isinstance(bag_file, str):
            sigs = yaml.safe_load(Path(bag_file).read_text())["models"]
            if all(isinstance(try_to_load_from_cache(repo, f"{sig}.safetensors"), str) for sig in sigs):
                return True
    except Exception:
        pass
    try:                                                     # older releases: checkpoints in the torch hub cache
        urls = _parse_remote_files(REMOTE_ROOT / "files.txt")
        sigs = yaml.safe_load((REMOTE_ROOT / f"{name}.yaml").read_text())["models"]
        folder = Path(torch.hub.get_dir()) / "checkpoints"
        return all((folder / urls[sig].rsplit("/", 1)[-1]).is_file() for sig in sigs)
    except Exception:
        return False


def _device_order(requested: str) -> list[str]:
    import torch
    if requested not in ("auto", "cpu", "mps", "cuda"):
        raise ValueError(f"unknown device {requested!r}")
    if requested == "auto":
        if torch.cuda.is_available():
            return ["cuda", "cpu"]
        if getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
            return ["mps", "cpu"]
        return ["cpu"]
    return [requested] if requested == "cpu" else [requested, "cpu"]


def separate_demucs(stereo: np.ndarray, sr: int, model_name: str, device: str = "auto",
                    progress: bool = False, allow_download: bool = True) -> tuple[dict[str, np.ndarray], str]:
    """Run a Demucs model on a (2, n) signal. Returns ({stem: mono float32}, device used).
    Anything that stops the model from being used is raised as SeparationUnavailable. With
    `allow_download=False` weights are only ever read from this machine."""
    try:
        import torch
        from demucs.apply import apply_model
    except Exception as exc:
        raise SeparationUnavailable(f"demucs is not installed ({type(exc).__name__}: {exc})") from exc
    if not allow_download and model_name not in _MODELS and not weights_present(model_name):
        raise SeparationUnavailable(f"the {model_name} weights are not downloaded and downloads are off")
    offline_before = os.environ.get("HF_HUB_OFFLINE")
    try:
        if not allow_download:
            os.environ["HF_HUB_OFFLINE"] = "1"
        model = _load_demucs_model(model_name)
    except (Exception, SystemExit) as exc:                # demucs reports some failures through sys.exit
        raise SeparationUnavailable(f"could not load the {model_name} weights ({type(exc).__name__}: {exc})") from exc
    finally:
        if not allow_download:
            if offline_before is None:
                os.environ.pop("HF_HUB_OFFLINE", None)
            else:
                os.environ["HF_HUB_OFFLINE"] = offline_before
    if tuple(sorted(model.sources)) != tuple(sorted(MODEL_STEMS[model_name])):
        raise SeparationUnavailable(f"{model_name} produced unexpected sources {list(model.sources)}")

    n = stereo.shape[1]
    x = stereo if sr == model.samplerate else resample(stereo, sr, model.samplerate)
    wav = torch.from_numpy(np.ascontiguousarray(x, dtype=np.float32))
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    mix = ((wav - mean) / std)[None]
    last: Exception | None = None
    for dev in _device_order(device):
        try:
            with torch.no_grad():                         # shifts=0: no random time shift, so the result is reproducible
                out = apply_model(model, mix, shifts=0, split=True, overlap=0.25, device=dev, progress=progress)[0]
            mono = (out * std + mean).mean(dim=1).cpu().numpy().astype(np.float32)
            if not np.isfinite(mono).all():
                raise RuntimeError("the model produced non-finite samples")
        except (RuntimeError, NotImplementedError, AssertionError) as exc:
            last = exc
            log.warning("%s failed on %s (%s)", model_name, dev, exc)
            continue
        if sr != model.samplerate:
            mono = resample(mono, model.samplerate, sr)
        stems = {}
        for i, name in enumerate(model.sources):
            s = mono[i][:n]
            stems[name] = np.pad(s, (0, n - len(s))) if len(s) < n else np.ascontiguousarray(s)
        return stems, dev
    raise SeparationUnavailable(f"{model_name} inference failed ({last})")


# --------------------------------------------------------------------------------------------- dsp
def separate_dsp(stereo: np.ndarray, sr: int) -> dict[str, np.ndarray]:
    """A rough four-way split with no neural network, for when Demucs cannot be used.

    The mid channel's spectrogram is divided three ways by median filtering (Driedger et al.'s
    harmonic / percussive / residual): what is stable in time is harmonic, what is broadband in an
    instant is percussive, and what is neither is the residual, which is where a voice with vibrato and
    moving formants tends to land. Then: drums = percussive, bass = everything else below ~180 Hz,
    vocals = the centred residual in the voice band, other = the remainder. It is an approximation, not
    a separation: curves from it are usable, stems from it are not worth listening to.
    """
    import librosa
    mid = stereo.mean(axis=0).astype(np.float32)
    n = len(mid)
    if float(np.max(np.abs(mid))) < SILENCE_PEAK:
        z = np.zeros(n, dtype=np.float32)
        return {"drums": z.copy(), "bass": z.copy(), "other": z.copy(), "vocals": z.copy()}
    S = librosa.stft(mid, n_fft=HPSS_N_FFT, hop_length=HPSS_HOP)
    mag = np.abs(S)
    H, P = librosa.decompose.hpss(mag, kernel_size=HPSS_KERNEL, margin=2.0)
    R = np.maximum(mag - H - P, 0.0)
    total = H + P + R + 1e-10
    freqs = librosa.fft_frequencies(sr=sr, n_fft=HPSS_N_FFT)[:, None]
    low = np.clip((220.0 - freqs) / 70.0, 0.0, 1.0)                     # 1 below 150 Hz, 0 above 220 Hz
    voice = np.clip((freqs - 150.0) / 70.0, 0.0, 1.0) * np.clip((6000.0 - freqs) / 1500.0, 0.0, 1.0)
    side = (stereo[0] - stereo[1]) * 0.5
    if float(np.max(np.abs(side))) > SILENCE_PEAK:
        side_mag = np.abs(librosa.stft(side.astype(np.float32), n_fft=HPSS_N_FFT, hop_length=HPSS_HOP))
        centre = mag ** 2 / (mag ** 2 + side_mag ** 2 + 1e-10)
    else:
        centre = 1.0

    def back(mask) -> np.ndarray:
        return librosa.istft(S * mask, hop_length=HPSS_HOP, n_fft=HPSS_N_FFT, length=n).astype(np.float32)

    drums = back(P / total)
    bass = back((H + R) / total * low)
    vocals = back(R / total * (1.0 - low) * voice * centre)
    other = (mid - drums - bass - vocals).astype(np.float32)             # so the four always sum to the mix
    return {"drums": drums, "bass": bass, "other": other, "vocals": vocals}


# ------------------------------------------------------------------------------------------ public
def separate(audio: Audio, model: str = DEFAULT_MODEL, cache_dir: str | Path | None = None, device: str = "auto",
             use_cache: bool = True, progress: bool = False, allow_download: bool = True) -> StemSet:
    """Separate `audio` into stems with `model`, reading and writing the disk cache."""
    if model not in MODEL_STEMS:
        raise ValueError(f"unknown stem model {model!r}; choose from {', '.join(MODEL_STEMS)}")
    cache = Path(cache_dir).expanduser() if cache_dir else default_cache_dir()
    reasons: list[str] = []
    for candidate in (model, *FALLBACKS[model]):
        fallback = "; ".join(reasons) or None
        if use_cache:
            hit = _cache_load(cache, audio, candidate)
            if hit is not None:
                stems, entry, manifest = hit
                log.info("stems: cache hit for %s (%s)", candidate, entry)
                return StemSet(audio.sr, stems, candidate, model, cache_hit=True, cache_path=entry,
                               fallback_reason=fallback, device=manifest.get("device"))
        t0 = time.perf_counter()
        try:
            if candidate == "dsp":
                stems, used = separate_dsp(audio.stereo, audio.sr), "cpu"
            else:
                stems, used = separate_demucs(audio.stereo, audio.sr, candidate, device, progress, allow_download)
        except SeparationUnavailable as exc:
            reasons.append(f"{candidate} unavailable: {exc}")
            nxt = FALLBACKS[model][len(reasons) - 1] if len(reasons) <= len(FALLBACKS[model]) else None
            log.warning("stems: %s%s", reasons[-1], f"; falling back to {nxt}" if nxt else "")
            continue
        seconds = time.perf_counter() - t0
        entry = None
        if use_cache:
            try:
                entry = _cache_store(cache, audio, candidate, stems, {"device": used, "seconds": round(seconds, 2)})
            except OSError as exc:
                log.warning("stems: could not write the cache at %s (%s); continuing without it", cache, exc)
        reread = _cache_load(cache, audio, candidate) if entry is not None else None
        if reread is not None:                              # use exactly what a later run will read back
            stems = reread[0]
            log.info("stems: separated with %s on %s in %.1f s, cached at %s", candidate, used, seconds, entry)
        else:
            entry = None
            stems = {name: _through_flac(data, audio.sr) for name, data in stems.items()}
            log.info("stems: separated with %s on %s in %.1f s (not cached)", candidate, used, seconds)
        return StemSet(audio.sr, stems, candidate, model, cache_hit=False, cache_path=entry,
                       fallback_reason=fallback, device=used, seconds=seconds)
    raise SeparationUnavailable("; ".join(reasons))        # unreachable: the dsp backend needs nothing


def split_drums(drums: np.ndarray, sr: int) -> dict[str, np.ndarray]:
    """Kick, snare and hi-hat bands of the drum stem (zero-phase Butterworth, order 4 each way)."""
    return {
        "kick": band_filter(drums, sr, high=KICK_BELOW),
        "snare": band_filter(drums, sr, low=SNARE_BAND[0], high=SNARE_BAND[1]),
        "hihat": band_filter(drums, sr, low=HIHAT_ABOVE),
    }


def split_other(other: np.ndarray, sr: int) -> dict[str, np.ndarray]:
    """The `other` stem taken apart twice: by character (HPSS) and by register (bands)."""
    if other.size == 0 or float(np.max(np.abs(other))) < SILENCE_PEAK:
        z = np.zeros_like(other, dtype=np.float32)
        return {k: z.copy() for k in ("other_harm", "other_perc", "low_mid", "mid", "air")}
    import librosa
    harm, perc = librosa.effects.hpss(other.astype(np.float32), n_fft=HPSS_N_FFT, hop_length=HPSS_HOP,
                                      kernel_size=HPSS_KERNEL, margin=HPSS_MARGIN)
    return {
        "other_harm": harm.astype(np.float32),
        "other_perc": perc.astype(np.float32),
        "low_mid": band_filter(other, sr, low=LOW_MID_BAND[0], high=LOW_MID_BAND[1]),
        "mid": band_filter(other, sr, low=MID_BAND[0], high=MID_BAND[1]),
        "air": band_filter(other, sr, low=AIR_ABOVE),
    }


def decompose(stemset: StemSet) -> dict[str, np.ndarray]:
    """Every analysis layer, keyed by the name of the curve it becomes."""
    s, sr = stemset.stems, stemset.sr
    layers: dict[str, np.ndarray] = {}
    layers.update(split_drums(s["drums"], sr))
    layers["bass"] = s["bass"]
    layers["vocals"] = s["vocals"]
    layers.update(split_other(s["other"], sr))
    for extra in ("guitar", "piano"):                     # six-stem models only
        if extra in s:
            layers[extra] = s[extra]
    return layers
