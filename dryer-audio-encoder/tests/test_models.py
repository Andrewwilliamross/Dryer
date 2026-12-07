"""Tests that load real model weights: Demucs separation and the PANNs / CLAP taggers.

They are skipped unless pytest is run with `--run-models`, and each one is skipped on its own if its
weights are not already on this machine: nothing here ever downloads.

    pytest --run-models
"""
from __future__ import annotations

import importlib.util
import os

import numpy as np
import pytest

from audio_encoder import stems, tagger
from audio_encoder.audio_io import load_audio
from audio_encoder.pipeline import EncoderConfig, encode, encode_detailed
from audio_encoder.serializer import validate_package

pytestmark = pytest.mark.models
FPS = 60.0


def demucs_cached(name: str) -> bool:
    if importlib.util.find_spec("demucs") is None or importlib.util.find_spec("torch") is None:
        return False
    try:
        from demucs.hf import DEFAULT_NAMESPACE, hf_repo_name
        from huggingface_hub import try_to_load_from_cache
        return isinstance(try_to_load_from_cache(f"{DEFAULT_NAMESPACE}/{hf_repo_name(name)}", f"{name}.yaml"), str)
    except Exception:
        return False


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")              # cached weights only
    yield
    os.environ.pop("HF_HUB_OFFLINE", None)


@pytest.fixture(scope="module")
def demucs_package(wav_path, tmp_path_factory):
    if not demucs_cached("htdemucs"):
        pytest.skip("htdemucs weights are not downloaded")
    cache = tmp_path_factory.mktemp("demucs-cache")
    return encode_detailed(wav_path, EncoderConfig(model="htdemucs", tagger="spectral", cache_dir=cache)), cache


def test_htdemucs_separates_and_caches(demucs_package, wav_path):
    result, cache = demucs_package
    assert result.stemset.model == "htdemucs" and not result.stemset.cache_hit and result.stemset.seconds > 0
    assert set(result.stemset.stems) == set(stems.FOUR_STEMS)
    audio = load_audio(wav_path)
    total = sum(result.stemset.stems.values())
    assert np.sqrt(np.mean((total - audio.mono) ** 2)) < 0.1 * np.sqrt(np.mean(audio.mono ** 2))   # the stems add up to the mix
    again = encode_detailed(wav_path, EncoderConfig(model="htdemucs", tagger="spectral", cache_dir=cache))
    assert again.stemset.cache_hit and again.timings["separate"] < 0.5 * result.timings["separate"]
    assert again.package == result.package                  # a cached run writes the same package
    assert validate_package(result.package) == [] and result.package["meta"]["stem_model"] == "htdemucs"


def test_real_stems_sharpen_the_labels(demucs_package, track):
    pkg = demucs_package[0].package
    events = pkg["novelty_events"]

    def labelled(kind, label):
        return sum(any(abs(e["t"] - t) < 0.06 and e["label"] == label for e in events) for t in track.times(kind))

    assert labelled("metallic", "metallic_transient") >= 0.5 * len(track.times("metallic"))
    assert labelled("sub_boom", "sub_boom") >= 2 and labelled("noise_burst", "noisy_burst") >= 1
    assert pkg["phases"]["T_BOOM"] == pytest.approx(track.climax, abs=0.05)
    assert pkg["grid"]["bpm"] == pytest.approx(120.0, abs=0.05)
    f0 = np.asarray(pkg["curves"]["f0_hz"])
    t = (np.arange(len(f0)) + 0.5) / FPS
    truth = np.interp(t, track.f0_times, track.f0_hz)
    both = (f0 > 0) & (np.interp(t, track.f0_times, (track.f0_hz > 0).astype(float)) > 0.99)
    assert np.median(1200 * np.abs(np.log2(f0[both] / truth[both]))) < 30


def test_six_stem_model_adds_guitar_and_piano(wav_path, tmp_path):
    if not demucs_cached("htdemucs_6s"):
        pytest.skip("htdemucs_6s weights are not downloaded")
    pkg = encode(wav_path, EncoderConfig(model="htdemucs_6s", tagger="spectral", pitch_backend="yin", cache_dir=tmp_path))
    assert pkg["meta"]["stem_model"] == "htdemucs_6s" and pkg["meta"]["stems"] == ["drums", "bass", "other", "vocals", "guitar", "piano"]
    assert {"guitar", "piano"} <= set(pkg["curves"]) and validate_package(pkg) == []
    assert pkg["meta"]["stem_fallback"] is None


@pytest.mark.parametrize("name, backend", [("clap", tagger.ClapBackend), ("panns", tagger.PannsBackend)])
def test_neural_tagger_runs_and_is_reported(name, backend, wav_path, cache_dir, track):
    if not backend.cached():
        pytest.skip(f"{name} weights are not downloaded")
    pkg = encode(wav_path, EncoderConfig(model="dsp", tagger=name, pitch_backend="yin", cache_dir=cache_dir, allow_download=False))
    assert pkg["meta"]["tags_backend"] == name and pkg["meta"]["tags_fallback"] is None
    assert validate_package(pkg) == [] and len(pkg["tag_curves"]) >= 3 and len(pkg["novelty_events"]) >= 10
    for values in pkg["tag_curves"].values():
        assert 0.0 <= min(values) and max(values) <= 1.0 and np.std(values) > 0.02


@pytest.mark.parametrize("backend", [tagger.ClapBackend, tagger.PannsBackend])
def test_neural_scores_cover_the_vocabulary(backend, track):
    if not backend.cached():
        pytest.skip("weights are not downloaded")
    model = backend(allow_download=False, device="cpu")
    times, scores = model.label_scores(track.audio.mean(axis=0), track.sr)
    assert scores.shape == (len(times), len(tagger.LABELS)) and np.all(np.isfinite(scores))
    assert scores.min() >= 0.0 and scores.max() <= 1.0 and times[0] == pytest.approx(1.0) and np.all(np.diff(times) > 0)
    again = model.label_scores(track.audio.mean(axis=0), track.sr)[1]
    assert np.allclose(scores, again, atol=1e-5)            # inference is deterministic
