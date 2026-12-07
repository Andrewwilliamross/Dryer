"""Dryer audio encoder: audio file -> frame-accurate signal package (audio_data.json) for the 3D engine.

    from audio_encoder import encode, EncoderConfig
    package = encode("song.wav", EncoderConfig(fps=60, model="htdemucs"))
"""
__version__ = "2.0.0"
SCHEMA_VERSION = 2

__all__ = ["encode", "EncoderConfig", "__version__", "SCHEMA_VERSION"]


def __getattr__(name):          # lazy: importing the package must not pull in librosa / torch
    if name in ("encode", "EncoderConfig"):
        from . import pipeline
        return getattr(pipeline, name)
    raise AttributeError(name)
