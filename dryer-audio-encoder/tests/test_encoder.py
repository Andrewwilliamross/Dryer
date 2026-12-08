"""Tests for the encoder: curves, pitch and tagger fallbacks, phase ordering, overrides, schema integrity.

The audio is synthesised with known ground truth (`audio_encoder.testsignal`), so most tests compare what
the encoder reports with what was actually played. Nothing here needs the network or any model weights.
"""
from __future__ import annotations

import copy
import json
import math
import socket
import struct

import numpy as np
import pytest
import soundfile as sf

from audio_encoder import cli, dsp, features, mapping, pipeline, serializer, stems, structure, tagger, testsignal
from audio_encoder.audio_io import AudioDecodeError, DRMProtectedError, detect_drm, load_audio
from audio_encoder.pipeline import EncoderConfig, encode, encode_detailed
from audio_encoder.serializer import PHASE_KEYS, validate_package, validate_phases

from conftest import FPS, curve, frames

SR = 44100


def tone(freq, seconds, sr=SR, amp=0.5):
    return (amp * np.sin(2 * np.pi * freq * np.arange(int(seconds * sr)) / sr)).astype(np.float32)


def silence(seconds, sr=SR):
    return np.zeros(int(seconds * sr), dtype=np.float32)


# ============================================================================== normalisation, shaping
class TestNormalisation:
    def test_percentile_scaling_ignores_outliers(self):
        rng = np.random.default_rng(0)
        x = rng.uniform(0.2, 0.4, 5000)
        x[::100] = 4.0                                        # 1 % of frames are ten times too loud
        y, scale = serializer.robust_normalize(x)
        assert 0.39 <= scale <= 0.41                          # the bulk sets the scale, not the outliers
        assert y.max() == 1.0 and y.min() >= 0.0
        assert 0.7 < np.median(y) < 0.8

    def test_sparse_curve_is_scaled_by_its_own_level(self):
        x = np.zeros(6000)
        x[1000:1060] = 0.05                                   # a sound that is there for 1 % of the track
        y, scale = serializer.robust_normalize(x)
        assert scale == pytest.approx(0.05)
        assert y[1030] == pytest.approx(1.0) and y[0] == 0.0

    def test_silence_stays_silent_and_bad_values_are_cleaned(self):
        y, scale = serializer.robust_normalize(np.zeros(100))
        assert scale == 0.0 and not y.any()
        y, _ = serializer.robust_normalize(np.array([0.1, np.nan, np.inf, -3.0, 0.2] * 20))
        assert np.all(np.isfinite(y)) and y.min() >= 0.0 and y.max() <= 1.0

    def test_floor_keeps_separation_residue_small(self):
        residue = np.full(1000, 1e-4)
        y, scale = serializer.robust_normalize(residue, floor=1e-2)
        assert scale == 1e-2 and y.max() == pytest.approx(0.01)

    def test_minmax_normalisation_uses_the_whole_range(self):
        x = np.linspace(100.0, 200.0, 1000)
        y, lo, hi = serializer.minmax_normalize(x)
        assert y.min() == 0.0 and y.max() == 1.0 and 100 < lo < 105 and 195 < hi < 200
        flat, lo, hi = serializer.minmax_normalize(np.full(50, 7.0), min_span=2.0)
        assert np.allclose(flat, 0.5) and hi - lo == pytest.approx(2.0)

    def test_envelope_shaping_attacks_at_once_and_releases_exponentially(self):
        x = np.zeros(120)
        x[10] = 1.0
        y = serializer.shape_envelope(x, FPS, attack=0.0, release=0.1)
        assert y[9] == 0.0 and y[10] == 1.0
        assert y[16] == pytest.approx(math.exp(-1.0), abs=0.01)   # 6 frames at 60 fps is 0.1 s
        assert np.all(np.diff(y[10:]) <= 0) and y.max() <= 1.0

    @pytest.mark.parametrize("duration, fps", [(10.0, 60), (3.3, 60), (188.011973, 60), (16.0, 24), (0.999, 30), (7.0, 29.97)])
    def test_frame_count_is_ceil_of_duration_times_fps(self, duration, fps):
        assert dsp.num_frames_for(duration, fps) == math.ceil(duration * fps)

    def test_frames_cover_their_own_interval(self):
        x = silence(1.0)
        x[int(0.505 * SR)] = 1.0                              # a click half a second in
        rms = dsp.framewise_rms(x, SR, 60, 60)
        assert int(np.argmax(rms)) == int(0.505 * 60) and np.count_nonzero(rms) == 1
        fine = np.zeros(400)
        fine[201] = 1.0                                       # a spike at 0.5025 s on a 400 Hz curve
        assert int(np.argmax(dsp.aggregate(fine, 400.0, 10.0, 10, "max"))) == 5      # still there at 10 fps
        assert dsp.aggregate(fine, 400.0, 10.0, 10, "max").max() == 1.0
        assert len(dsp.aggregate(np.linspace(0, 1, 50), 5.0, 60.0, 600, "mean")) == 600   # upsampling interpolates


# ============================================================================================== stems
class TestStems:
    def test_drum_bands_are_isolated(self):
        mix = tone(60, 2.0) + tone(1000, 2.0) + tone(8000, 2.0)
        bands = stems.split_drums(mix, SR)

        def level(x, f):
            spec = np.abs(np.fft.rfft(x[SR // 2: SR // 2 + SR]))
            return spec[int(f)]                               # one-second window: bin index is Hz

        for name, keep in (("kick", 60), ("snare", 1000), ("hihat", 8000)):
            for f in (60, 1000, 8000):
                ratio = level(bands[name], f) / level(mix, f)
                if f == keep:
                    assert ratio > 0.9, (name, f, ratio)
                else:
                    assert ratio < 0.01, (name, f, ratio)     # more than 40 dB down

    def test_band_filters_are_zero_phase(self):
        x = silence(1.0)
        x[SR // 2] = 1.0
        for name, y in stems.split_drums(x, SR).items():
            if name != "kick":                                # a 120 Hz low-pass has no sharp peak to time
                assert abs(int(np.argmax(np.abs(y))) - SR // 2) <= 1, name

    def test_other_is_split_by_character_and_by_register(self):
        clicks = silence(4.0)
        clicks[SR // 2::SR // 2] = 0.9
        clicks = np.convolve(clicks, np.hanning(32), mode="same").astype(np.float32)
        steady = tone(440, 4.0, amp=0.3)
        layers = stems.split_other(steady + clicks, SR)
        rms = lambda v: float(np.sqrt(np.mean(np.square(v, dtype=np.float64))))  # noqa: E731
        t = int(1.0 * SR)                                     # the click at one second, 10 ms either side
        assert rms(layers["other_perc"][t - 441:t + 441]) > 3 * rms(layers["other_perc"][t + 4410:t + 13230])
        assert rms(layers["other_harm"][t + 4410:t + 13230]) > 5 * rms(layers["other_perc"][t + 4410:t + 13230])
        bands = stems.split_other(tone(250, 2.0) + tone(1200, 2.0) + tone(9000, 2.0), SR)
        full = rms(tone(250, 2.0))
        for name in ("low_mid", "mid", "air"):
            assert rms(bands[name]) == pytest.approx(full, rel=0.05), name          # each tone lands in exactly one band
        assert rms(bands["low_mid"] + bands["mid"] + bands["air"]) == pytest.approx(full * 3 ** 0.5, rel=0.05)
        quiet = stems.split_other(silence(1.0), SR)
        assert set(quiet) == {"other_harm", "other_perc", "low_mid", "mid", "air"} and not any(v.any() for v in quiet.values())

    def test_cache_is_keyed_by_content_and_model(self, short_wav, tmp_path):
        audio = load_audio(short_wav)
        first = stems.separate(audio, "dsp", tmp_path)
        assert not first.cache_hit and first.cache_path.name == f"{audio.sha256[:16]}-dsp"
        assert (first.cache_path / "manifest.json").is_file() and (first.cache_path / "drums.flac").is_file()
        second = stems.separate(audio, "dsp", tmp_path)
        assert second.cache_hit and second.model == "dsp"
        for name in first.stems:
            assert np.array_equal(first.stems[name], second.stems[name])       # a re-run sees exactly the same samples
        assert np.allclose(sum(first.stems.values()), audio.mono, atol=1e-4)   # the four stems still sum to the mix
        assert stems.cache_key("ab" * 32, "htdemucs") != stems.cache_key("ab" * 32, "htdemucs_6s")
        (first.cache_path / "manifest.json").write_text("{not json")           # a damaged entry is rebuilt, not trusted
        third = stems.separate(audio, "dsp", tmp_path)
        assert not third.cache_hit and json.loads((third.cache_path / "manifest.json").read_text())["model"] == "dsp"
        assert not stems.separate(audio, "dsp", tmp_path, use_cache=False).cache_hit

    def test_six_stem_request_falls_back_to_four_stems(self, short_wav, tmp_path, monkeypatch):
        audio = load_audio(short_wav)
        calls = []

        def fake_demucs(stereo, sr, model_name, device="auto", progress=False, allow_download=True):
            calls.append(model_name)
            if model_name == "htdemucs_6s":
                raise stems.SeparationUnavailable("weights not found")
            return {k: (audio.mono / 4).astype(np.float32) for k in stems.FOUR_STEMS}, "cpu"

        monkeypatch.setattr(stems, "separate_demucs", fake_demucs)
        out = stems.separate(audio, "htdemucs_6s", tmp_path)
        assert calls == ["htdemucs_6s", "htdemucs"]
        assert out.model == "htdemucs" and out.requested_model == "htdemucs_6s"
        assert "htdemucs_6s unavailable" in out.fallback_reason and set(out.stems) == set(stems.FOUR_STEMS)
        assert out.cache_path.name.endswith("-htdemucs")                       # cached under what actually ran

    def test_no_demucs_at_all_falls_back_to_dsp(self, short_wav, tmp_path, monkeypatch):
        def unavailable(*args, **kwargs):
            raise stems.SeparationUnavailable("demucs is not installed")

        monkeypatch.setattr(stems, "separate_demucs", unavailable)
        out = stems.separate(load_audio(short_wav), "htdemucs_6s", tmp_path)
        assert out.model == "dsp" and out.fallback_reason.count("unavailable") == 2
        with pytest.raises(ValueError):
            stems.separate(load_audio(short_wav), "spleeter", tmp_path)

    def test_offline_never_loads_weights_that_are_not_here(self, short_wav, tmp_path, monkeypatch):
        monkeypatch.setattr(stems, "weights_present", lambda name: False)
        monkeypatch.setattr(stems, "_MODELS", {})
        monkeypatch.setattr(stems, "_load_demucs_model", lambda name: (_ for _ in ()).throw(AssertionError("tried to load weights")))
        pytest.importorskip("demucs")
        out = stems.separate(load_audio(short_wav), "htdemucs", tmp_path, allow_download=False)
        assert out.model == "dsp" and "downloads are off" in out.fallback_reason

    def test_unwritable_cache_is_not_fatal(self, short_wav, tmp_path, monkeypatch):
        monkeypatch.setattr(stems, "_cache_store", lambda *a, **k: (_ for _ in ()).throw(PermissionError("read-only file system")))
        out = stems.separate(load_audio(short_wav), "dsp", tmp_path / "ro")
        assert out.model == "dsp" and out.cache_path is None and not out.cache_hit and set(out.stems) == set(stems.FOUR_STEMS)

    def test_fallback_is_recorded_in_meta(self, short_wav, tmp_path, monkeypatch):
        monkeypatch.setattr(stems, "separate_demucs", lambda *a, **k: (_ for _ in ()).throw(stems.SeparationUnavailable("no weights")))
        pkg = encode(short_wav, EncoderConfig(model="htdemucs_6s", tagger="spectral", pitch_backend="yin", cache_dir=tmp_path))
        assert pkg["meta"]["stem_model"] == "dsp" and pkg["meta"]["stem_model_requested"] == "htdemucs_6s"
        assert "htdemucs_6s unavailable" in pkg["meta"]["stem_fallback"]
        assert validate_package(pkg) == []


# ============================================================================================= curves
class TestCurves:
    def test_every_curve_has_num_frames_values_in_bounds(self, package):
        meta = package["meta"]
        n = meta["num_frames"]
        assert n == math.ceil(meta["duration"] * meta["fps"]) == 1920
        for name in serializer.CORE_CURVES:
            assert name in package["curves"], name
        for group in ("curves", "tag_curves"):
            for name, values in package[group].items():
                a = np.asarray(values, dtype=np.float64)
                assert len(a) == n, name
                assert np.all(np.isfinite(a)) and a.min() >= 0.0, name
                if name not in serializer.HZ_CURVES:
                    assert a.max() <= 1.0, name
        assert max(package["curves"]["f0_hz"]) < 2200 and min(package["curves"]["f0_hz"]) == 0

    def test_values_are_rounded_to_three_decimals(self, package):
        for values in package["curves"].values():
            assert all(round(v, 3) == v for v in values[:400])

    def test_energy_curves_follow_the_arrangement(self, package, track):
        sec = {s["label"]: (s["start"], s["end"]) for s in track.sections}
        mean = lambda name, label: curve(package, name)[frames(package, *sec[label])].mean()  # noqa: E731
        assert mean("rms", "drop") > 2 * mean("rms", "intro")
        assert mean("kick", "drop") > 4 * mean("kick", "breakdown")           # no kick in the breakdown
        assert mean("bass", "verse") > 1.5 * mean("bass", "build_up")         # the bass sits out the build-up (the DSP split is rough)
        assert mean("hihat", "drop") > mean("hihat", "intro")

    def test_onset_detector_times_hits_to_a_few_milliseconds(self):
        x = silence(4.0)
        true = np.array([0.5, 1.0, 1.75, 2.5, 3.25])
        burst = (np.random.default_rng(1).standard_normal(2205) * np.exp(-np.arange(2205) / 400)).astype(np.float32)
        for t in true:
            i = int(t * SR)
            x[i:i + len(burst)] += burst
        found = features.detect_onsets(x, SR, smooth_hz=90.0, min_gap=0.06)
        features.rate_onsets(found)
        assert len(found["times"]) == len(true)
        assert np.max(np.abs(found["times"] - true)) < 0.005
        assert np.all(found["strengths"] > 0.5)

    def test_kick_spikes_land_on_the_kicks(self, package, track):
        spikes = curve(package, "kick_transient")
        hit = [spikes[max(0, int(t * FPS) - 1): int(t * FPS) + 2].max() > 0.2 for t in track.times("kick")]
        assert np.mean(hit) > 0.9
        between = [spikes[int((t + 0.25) * FPS)] for t in track.times("kick") if 12 > t > 4]   # verse: kicks are 1 s apart
        assert np.mean(between) < 0.05                        # and back to nothing in between

    def test_spike_curve_is_one_frame_up_then_decays(self):
        c = features.spike_curve(np.array([0.5]), np.array([0.8]), 60.0, 120, release=0.05)
        assert c[29] == 0.0 and c[30] == pytest.approx(0.8) and 0 < c[33] < c[31] < 0.8 and c[60] < 0.01

    def test_a_kick_click_does_not_count_as_a_snare(self):
        on = {"kick": {"times": np.array([1.0, 2.0]), "jumps": np.array([0.5, 0.5]), "strengths": np.zeros(2)},
              "snare": {"times": np.array([1.003, 2.002, 2.5]), "jumps": np.array([0.05, 0.4, 0.3]), "strengths": np.zeros(3)}}
        features.drop_leakage(on)
        assert on["snare"]["times"].tolist() == [2.002, 2.5]  # 20 dB below a coincident kick: spill; 2 dB below: a snare

    def test_brightness_and_rolloff_track_timbre(self):
        dark, bright = tone(200, 2.0), tone(200, 2.0, amp=0.2) + tone(6000, 2.0)
        mix = np.concatenate([dark, bright])
        rms = dsp.framewise_rms(mix, SR, FPS, 240)
        out, info = features.timbre_curves(mix, SR, FPS, 240, rms)
        for name in ("brightness", "rolloff"):
            assert out[name][30:90].mean() < 0.1 and out[name][150:210].mean() > 0.9, name
        assert info["brightness_hz"][0] < 400 and info["brightness_hz"][1] > 3000

    def test_stress_is_shaped_to_the_lifecycle(self, package):
        stress, ph = curve(package, "stress"), package["phases"]
        at = lambda t: stress[min(len(stress) - 1, int(t * FPS))]  # noqa: E731
        assert stress[0] == 0.0 and stress[-1] < 0.05
        assert at(ph["T_BOOM"]) == 1.0
        assert abs(at(ph["T_FAIL"]) - features.STRESS_AT_FAIL) < 0.2
        assert at(ph["T_RUN"]) < at(ph["T_FAIL"]) < at(ph["T_SOCK"]) < 1.0
        assert stress[int(ph["T_LAB"] * FPS): int(ph["T_RE"] * FPS)].min() > 0.5       # held high until reassembly

    def test_beat_and_bar_phase_are_sawtooths(self, package):
        beat = curve(package, "beat_phase")
        wraps = np.flatnonzero(np.diff(beat) < -0.5)
        assert 60 <= len(wraps) <= 66                         # 64 beats in 32 s at 120 BPM
        assert np.all(np.abs(np.diff(wraps) - 30) <= 1)       # every 30 frames
        assert beat.max() < 1.0 and len(np.flatnonzero(np.diff(curve(package, "bar_phase")) < -0.5)) in (15, 16)

    def test_other_fps(self, short_wav, cache_dir):
        for fps in (24, 30.0):
            pkg = encode(short_wav, EncoderConfig(fps=fps, model="dsp", tagger="spectral", pitch_backend="yin", cache_dir=cache_dir))
            n = math.ceil(pkg["meta"]["duration"] * fps)
            assert pkg["meta"]["num_frames"] == n and all(len(v) == n for v in pkg["curves"].values())
            assert validate_package(pkg) == []
        with pytest.raises(ValueError):
            encode(short_wav, EncoderConfig(fps=0, cache_dir=cache_dir))


# ============================================================================================== pitch
def melody(sr=SR):
    """Three notes with vibrato and a gap: 220 Hz, 330 Hz, silence, 440 Hz. Returns (signal, [(start, end, hz)])."""
    notes, parts, spans, t0 = [(220.0, 1.0), (330.0, 1.0), (0.0, 0.5), (440.0, 1.0)], [], [], 0.0
    for f, d in notes:
        t = np.arange(int(d * sr)) / sr
        if f:
            fi = f * 2 ** (0.2 / 12 * np.sin(2 * np.pi * 5.5 * t))
            ph = 2 * np.pi * np.cumsum(fi) / sr
            y = sum(np.sin(k * ph) / k for k in range(1, 6)) * np.clip(t / 0.02, 0, 1) * np.clip((d - t) / 0.02, 0, 1) * 0.2
            spans.append((t0, t0 + d, f))
        else:
            y = np.zeros(len(t))
        parts.append(y)
        t0 += d
    return np.concatenate(parts).astype(np.float32), spans


class TestPitch:
    @pytest.mark.parametrize("backend, cents", [("pyin", 40), ("yin", 40), ("autocorr", 60)])
    def test_each_backend_tracks_a_known_melody(self, backend, cents):
        y, spans = melody()
        track, used = features.estimate_pitch(y, SR, backend=backend)
        assert used == backend
        t = np.arange(len(track.f0)) / track.rate
        for a, b, hz in spans:
            inside = (t > a + 0.1) & (t < b - 0.1)
            assert np.mean(track.f0[inside] > 0) > 0.9, (backend, hz)
            err = 1200 * np.abs(np.log2(track.f0[inside & (track.f0 > 0)] / hz))
            assert np.median(err) < cents, (backend, hz, np.median(err))
            assert np.mean(track.confidence[inside]) > 0.5
        gap = (t > 2.1) & (t < 2.4)
        assert not track.f0[gap].any()                        # nothing is sung in the gap
        assert np.all(np.isfinite(track.f0)) and track.f0.min() >= 0

    @pytest.mark.parametrize("backend", ["pyin", "yin", "autocorr"])
    def test_noise_and_silence_have_no_pitch(self, backend):
        noise = (0.2 * np.random.default_rng(3).standard_normal(2 * SR)).astype(np.float32)
        for y in (noise, silence(2.0)):
            track, _ = features.estimate_pitch(y, SR, backend=backend)
            assert np.mean(track.f0 > 0) < 0.05

    def test_backends_fall_back_in_order(self, monkeypatch):
        y, _ = melody()

        def broken(*args, **kwargs):
            raise RuntimeError("numba refused to compile")

        assert features.backend_order("auto") == ["pyin", "yin", "autocorr"]
        assert features.backend_order("yin") == ["yin", "autocorr"]
        monkeypatch.setitem(features._PITCH_FUNCS, "pyin", broken)
        track, used = features.estimate_pitch(y, SR, backend="auto")
        assert used == "yin" and np.mean(track.f0 > 0) > 0.5
        monkeypatch.setitem(features._PITCH_FUNCS, "yin", broken)
        track, used = features.estimate_pitch(y, SR, backend="pyin")
        assert used == "autocorr" and np.mean(track.f0 > 0) > 0.5
        monkeypatch.setitem(features._PITCH_FUNCS, "autocorr", broken)
        with pytest.raises(RuntimeError):
            features.estimate_pitch(y, SR)
        with pytest.raises(ValueError):
            features.backend_order("crepe")

    def test_encode_survives_every_pitch_backend_failing(self, short_wav, cache_dir, monkeypatch):
        for name in features.PITCH_BACKENDS:
            monkeypatch.setitem(features._PITCH_FUNCS, name, lambda *a, **k: (_ for _ in ()).throw(RuntimeError("broken")))
        pkg = encode(short_wav, EncoderConfig(model="dsp", tagger="spectral", cache_dir=cache_dir))
        assert pkg["meta"]["pitch_backend"] == "none"
        assert not any(pkg["curves"]["f0_hz"]) and not any(pkg["curves"]["pitch_norm"])
        assert validate_package(pkg) == []

    def test_fallback_backend_is_reported(self, short_wav, cache_dir, monkeypatch):
        monkeypatch.setitem(features._PITCH_FUNCS, "pyin", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("broken")))
        pkg = encode(short_wav, EncoderConfig(model="dsp", tagger="spectral", cache_dir=cache_dir))
        assert pkg["meta"]["pitch_backend"] == "yin" and pkg["meta"]["pitch_backend_requested"] == "auto"
        assert max(pkg["curves"]["pitch_norm"]) > 0.5

    def test_pitch_curves_are_bounded_and_follow_the_lead(self, package, track):
        f0, norm, conf = curve(package, "f0_hz"), curve(package, "pitch_norm"), curve(package, "pitch_confidence")
        assert norm.min() >= 0.0 and norm.max() <= 1.0 and conf.min() >= 0.0 and conf.max() <= 1.0
        assert f0.min() == 0.0 and np.all(np.isfinite(f0)) and f0.max() < features.MELODY_RANGE[1]
        assert norm.std() > 0.15 and len(np.unique(norm)) > 50          # a melody, not a constant
        t = (np.arange(len(f0)) + 0.5) / FPS
        truth = np.interp(t, track.f0_times, track.f0_hz)
        sung = np.interp(t, track.f0_times, (track.f0_hz > 0).astype(float)) > 0.99
        both = sung & (f0 > 0)
        assert both.sum() > 0.5 * sung.sum()                            # most of the lead is found
        cents = 1200 * np.abs(np.log2(f0[both] / truth[both]))
        assert np.median(cents) < 50
        assert np.corrcoef(norm[both], np.log2(truth[both]))[0, 1] > 0.6   # higher note, higher pitch_norm
        lo, hi = package["meta"]["pitch"]["range_hz"]
        assert 120 < lo < 320 and 600 < hi < 1300                       # the lead spans A3 to G5
        raw = curve(package, "f0_hz_raw")
        assert np.array_equal(raw > 0, f0 > 0) and not np.array_equal(raw, f0)

    def test_pitch_norm_holds_through_gaps(self):
        y, spans = melody()
        layers = {"vocals": y, "other_harm": np.zeros_like(y)}
        n = dsp.num_frames_for(len(y) / SR, FPS)
        out, info = features.pitch_curves(layers, SR, FPS, n, mix_level=0.1)
        assert out["f0_hz"][int(2.25 * FPS)] == 0.0                     # the gap is unvoiced...
        assert out["pitch_norm"][int(2.25 * FPS)] == pytest.approx(out["pitch_norm"][int(1.8 * FPS)], abs=0.05)  # ...but held
        assert out["pitch_norm"][int(0.5 * FPS)] < 0.1 and out["pitch_norm"][int(3.0 * FPS)] > 0.9
        assert info["sources"]["vocals"] > 0.7 and info["backend"] == "pyin"


# ============================================================================================= tagger
def isolated(sound, lead=0.5, tail=1.0):
    return np.concatenate([silence(lead), sound.astype(np.float32), silence(tail)])


class TestTagger:
    def test_spectral_rules_name_isolated_sounds(self):
        rng = np.random.default_rng(5)
        sounds = {
            "sub_boom": testsignal._sub_boom(SR),
            "kick": testsignal._kick(SR),
            "hihat": testsignal._hat(SR, rng),
            "metallic_transient": testsignal._metallic(SR, 1480.0),
            "noisy_burst": testsignal._noise_burst(SR, rng),
            "synth_stab": testsignal._stab(SR, 220.0),
        }
        for expected, sound in sounds.items():
            got = tagger.classify_sound(isolated(sound), SR, t=0.5)
            assert got["label"] == expected, (expected, got["label"], got["scores"])
            assert 0.0 < got["confidence"] <= 1.0 and got["band"] in serializer.BANDS
        snare = tagger.classify_sound(isolated(testsignal._snare(SR, rng)), SR, t=0.5, family="drums")
        assert snare["label"] == "snare"
        assert tagger.classify_sound(silence(1.0), SR, t=0.5)["confidence"] <= 0.2      # nothing there: says so

    def test_bands_are_reported(self):
        assert tagger.classify_sound(isolated(testsignal._sub_boom(SR)), SR, t=0.5)["band"] == "sub"
        assert tagger.classify_sound(isolated(testsignal._hat(SR, np.random.default_rng(0))), SR, t=0.5)["band"] == "air"

    def test_named_backend_falls_back_to_spectral(self, monkeypatch):
        def no_weights(self, allow_download=False, device="auto"):
            raise tagger.TaggerUnavailable("Cnn14_mAP=0.431.pth is not in ~/panns_data")

        monkeypatch.setattr(tagger.PannsBackend, "__init__", no_weights)
        monkeypatch.setattr(tagger.ClapBackend, "__init__", no_weights)
        for name in ("panns", "clap"):
            backend, reason = tagger.resolve_backend(name)
            assert backend is None and reason.startswith(f"{name} unavailable")
        assert tagger.resolve_backend("spectral") == (None, None)
        with pytest.raises(ValueError):
            tagger.resolve_backend("yamnet")

    def test_fallback_is_recorded_in_meta_and_output_is_complete(self, short_wav, cache_dir, monkeypatch):
        monkeypatch.setattr(tagger.ClapBackend, "__init__", lambda self, **k: (_ for _ in ()).throw(tagger.TaggerUnavailable("no weights")))
        pkg = encode(short_wav, EncoderConfig(model="dsp", tagger="clap", pitch_backend="yin", cache_dir=cache_dir))
        meta = pkg["meta"]
        assert meta["tags_backend"] == "spectral" and meta["tags_backend_requested"] == "clap"
        assert "clap unavailable" in meta["tags_fallback"]
        assert len(pkg["novelty_events"]) > 5 and len(pkg["tag_curves"]) >= 3 and validate_package(pkg) == []

    def test_auto_never_touches_the_network(self, short_wav, cache_dir, monkeypatch):
        def no_network(*args, **kwargs):
            raise AssertionError("the encoder tried to open a network connection")

        monkeypatch.setattr(socket.socket, "connect", no_network)
        monkeypatch.setattr(socket, "create_connection", no_network)
        monkeypatch.setattr(tagger.PannsBackend, "cached", staticmethod(lambda: False))
        monkeypatch.setattr(tagger.ClapBackend, "cached", staticmethod(lambda: False))
        assert tagger.resolve_backend("auto") == (None, None)
        pkg = encode(short_wav, EncoderConfig(model="dsp", tagger="auto", pitch_backend="yin", cache_dir=cache_dir))
        assert pkg["meta"]["tags_backend"] == "spectral" and pkg["meta"]["tags_fallback"] is None

    def test_cached_checks_do_not_download(self, monkeypatch):
        monkeypatch.setattr(socket.socket, "connect", lambda *a, **k: (_ for _ in ()).throw(AssertionError("network")))
        assert isinstance(tagger.PannsBackend.cached(), bool) and isinstance(tagger.ClapBackend.cached(), bool)

    def _tag(self, analysis, **kwargs):
        a, fs = analysis["audio"], analysis["features"]
        return tagger.tag(a.mono, a.sr, FPS, analysis["num_frames"], analysis["duration"], fs.onsets, fs.novelty, fs.novelty_rate,
                          stems=analysis["stemset"].stems, layers=analysis["layers"],
                          context={"vocals": fs.curves["vocals"], "pitch_confidence": fs.curves["pitch_confidence"],
                                   "vocals_db": fs.levels_db["vocals"]}, **kwargs)

    def test_a_neural_backend_is_blended_in(self, analysis, monkeypatch):
        class Fake:
            name, floor = "clap", 0.05

            def label_scores(self, y, sr):
                centres = np.arange(1.0, len(y) / sr, 1.0)
                probs = np.full((len(centres), len(tagger.LABELS)), 0.01)
                probs[centres > 8, tagger.LABELS.index("metallic_transient")] = 0.9   # "hears" metal in the second half
                return centres, probs

        plain = self._tag(analysis, backend="spectral")
        monkeypatch.setattr(tagger, "resolve_backend", lambda *a, **k: (Fake(), None))
        res = self._tag(analysis, backend="clap")
        assert res.backend == "clap" and res.fallback_reason is None
        early, late = slice(0, int(7 * FPS)), slice(int(10 * FPS), int(15 * FPS))
        assert res.curves["metallic"][late].mean() > res.curves["metallic"][early].mean() + 0.3
        count = lambda r: sum(e["label"] == "metallic_transient" for e in r.events)  # noqa: E731
        assert count(res) >= count(plain)

    def test_a_backend_that_fails_mid_run_falls_back(self, analysis, monkeypatch):
        class Broken:
            name, floor = "panns", 0.03

            def label_scores(self, y, sr):
                raise RuntimeError("MPS backend out of memory")

        monkeypatch.setattr(tagger, "resolve_backend", lambda *a, **k: (Broken(), None))
        res = self._tag(analysis, backend="panns")
        assert res.backend == "spectral" and "failed during inference" in res.fallback_reason and res.events

    def test_events_are_what_stands_out(self):
        kicks = [{"t": 0.5 * i, "intensity": 0.8, "label": "kick", "confidence": 0.9, "band": "sub"} for i in range(20)]
        clang = {"t": 4.3, "intensity": 0.7, "label": "metallic_transient", "confidence": 0.8, "band": "high"}
        late = {"t": 30.0, "intensity": 0.8, "label": "kick", "confidence": 0.9, "band": "sub"}   # first kick after a long break
        chosen = tagger.select_events(sorted(kicks + [clang, late], key=lambda e: e["t"]), limit=3)
        assert [e["t"] for e in chosen] == [0.0, 4.3, 30.0]
        assert tagger.select_events(kicks, limit=0) == []

    def test_event_fields(self, package):
        events = package["novelty_events"]
        assert len(events) >= 10 and [e["t"] for e in events] == sorted(e["t"] for e in events)
        for e in events:
            assert set(serializer.EVENT_KEYS) <= set(e)
            assert 0 <= e["t"] <= package["meta"]["duration"] and 0 <= e["intensity"] <= 1 and 0 <= e["confidence"] <= 1
            assert e["label"] in tagger.LABELS and e["band"] in serializer.BANDS
        assert len(events) <= round(tagger.EVENTS_PER_MINUTE * package["meta"]["duration"] / 60) + 6

    def test_riser_detector_wants_a_ramp_not_a_step(self):
        t = np.arange(8 * SR) / SR
        rng = np.random.default_rng(2)
        sweep_f = 300.0 * (9000.0 / 300.0) ** (t / 8)
        ramp = (np.sin(2 * np.pi * np.cumsum(sweep_f) / SR) * (0.05 + 0.95 * t / 8) * 0.5).astype(np.float32)
        act, rate = tagger.riser_activation(tagger.analyse(ramp, SR, full=False))
        assert act[int(2 * rate): int(6 * rate)].mean() > 0.4
        step = np.concatenate([tone(200, 4.0, amp=0.1), tone(200, 4.0, amp=0.1) + tone(5000, 4.0, amp=0.4)]) \
            + (0.001 * rng.standard_normal(8 * SR)).astype(np.float32)
        act, rate = tagger.riser_activation(tagger.analyse(step, SR, full=False))
        assert act.max() < 0.3                                # something entering is not a riser


# ============================================================================= richness (criterion 3)
class TestRichness:
    def test_named_curves_do_not_collapse(self, package):
        for name in ("other_perc", "air", "pitch_norm", "other_harm", "onset_flux", "brightness", "stress"):
            c = curve(package, name)
            assert c.std() > 0.05 and len(np.unique(c)) > 50 and c.max() > 0.8, name

    def test_air_and_perc_reflect_distinct_moments(self, package, track):
        air, perc = curve(package, "air"), curve(package, "other_perc")
        sec = {s["label"]: (s["start"], s["end"]) for s in track.sections}
        late_build = frames(package, sec["build_up"][0] + 2.0, sec["build_up"][1])
        assert air[late_build].mean() > 3 * air[frames(package, *sec["verse"])].mean()        # the riser is the air
        assert air[late_build].mean() > 3 * air[frames(package, *sec["intro"])].mean()
        # every sample hit shows up as a spike in a transient curve (which one depends on the stem split)
        spikes = np.max([curve(package, k) for k in ("perc_transient", "snare_transient", "hihat_transient")], axis=0)
        near = [spikes[int(t * FPS): int(t * FPS) + 4].max() for t in track.times("metallic")]
        assert np.mean(np.array(near) > 0.15) >= 0.8
        assert curve(package, "perc_transient").max() == 1.0 and (curve(package, "perc_transient") > 0.3).mean() < 0.2   # spikes, not a pedestal
        assert perc[frames(package, *sec["drop"])].mean() > 1.5 * perc[frames(package, *sec["intro"])].mean()

    def test_tag_curves_are_distinct_categories(self, package, track):
        tags = {k: np.asarray(v) for k, v in package["tag_curves"].items()}
        assert len(tags) >= 4 and set(tags) <= set(tagger.CATEGORIES)
        for name, c in tags.items():
            assert c.std() > 0.03 and c.max() > 0.5 and len(np.unique(c)) > 20, name
        names = list(tags)
        for i, a in enumerate(names):
            for b in names[i + 1:]:
                assert abs(np.corrcoef(tags[a], tags[b])[0, 1]) < 0.97, (a, b)                # no two are the same curve
        sec = {s["label"]: (s["start"], s["end"]) for s in track.sections}
        riser = tags["riser"]
        assert riser[frames(package, sec["build_up"][0] + 1.0, sec["build_up"][1])].mean() > 0.4
        assert riser[frames(package, *sec["verse"])].mean() < 0.1 and riser[frames(package, *sec["drop"])].mean() < 0.1
        assert tags["sub"][frames(package, *sec["drop"])].mean() > 2 * tags["sub"][frames(package, *sec["breakdown"])].mean()
        assert tags["percussive"][frames(package, *sec["drop"])].mean() > 3 * tags["percussive"][frames(package, *sec["intro"])].mean()

    def test_events_carry_different_sound_types(self, package, track):
        events = package["novelty_events"]
        labels = {e["label"] for e in events}
        assert len(labels) >= 5 and len({e["band"] for e in events}) >= 3
        assert len({round(e["intensity"], 2) for e in events}) >= 8

        def labelled(kind, label, tol=0.06):
            return sum(any(abs(e["t"] - t) < tol and e["label"] == label for e in events) for t in track.times(kind))

        assert labelled("sub_boom", "sub_boom") >= 2                    # of 3
        assert labelled("metallic", "metallic_transient") >= 2          # of 7
        assert labelled("noise_burst", "noisy_burst") >= 1              # of 2
        risers = [e for e in events if e["label"] == "high_riser"]
        assert risers and all(16.0 <= e["t"] <= 20.0 for e in risers)   # the riser runs through the build-up
        assert "kick" in labels and sum(e["label"] == "kick" for e in events) < 0.3 * len(track.times("kick"))  # not every kick


# ========================================================================================== structure
def regular_grid(duration, bpm=120.0, first=0.0):
    beats = np.arange(first, duration, 60.0 / bpm)
    return structure.Grid(bpm=bpm, beats=beats, downbeats=beats[::4], meter=4, regularity=1.0, source="mix", method="steady")


class TestStructure:
    def test_grid_matches_the_known_tempo(self, package):
        grid = package["grid"]
        assert grid["bpm"] == package["meta"]["bpm"] == pytest.approx(120.0, abs=0.1)
        beats, down = np.array(grid["beats"]), np.array(grid["downbeats"])
        assert 62 <= len(beats) <= 66 and np.all(np.diff(beats) > 0) and beats[-1] < package["meta"]["duration"]
        off = np.abs((beats + 0.25) % 0.5 - 0.25)             # distance to the nearest true beat
        assert np.median(off) < 0.010 and off.max() < 0.030
        assert set(down) <= set(beats) and len(down) in (16, 17)
        assert np.median(np.abs((down + 1.0) % 2.0 - 1.0)) < 0.03     # downbeats are the bar lines
        assert package["meta"]["beat_grid"]["method"] == "steady"

    def test_steady_fit_recovers_tempo_and_phase_exactly(self):
        true = 0.137 + np.arange(200) * (60.0 / 93.7)
        hits = np.sort(np.concatenate([true, true[::2] + 0.5 * 60.0 / 93.7 / 2]))      # plus some off-beat sixteenths
        jitter = np.random.default_rng(4).normal(0, 0.002, len(hits))
        beats, period, coherence = structure._steady_grid(hits + jitter, np.ones(len(hits)), 60.0 / 93.2, 128.0)
        assert 60.0 / period == pytest.approx(93.7, abs=0.01) and coherence > 0.45
        assert np.max(np.abs(beats[:150] - (true[0] + np.arange(150) * 60.0 / 93.7))) < 0.004

    def test_wandering_tempo_is_not_forced_onto_a_grid(self):
        periods = np.linspace(0.50, 0.62, 160)                 # a drummer slowing down by a fifth
        hits = np.cumsum(periods)
        assert structure._steady_grid(hits, np.ones(len(hits)), 0.56, float(hits[-1]) + 1) is None

    def test_no_beat_no_grid(self, tmp_path):
        g = structure.estimate_grid(silence(3.0), SR, 3.0)
        assert g.bpm == 0.0 and len(g.beats) == 0 and len(g.downbeats) == 0

    def test_sections_cover_the_track_and_find_its_shape(self, package, track):
        sections = package["sections"]
        assert sections[0]["start"] == 0 and sections[-1]["end"] == pytest.approx(package["meta"]["duration"], abs=1e-3)
        for a, b in zip(sections, sections[1:]):
            assert a["end"] == b["start"] and a["start"] < a["end"]
        assert all(s["label"] in serializer.SECTION_LABELS and 0 <= s["energy"] <= 1 for s in sections)
        assert 4 <= len(sections) <= 7
        assert sections[0]["label"] == "intro" and sections[-1]["label"] == "outro"

        def label_at(t):
            return next(s["label"] for s in sections if s["start"] <= t < s["end"])

        assert label_at(8.0) == "verse" and label_at(24.0) == "drop" and label_at(18.5) == "build_up"
        drop = next(s for s in sections if s["label"] == "drop")
        assert drop["energy"] == max(s["energy"] for s in sections)
        assert drop["start"] == package["phases"]["T_BOOM"]    # the drop starts on the climax
        down = np.array(package["grid"]["downbeats"])
        for s in sections[1:]:
            assert np.min(np.abs(down - s["start"])) < 0.01    # sections start on downbeats

    def test_climax_is_the_drop(self, package, track):
        d, boom = package["meta"]["duration"], package["phases"]["T_BOOM"]
        assert 0.55 * d <= boom <= 0.85 * d
        assert boom == pytest.approx(track.climax, abs=0.05)
        assert package["meta"]["climax"]["method"] == "auto"
        assert curve(package, "kick_transient")[int(boom * FPS): int(boom * FPS) + 2].max() > 0.5   # it lands on the hit

    def test_phases_are_ordered_and_tied_to_the_music(self, package):
        ph = package["phases"]
        assert list(ph) == list(PHASE_KEYS) and validate_phases(ph, package["meta"]["duration"]) == []
        assert 0 <= ph["T_RUN"] < ph["T_FAIL"] <= ph["T_LATCH"] <= ph["T_SOCK"] < ph["T_BOOM"] < ph["T_LAB"] <= ph["T_TOUR"] <= ph["T_RE"] < ph["T_END"]
        assert ph["T_END"] == pytest.approx(package["meta"]["duration"], abs=1e-3) and ph["T_END"] <= package["meta"]["duration"]
        build = next(s for s in package["sections"] if s["label"] == "build_up")
        assert ph["T_FAIL"] == build["start"]                  # the failure cascade is the build-up
        assert set(package["meta"]["phase_sources"]) == set(PHASE_KEYS)

    @pytest.mark.parametrize("duration", [1.0, 2.5, 7.0, 16.0, 50.0, 188.012, 600.0, 3600.0])
    def test_phase_order_holds_for_any_length_and_any_climax(self, duration):
        for frac in (0.03, 0.2, 0.55, 0.62, 0.7, 0.85, 0.97):
            boom = round(frac * duration, 3)
            for grid in (structure.Grid(), regular_grid(duration), regular_grid(duration, 87.3, 0.21)):
                for sections in ([], [structure.Section(0.0, round(0.1 * duration, 3), "intro", 0.1),
                                      structure.Section(round(0.1 * duration, 3), round(duration, 3), "verse", 0.5)]):
                    phases, why = structure.map_phases(duration, grid, sections, boom)
                    assert validate_phases(phases, duration) == [], (duration, frac, phases)
                    gap = min(0.25, duration / 50)             # the climax stays put whenever there is room around it
                    if 2 * gap <= boom <= duration - 2 * gap:
                        assert phases["T_BOOM"] == pytest.approx(boom, abs=1e-3), (duration, frac, phases)
                    assert set(why) == set(PHASE_KEYS)
                    assert all(round(v, 3) == v for v in phases.values())

    def test_engine_timings_are_respected_when_there_is_room(self):
        phases, _ = structure.map_phases(188.0, regular_grid(188.0, 129.0), [], 132.0)
        assert phases["T_LAB"] - phases["T_BOOM"] == pytest.approx(5.4, abs=0.01)      # parts need 5.4 s to settle
        assert phases["T_TOUR"] - phases["T_BOOM"] == pytest.approx(11.0, abs=0.01)
        assert phases["T_RE"] - phases["T_TOUR"] >= structure.MIN_TOUR                 # the camera tour fits
        assert 6.0 <= phases["T_END"] - phases["T_RE"] <= 12.0
        short, _ = structure.map_phases(20.0, structure.Grid(), [], 13.0)              # 7 s after the blast: scaled down
        assert short["T_LAB"] - short["T_BOOM"] == pytest.approx(5.4 * 7 / 29, abs=0.01)

    def test_random_pins_either_hold_exactly_or_are_refused(self):
        rng = np.random.default_rng(11)
        held = refused = 0
        for _ in range(300):
            duration = float(rng.uniform(5, 300))
            keys = rng.choice(PHASE_KEYS[:-1], size=rng.integers(1, 4), replace=False)
            pins = {k: round(float(rng.uniform(0, duration)), 3) for k in keys}
            try:
                phases, _ = structure.map_phases(duration, regular_grid(duration), [], pins.get("T_BOOM", 0.7 * duration), pins)
            except structure.PhaseError:
                refused += 1
                continue
            held += 1
            assert validate_phases(phases, duration) == []
            assert all(phases[k] == pytest.approx(v, abs=1e-9) for k, v in pins.items())
        assert held > 30 and refused > 30


# ===================================================================== --boom-time and --overrides
class TestOverrides:
    def test_boom_time_is_honoured_even_outside_the_window(self, short_wav, cache_dir):
        pkg = encode(short_wav, EncoderConfig(model="dsp", tagger="spectral", pitch_backend="yin", cache_dir=cache_dir, boom_time=4.25))
        ph = pkg["phases"]
        assert ph["T_BOOM"] == 4.25 and 4.25 < 0.55 * pkg["meta"]["duration"]
        assert pkg["meta"]["climax"] == {"time": 4.25, "method": "boom_time"} and pkg["meta"]["phase_sources"]["T_BOOM"] == "pinned"
        assert pkg["meta"]["overrides"]["boom_time"] == 4.25
        assert validate_phases(ph, pkg["meta"]["duration"]) == [] and validate_package(pkg) == []
        assert pkg["curves"]["stress"][int(4.25 * FPS)] == 1.0          # the stress curve is rebuilt around it

    @pytest.mark.parametrize("bad", [0.0, -3.0, 16.0, 99.0, 15.99])
    def test_impossible_boom_time_is_refused(self, short_wav, cache_dir, bad):
        with pytest.raises(structure.PhaseError):
            encode(short_wav, EncoderConfig(model="dsp", tagger="spectral", cache_dir=cache_dir, boom_time=bad))

    def test_overrides_pin_phases_and_inject_events(self, short_wav, cache_dir, tmp_path):
        path = tmp_path / "overrides.json"
        path.write_text(json.dumps({
            "phases": {"T_FAIL": 5.5, "T_RE": 13.25},
            "T_LATCH": 6.0,                                             # phase names are accepted at the top level too
            "events": [{"t": 3.21, "label": "door_slam", "intensity": 0.9, "band": "low_mid", "action": "screw"},
                       {"t": 12.0}],
            "_comment": "ignored",
        }))
        base = encode(short_wav, EncoderConfig(model="dsp", tagger="spectral", pitch_backend="yin", cache_dir=cache_dir))
        pkg = encode(short_wav, EncoderConfig(model="dsp", tagger="spectral", pitch_backend="yin", cache_dir=cache_dir, overrides=path))
        ph = pkg["phases"]
        assert (ph["T_FAIL"], ph["T_LATCH"], ph["T_RE"]) == (5.5, 6.0, 13.25)
        assert ph["T_BOOM"] == base["phases"]["T_BOOM"]                 # the rest is still detected
        assert validate_phases(ph, pkg["meta"]["duration"]) == [] and validate_package(pkg) == []
        assert pkg["meta"]["overrides"] == {"phases": ["T_FAIL", "T_LATCH", "T_RE"], "boom_time": None, "events": 2}
        assert [pkg["meta"]["phase_sources"][k] for k in ("T_FAIL", "T_LATCH", "T_RE")] == ["pinned"] * 3
        slam = next(e for e in pkg["novelty_events"] if e["label"] == "door_slam")
        assert slam == {"t": 3.21, "label": "door_slam", "intensity": 0.9, "band": "low_mid", "action": "screw",
                        "confidence": 1.0, "source": "override"}
        plain = next(e for e in pkg["novelty_events"] if e.get("source") == "override" and e["t"] == 12.0)
        assert (plain["label"], plain["intensity"], plain["confidence"], plain["band"]) == ("custom", 1.0, 1.0, "full")
        assert len(pkg["novelty_events"]) == len(base["novelty_events"]) + 2
        assert [e["t"] for e in pkg["novelty_events"]] == sorted(e["t"] for e in pkg["novelty_events"])

    def test_overrides_can_pin_the_climax_and_boom_time_wins(self, short_wav, cache_dir):
        cfg = dict(model="dsp", tagger="spectral", pitch_backend="yin", cache_dir=cache_dir)
        pkg = encode(short_wav, EncoderConfig(overrides={"phases": {"T_BOOM": 7.0, "T_END": 15.0}}, **cfg))
        assert pkg["phases"]["T_BOOM"] == 7.0 and pkg["phases"]["T_END"] == 15.0 and pkg["meta"]["climax"]["method"] == "override"
        pkg = encode(short_wav, EncoderConfig(overrides={"T_BOOM": 7.0}, boom_time=9.5, **cfg))
        assert pkg["phases"]["T_BOOM"] == 9.5 and pkg["meta"]["climax"]["method"] == "boom_time"

    @pytest.mark.parametrize("content, message", [
        ('{"phases": {"T_BLAST": 3}}', "unknown phase"),
        ('{"phases": {"T_BOOM": "soon"}}', "must be a number"),
        ('{"phases": [1, 2]}', "must be an object"),
        ('{"events": [{"label": "x"}]}', "numeric 't'"),
        ('{"events": {"t": 1}}', "must be an array"),
        ('{"bpm": 120}', "unknown key"),
        ('[1, 2, 3]', "expected a JSON object"),
        ('{"phases": ', "not valid JSON"),
    ])
    def test_malformed_overrides_are_rejected_with_a_reason(self, tmp_path, content, message):
        path = tmp_path / "o.json"
        path.write_text(content)
        with pytest.raises(structure.PhaseError, match=message):
            structure.load_overrides(path)
        with pytest.raises(structure.PhaseError, match="not found"):
            structure.load_overrides(tmp_path / "missing.json")

    @pytest.mark.parametrize("pins, message", [
        ({"T_FAIL": 10.0, "T_BOOM": 8.0}, "T_FAIL = 10 s is too late"), # cascade after the blast
        ({"T_RUN": 5.0, "T_FAIL": 5.0}, "T_RUN = 5 s is too late"),     # must be strictly apart
        ({"T_BOOM": 15.99}, "T_BOOM = 15.99 s is too late"),            # no room left for what follows
        ({"T_BOOM": 0.1}, "T_BOOM = 0.1 s is too early"),               # no room for what comes before
        ({"T_BOOM": 6.0, "T_LAB": 6.0}, "too late"),
        ({"T_SOCK": 9.0, "T_LATCH": 9.0, "T_FAIL": 9.0, "T_BOOM": 9.3}, None),   # equal is fine where the order allows it
        ({"T_RE": 40.0}, "outside the track"),
        ({"T_END": 20.0}, "outside the track"),
    ])
    def test_pins_that_cannot_be_ordered_are_refused(self, pins, message):
        if message is None:
            out = structure.enforce_order({k: 0.0 for k in PHASE_KEYS}, 16.0, pins)
            assert all(out[k] == v for k, v in pins.items()) and validate_phases(out, 16.0) == []
            return
        with pytest.raises(structure.PhaseError, match=message):
            structure.enforce_order({k: 0.0 for k in PHASE_KEYS}, 16.0, pins)

    def test_bad_injected_events_are_refused(self, short_wav, cache_dir):
        cfg = dict(model="dsp", tagger="spectral", cache_dir=cache_dir)
        for events, message in (([{"t": 99.0}], "outside the track"), ([{"t": 1.0, "band": "treble"}], "band"),
                                ([{"t": 1.0, "intensity": 3}], "intensity"), ([{"t": 1.0, "label": ""}], "label")):
            with pytest.raises(structure.PhaseError, match=message):
                encode(short_wav, EncoderConfig(overrides={"events": events}, **cfg))


# ============================================================================= schema and serialising
def mutate(package, fn):
    p = copy.deepcopy(package)
    fn(p)
    return p


MUTATIONS = {
    "curve too short": lambda p: p["curves"]["kick"].pop(),
    "curve too long": lambda p: p["curves"]["air"].append(0.5),
    "tag curve wrong length": lambda p: next(iter(p["tag_curves"].values())).pop(),
    "value above 1": lambda p: p["curves"]["bass"].__setitem__(10, 1.2),
    "value below 0": lambda p: p["curves"]["rms"].__setitem__(10, -0.1),
    "tag value above 1": lambda p: next(iter(p["tag_curves"].values())).__setitem__(3, 2.0),
    "nan in a curve": lambda p: p["curves"]["stress"].__setitem__(5, float("nan")),
    "infinite pitch": lambda p: p["curves"]["f0_hz"].__setitem__(5, float("inf")),
    "negative pitch": lambda p: p["curves"]["f0_hz"].__setitem__(5, -220.0),
    "string in a curve": lambda p: p["curves"]["mid"].__setitem__(5, "loud"),
    "core curve missing": lambda p: p["curves"].pop("pitch_norm"),
    "num_frames wrong": lambda p: p["meta"].__setitem__("num_frames", p["meta"]["num_frames"] + 1),
    "meta key missing": lambda p: p["meta"].pop("pitch_backend"),
    "top-level key missing": lambda p: p.pop("grid"),
    "phase missing": lambda p: p["phases"].pop("T_SOCK"),
    "boom before sock": lambda p: p["phases"].__setitem__("T_SOCK", p["phases"]["T_BOOM"] + 1),
    "fail equals run": lambda p: p["phases"].__setitem__("T_FAIL", p["phases"]["T_RUN"]),
    "lab equals boom": lambda p: p["phases"].__setitem__("T_LAB", p["phases"]["T_BOOM"]),
    "end before reassembly": lambda p: p["phases"].__setitem__("T_END", p["phases"]["T_RE"]),
    "end after the audio": lambda p: p["phases"].__setitem__("T_END", p["meta"]["duration"] + 5),
    "negative run": lambda p: p["phases"].__setitem__("T_RUN", -1.0),
    "beats not increasing": lambda p: p["grid"]["beats"].__setitem__(3, p["grid"]["beats"][2]),
    "downbeat that is not a beat": lambda p: p["grid"]["downbeats"].__setitem__(1, p["grid"]["downbeats"][1] + 0.123),
    "grid bpm differs from meta": lambda p: p["grid"].__setitem__("bpm", 99.0),
    "gap between sections": lambda p: p["sections"][1].__setitem__("start", p["sections"][1]["start"] + 0.5),
    "sections stop early": lambda p: p["sections"].pop(),
    "unknown section label": lambda p: p["sections"][0].__setitem__("label", "chorus"),
    "section energy out of range": lambda p: p["sections"][0].__setitem__("energy", 1.5),
    "event missing a key": lambda p: p["novelty_events"][0].pop("confidence"),
    "event outside the track": lambda p: p["novelty_events"][-1].__setitem__("t", 1e6),
    "events out of order": lambda p: p["novelty_events"].reverse(),
    "event intensity out of range": lambda p: p["novelty_events"][0].__setitem__("intensity", 1.01),
    "unknown event band": lambda p: p["novelty_events"][0].__setitem__("band", "treble"),
    "empty event label": lambda p: p["novelty_events"][0].__setitem__("label", ""),
    "binding to a missing curve": lambda p: p["suggested_3d_bindings"]["physics"]["vertical_impulse"].__setitem__("source", "curves.cowbell"),
    "binding to a missing tag": lambda p: p["suggested_3d_bindings"]["shader"]["gain"].__setitem__("gate", "tag_curves.theremin"),
    "empty bindings": lambda p: p.__setitem__("suggested_3d_bindings", {}),
    "hit chart without a lane": lambda p: p["hit_chart"].pop("hihat"),
    "hit missing its velocity": lambda p: p["hit_chart"]["kick"][0].pop("vel"),
    "hits out of order": lambda p: p["hit_chart"]["kick"].reverse(),
    "hit velocity out of range": lambda p: p["hit_chart"]["kick"][0].__setitem__("vel", 1.2),
    "hit outside the track": lambda p: p["hit_chart"]["kick"][-1].__setitem__("t", 1e6),
}


class TestSchema:
    def test_the_encoder_output_is_valid(self, package):
        assert validate_package(package) == []
        assert list(package) == list(serializer.TOP_LEVEL_KEYS)
        assert set(serializer.META_KEYS) <= set(package["meta"])
        meta = package["meta"]
        assert (meta["stem_model"], meta["tags_backend"], meta["pitch_backend"], meta["sample_rate"]) == ("dsp", "spectral", "pyin", 44100)
        assert meta["fps"] == 60 and meta["duration"] == 32.0

    @pytest.mark.parametrize("name", sorted(MUTATIONS))
    def test_the_validator_catches(self, package, name):
        broken = mutate(package, MUTATIONS[name])
        errors = validate_package(broken)
        assert errors, f"'{name}' was not detected"
        with pytest.raises(serializer.PackageValidationError):
            serializer.check_package(broken)

    def test_write_refuses_an_invalid_package(self, package, tmp_path):
        out = tmp_path / "bad.json"
        with pytest.raises(serializer.PackageValidationError):
            serializer.write_package(mutate(package, MUTATIONS["boom before sock"]), out)
        assert not out.exists() and not list(tmp_path.iterdir())        # nothing half-written is left behind

    def test_json_round_trip_and_layout(self, package, tmp_path):
        out = serializer.write_package(package, tmp_path / "audio_data.json")
        text = out.read_text()
        assert json.loads(text) == package
        assert "NaN" not in text and "Infinity" not in text
        lines = text.splitlines()
        assert any(l.startswith('"kick_transient":[') for l in lines)   # one line per curve
        assert sum(l.startswith('{"start":') for l in lines) == len(package["sections"])
        assert len(text) < 0.6 * len(json.dumps(package, indent=1))     # compact
        pretty = serializer.dumps(package, pretty=True)
        assert json.loads(pretty) == package and len(pretty) > 2 * len(text)

    def test_exported_numbers_are_plain_and_finite(self):
        out = serializer.to_jsonable({"a": np.array([0.12345, 1.0, 0.0, 0.9996]), "b": np.float32(2.5), "c": np.int64(7), "d": (1, 2)})
        assert out == {"a": [0.123, 1, 0, 1], "b": 2.5, "c": 7, "d": [1, 2]}
        assert all(type(v) in (int, float) for v in out["a"])
        with pytest.raises(serializer.PackageValidationError):
            serializer.to_jsonable({"a": np.array([0.1, np.nan])})

    def test_json_schema_outline_matches_the_contract(self, package):
        schema = serializer.JSON_SCHEMA
        assert schema["required"] == list(serializer.TOP_LEVEL_KEYS)
        assert schema["properties"]["curves"]["required"] == list(serializer.CORE_CURVES)
        assert set(schema["properties"]["phases"]["required"]) == set(package["phases"])


class TestHitChart:
    """The note chart: every hit, lane by lane, at the detector's resolution rather than the frame rate's."""

    def test_six_lanes_of_timed_hits(self, package):
        chart, info = package["hit_chart"], package["meta"]["hit_chart"]
        assert list(chart) == list(serializer.HIT_LANES)
        assert info["lanes"] == {k: len(v) for k, v in chart.items()} and info["total"] == sum(len(v) for v in chart.values())
        for lane, hits in chart.items():
            assert [h["t"] for h in hits] == sorted(h["t"] for h in hits), lane
            assert all(set(h) == set(serializer.HIT_KEYS) and 0 < h["vel"] <= 1 and 0 < h["dur"] <= 2 for h in hits), lane
        assert len(chart["kick"]) >= 20 and len(chart["hihat"]) >= 20

    def test_repeated_kicks_are_all_there(self, package):
        """novelty_events is capped at 40 a minute; the chart is not, and holds a kick for every beat of the drop."""
        kicks = np.array([h["t"] for h in package["hit_chart"]["kick"]])
        beats = np.array([b for b in package["grid"]["beats"] if 20.0 <= b < 28.0])
        near = np.array([np.min(np.abs(kicks - b)) for b in beats])
        assert np.mean(near < 0.03) >= 0.9
        assert package["meta"]["hit_chart"]["total"] > len(package["novelty_events"])
        assert package["meta"]["hit_chart"]["beats_on_chart"] > 0.5

    def test_times_are_finer_than_a_frame(self, package):
        """Hits are timed from the 2.5 ms envelope, not snapped to the 60 fps grid of the curves."""
        t = np.array([h["t"] for lane in package["hit_chart"].values() for h in lane])
        on_grid = np.abs(t * 60 - np.round(t * 60)) < 0.03
        assert on_grid.mean() < 0.5

    def test_a_ceiling_drops_the_weakest(self, wav_path, cache_dir, package):
        from audio_encoder.pipeline import EncoderConfig, encode
        capped = encode(wav_path, EncoderConfig(fps=60.0, model="dsp", tagger="spectral", cache_dir=cache_dir, max_hits_per_minute=60))
        info = capped["meta"]["hit_chart"]
        assert info["total"] <= 60 * 32 / 60 + 6 and info["total"] < package["meta"]["hit_chart"]["total"]
        kept = min(h["vel"] for lane in capped["hit_chart"].values() for h in lane)
        assert kept >= np.median([h["vel"] for lane in package["hit_chart"].values() for h in lane]) - 1e-9

    def test_stroke_attribution_separates_click_sizzle_and_body(self):
        """A kick with a short click, a clap ringing on beats 2 and 4, an open hat with a body in the snare band."""
        from audio_encoder import hitchart
        beat = 0.5
        kick_t = np.arange(32) * beat + 0.03                       # the low band's attack lags the stroke
        hat_t = np.arange(32) * beat + beat / 2
        found = {
            "kick": {"times": kick_t.copy(), "jumps": np.full(32, 1.0), "strengths": np.zeros(32), "durs": np.full(32, 0.09)},
            # on every kick: its click (20 ms) or, on beats 2 and 4, a clap (55 ms); on every off-beat: the hat's body
            "snare": {"times": np.sort(np.concatenate([np.arange(32) * beat, hat_t])), "jumps": None, "strengths": np.zeros(64), "durs": None},
            # on every kick: click or sizzle, weak; on every off-beat: the hat itself
            "hihat": {"times": np.sort(np.concatenate([np.arange(32) * beat, hat_t])), "jumps": None, "strengths": np.zeros(64), "durs": np.full(64, 0.07)},
        }
        on_beat = np.arange(64) % 2 == 0
        clap = on_beat & ((np.arange(64) // 2) % 2 == 1)
        found["snare"]["jumps"] = np.where(on_beat, np.where(clap, 0.5, 0.4), 0.1)
        found["snare"]["durs"] = np.where(on_beat, np.where(clap, 0.055, 0.02), 0.08)
        found["hihat"]["jumps"] = np.where(on_beat, np.where(clap, 0.05, 0.01), 0.2)
        report = hitchart.attribute_strokes(found)
        assert np.allclose(found["snare"]["times"], np.arange(1, 32, 2) * beat)       # the claps, and nothing else
        assert np.allclose(found["hihat"]["times"], hat_t)                            # the hats, and nothing else
        assert np.allclose(found["kick"]["times"], np.arange(32) * beat)              # each kick moved onto its click
        assert report["snare_was_hat_body"] == 32 and report["snare_was_kick_click"] == 16 and report["hihat_was_sizzle_or_click"] == 32


class TestBindings:
    def test_the_documented_bindings_are_there(self, package):
        b = package["suggested_3d_bindings"]
        assert b["physics"]["vertical_impulse"]["source"] == "curves.kick_transient"
        assert b["physics"]["drum_angular_speed"]["source"] == "curves.bass"
        assert b["particles"]["spark_rate"]["source"] == "curves.air"
        assert b["shader"]["shader_hue_or_twist"]["source"] == "curves.pitch_norm"
        rule = next(r for r in b["events"] if r["role"] == "fault_log_and_impulse")
        assert rule["source"] == "novelty_events"
        assert next(r for r in b["events"] if r["role"] == "blast")["source"] == "phases.T_BOOM"
        assert set(b["engine_channels"]) == set(mapping.ENGINE_CHANNELS)

    def test_bindings_only_point_at_what_exists(self):
        four = build = mapping.build_bindings(serializer.CORE_CURVES, ["percussive"])
        assert mapping.validate_bindings(build, serializer.CORE_CURVES, ["percussive"]) == []
        assert "guitar_strum_tilt" not in four["transforms"] and "metal_sparks" not in four["particles"]
        assert "loop_phase" not in four["transforms"]                   # no beat grid, no beat_phase curve
        six = mapping.build_bindings([*serializer.CORE_CURVES, "guitar", "piano", "beat_phase"], ["metallic", "riser"])
        assert six["transforms"]["guitar_strum_tilt"]["source"] == "curves.guitar" and "metal_sparks" in six["particles"]
        assert six["shader"]["bloom"]["source"] == "tag_curves.riser"
        assert "gate" not in four["shader"]["shader_hue_or_twist"]      # pitch_confidence is not in the core set
        errors = mapping.validate_bindings(six, serializer.CORE_CURVES, [])
        assert len(errors) >= 4 and all("not in the package" in e for e in errors)

    def test_engine_track_matches_the_signal_bus_contract(self, package):
        track = mapping.to_engine_track(package)
        assert set(track) >= {"fps", "phases", "frames", "events"} and track["fps"] == 60
        assert track["phases"] == package["phases"] and len(track["frames"]) == package["meta"]["num_frames"]
        for frame in track["frames"][::37]:
            assert list(frame) == list(mapping.ENGINE_CHANNELS) and all(0.0 <= v <= 1.0 for v in frame.values())
        events, ph = track["events"], package["phases"]
        assert [e["t"] for e in events] == sorted(e["t"] for e in events)
        for kind, key in (("latch", "T_LATCH"), ("sock", "T_SOCK"), ("blast", "T_BOOM"), ("reassemble", "T_RE")):
            assert [e["t"] for e in events if e["type"] == kind] == [ph[key]]
        assert {e["type"] for e in events} <= {"latch", "sock", "blast", "reassemble", "spark", "screw", "fault"}
        assert all(e["t"] < ph["T_BOOM"] for e in events if e["type"] in ("spark", "screw"))
        assert all(isinstance(e["label"], str) and e["label"].isascii() for e in events if e["type"] == "fault")
        boom = int(ph["T_BOOM"] * 60)
        assert track["frames"][boom]["stress"] == 1.0 and track["frames"][5]["stress"] == 0.0
        assert min(f["bass"] for f in track["frames"][:boom]) >= mapping.ENGINE_IDLE_BASS   # the drum body must never fall asleep
        assert max(f["snare"] for f in track["frames"][boom + 1:]) == 0.0     # no sparks from a machine in pieces
        json.dumps(track, allow_nan=False)


# ================================================================================================ CLI
def fake_drm_file(path):
    def box(kind, payload):
        return struct.pack(">I4s", 8 + len(payload), kind) + payload

    stsd = box(b"stsd", b"\x00" * 4 + struct.pack(">I", 1) + struct.pack(">I4s", 16, b"drms") + b"\x00" * 8)
    data = box(b"ftyp", b"M4A \x00\x00\x00\x00M4A mp42") + box(b"moov", box(b"trak", box(b"mdia", box(b"minf", box(b"stbl", stsd)))))
    path.write_bytes(data + box(b"mdat", b"\x00" * 64))
    return path


class TestCli:
    def test_cli_writes_a_valid_file_and_reuses_the_cache(self, short_wav, tmp_path, capsys):
        out, cache, track = tmp_path / "audio_data.json", tmp_path / "cache", tmp_path / "track.json"
        args = ["--audio", str(short_wav), "--out", str(out), "--fps", "60", "--model", "dsp", "--tagger", "spectral",
                "--cache-dir", str(cache), "--engine-track", str(track)]
        assert cli.main(args) == 0
        first_text, first_out = out.read_text(), capsys.readouterr().out
        package = json.loads(first_text)
        assert validate_package(package) == [] and package["meta"]["num_frames"] == 960
        assert "separated in" in first_out and "cache hit" not in first_out
        assert len(list(cache.iterdir())) == 1 and len(json.loads(track.read_text())["frames"]) == 960

        assert cli.main(args) == 0                             # the re-run reads the stems back
        second_out = capsys.readouterr().out
        assert "cache hit" in second_out and "separated in" not in second_out
        assert out.read_text() == first_text                   # and writes the same bytes
        assert cli.main([*args, "--no-cache", "-q"]) == 0 and capsys.readouterr().out == ""
        assert out.read_text() == first_text

    def test_cli_options_reach_the_encoder(self, short_wav, tmp_path, capsys):
        out = tmp_path / "o.json"
        overrides = tmp_path / "ov.json"
        overrides.write_text('{"phases": {"T_RE": 14.0}, "events": [{"t": 2.0, "label": "mark"}]}')
        code = cli.main(["--audio", str(short_wav), "--out", str(out), "--fps", "30", "--model", "dsp", "--tagger", "spectral",
                         "--pitch", "yin", "--cache-dir", str(tmp_path / "c"), "--boom-time", "8.5", "--overrides", str(overrides),
                         "--max-events", "5", "--tags", "3", "--pretty"])
        assert code == 0
        pkg = json.loads(out.read_text())
        assert pkg["meta"]["fps"] == 30 and pkg["meta"]["num_frames"] == 480 and pkg["meta"]["pitch_backend"] == "yin"
        assert pkg["phases"]["T_BOOM"] == 8.5 and pkg["phases"]["T_RE"] == 14.0
        assert len(pkg["tag_curves"]) == 3 and any(e["label"] == "mark" for e in pkg["novelty_events"])
        assert sum(e.get("source") != "override" and e["label"] not in ("high_riser", "harmonic_pad") for e in pkg["novelty_events"]) <= 5
        assert out.read_text().count("\n") > 1000              # --pretty

    def test_cli_reports_problems_and_exits_nonzero(self, short_wav, tmp_path, capsys):
        base = ["--model", "dsp", "--tagger", "spectral", "--cache-dir", str(tmp_path / "c"), "--out", str(tmp_path / "o.json")]
        cases = [
            (["--audio", str(tmp_path / "nope.wav")], "no such audio file"),
            (["--audio", str(fake_drm_file(tmp_path / "song.m4p"))], "DRM-protected"),
            (["--audio", str(short_wav), "--boom-time", "400"], "outside the track"),
            (["--audio", str(short_wav), "--overrides", str(tmp_path / "missing.json")], "not found"),
            (["--audio", str(short_wav), "--fps", "0"], "fps"),
        ]
        for extra, message in cases:
            assert cli.main([*extra, *base]) == 1
            assert message in capsys.readouterr().err
        assert not (tmp_path / "o.json").exists()
        with pytest.raises(SystemExit) as exc:
            cli.main(["--audio", str(short_wav), "--model", "spleeter"])
        assert exc.value.code == 2

    def test_check_command(self, package, tmp_path, capsys):
        from audio_encoder import check
        good = serializer.write_package(package, tmp_path / "good.json")
        assert check.main([str(good), "--strict"]) == 0
        text = capsys.readouterr().out
        assert "VALID" in text and "curves.pitch_norm" in text and "all vary" in text
        bad = tmp_path / "bad.json"
        bad.write_text(json.dumps(mutate(package, MUTATIONS["boom before sock"])))
        assert check.main([str(bad)]) == 1 and "INVALID" in capsys.readouterr().out
        flat = mutate(package, lambda p: p["curves"].__setitem__("air", [0] * p["meta"]["num_frames"]))
        (tmp_path / "flat.json").write_text(json.dumps(flat))
        assert check.main([str(tmp_path / "flat.json"), "--strict", "-q"]) == 2


# ========================================================================================= audio input
class TestAudioInput:
    @pytest.mark.parametrize("ext", ["wav", "flac", "ogg", "mp3"])
    def test_supported_formats_decode(self, short_track, tmp_path, ext):
        path = testsignal.write_audio(tmp_path / f"t.{ext}", short_track)
        audio = load_audio(path)
        assert audio.sr == 44100 and audio.samples.shape[0] == 2 and audio.samples.dtype == np.float32
        assert audio.duration == pytest.approx(16.0, abs=0.06) and len(audio.sha256) == 64
        assert np.corrcoef(audio.mono[:400000], short_track.audio.mean(axis=0)[:400000])[0, 1] > (0.99 if ext in ("wav", "flac") else 0.8)

    def test_other_sample_rates_and_mono_are_brought_into_line(self, tmp_path):
        path = tmp_path / "m.wav"
        sf.write(str(path), tone(440, 2.0, sr=22050), 22050)
        audio = load_audio(path)
        assert (audio.sr, audio.source_sr, audio.samples.shape) == (44100, 22050, (1, 88200))
        assert audio.stereo.shape == (2, 88200) and np.array_equal(audio.stereo[0], audio.stereo[1])
        spectrum = np.abs(np.fft.rfft(audio.mono[:44100]))
        assert int(np.argmax(spectrum)) == 440

    def test_drm_and_unreadable_files_are_refused_clearly(self, tmp_path):
        drm = fake_drm_file(tmp_path / "song.m4p")
        assert detect_drm(drm) == "Apple FairPlay"
        with pytest.raises(DRMProtectedError, match="DRM-free copy"):
            load_audio(drm)
        junk = tmp_path / "junk.wav"
        junk.write_bytes(b"this is not audio" * 50)
        with pytest.raises(AudioDecodeError):
            load_audio(junk)
        tiny = tmp_path / "tiny.wav"
        sf.write(str(tiny), tone(440, 0.4), SR)
        with pytest.raises(AudioDecodeError, match="at least 1 s"):
            load_audio(tiny)
        assert detect_drm(junk) is None and detect_drm(tmp_path / "absent.m4a") is None

    def test_silence_and_very_short_clips_still_encode(self, tmp_path, cache_dir):
        cases = {"silence": np.zeros((3 * SR, 2), dtype=np.float32),
                 "noise": (0.1 * np.random.default_rng(0).standard_normal((int(1.5 * SR), 2))).astype(np.float32),
                 "click": np.concatenate([silence(1.0), [1.0], silence(1.0)]).astype(np.float32)}
        for name, data in cases.items():
            path = tmp_path / f"{name}.wav"
            sf.write(str(path), data, SR, subtype="FLOAT")
            pkg = encode(path, EncoderConfig(model="dsp", tagger="spectral", cache_dir=cache_dir))
            assert validate_package(pkg) == [], name
            assert validate_phases(pkg["phases"], pkg["meta"]["duration"]) == []
        assert pkg["meta"]["bpm"] == 0 and pkg["grid"] == {"bpm": 0, "beats": [], "downbeats": []}
        silent = encode(tmp_path / "silence.wav", EncoderConfig(model="dsp", tagger="spectral", cache_dir=cache_dir))
        assert not any(silent["curves"]["rms"]) and silent["novelty_events"] == [] and silent["tag_curves"] == {}
        assert [s["label"] for s in silent["sections"]] == ["verse"]


class TestDeterminism:
    def test_same_input_same_output(self, wav_path, config, package):
        again = encode(wav_path, config)
        assert again == package
        assert serializer.dumps(again) == serializer.dumps(package)

    def test_timings_and_stems_are_reported_outside_the_package(self, result):
        assert result.stemset.model == "dsp" and result.timings["total"] > 0
        text = json.dumps(result.package)
        assert "cache" not in result.package["meta"] and "timings" not in text    # nothing run-dependent is written
        assert str(result.stemset.cache_path) not in text


def test_public_api():
    import audio_encoder
    assert audio_encoder.encode is pipeline.encode and audio_encoder.EncoderConfig is EncoderConfig
    assert audio_encoder.SCHEMA_VERSION == 2 and encode_detailed is pipeline.encode_detailed
