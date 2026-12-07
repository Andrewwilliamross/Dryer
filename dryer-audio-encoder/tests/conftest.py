"""Shared fixtures. Everything runs offline on synthesised audio: the stem model is the DSP fallback and the
tagger is the spectral one unless a test says otherwise, and the stem cache lives in a temporary folder."""
from __future__ import annotations

import numpy as np
import pytest

from audio_encoder import dsp, features, stems
from audio_encoder.audio_io import load_audio
from audio_encoder.pipeline import EncoderConfig, encode_detailed
from audio_encoder.testsignal import make_test_track, write_audio

FPS = 60.0


def pytest_addoption(parser):
    parser.addoption("--run-models", action="store_true", default=False,
                     help="also run the tests that load Demucs / CLAP / PANNs weights (only if already downloaded)")


def pytest_collection_modifyitems(config, items):
    if config.getoption("--run-models"):
        return
    skip = pytest.mark.skip(reason="needs --run-models")
    for item in items:
        if "models" in item.keywords:
            item.add_marker(skip)


@pytest.fixture(scope="session")
def cache_dir(tmp_path_factory):
    return tmp_path_factory.mktemp("stem-cache")


@pytest.fixture(scope="session")
def track():
    """32 s at 120 BPM: intro 0-4, verse 4-12, breakdown 12-16, build-up 16-20, drop 20-28, outro 28-32."""
    return make_test_track(bars=16)


@pytest.fixture(scope="session")
def wav_path(track, tmp_path_factory):
    return write_audio(tmp_path_factory.mktemp("audio") / "track.wav", track)


@pytest.fixture(scope="session")
def config(cache_dir):
    return EncoderConfig(fps=FPS, model="dsp", tagger="spectral", cache_dir=cache_dir)


@pytest.fixture(scope="session")
def result(wav_path, config):
    return encode_detailed(wav_path, config)


@pytest.fixture(scope="session")
def package(result):
    return result.package


@pytest.fixture(scope="session")
def short_track():
    """16 s: the same arrangement at half the length, for tests that need their own encode."""
    return make_test_track(bars=8)


@pytest.fixture(scope="session")
def short_wav(short_track, tmp_path_factory):
    return write_audio(tmp_path_factory.mktemp("audio") / "short.wav", short_track)


@pytest.fixture(scope="session")
def analysis(short_wav, cache_dir):
    """The intermediate products of the short track, for tests that call one stage directly."""
    audio = load_audio(short_wav)
    duration = round(audio.duration, 6)
    n = dsp.num_frames_for(duration, FPS)
    stemset = stems.separate(audio, "dsp", cache_dir)
    layers = stems.decompose(stemset)
    fs = features.extract_features(audio.mono, layers, audio.sr, FPS, duration, n)
    return {"audio": audio, "duration": duration, "num_frames": n, "stemset": stemset, "layers": layers, "features": fs}


def curve(package, name):
    return np.asarray(package["curves"][name], dtype=np.float64)


def frames(package, a, b):
    fps = package["meta"]["fps"]
    return slice(int(a * fps), int(b * fps))
