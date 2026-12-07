"""Reading audio: decode, hash, resample.

libsndfile (through `soundfile`) reads .wav, .flac, .ogg and .mp3 directly; anything else is handed to an
`ffmpeg` on the PATH if there is one. DRM-protected MP4 files are recognised up front and refused with an
explanation, because a decoder given one produces noise, not an error.
"""
from __future__ import annotations

import hashlib
import logging
import os
import shutil
import struct
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

log = logging.getLogger(__name__)

ANALYSIS_SR = 44100          # Demucs' native rate; every stage works at this rate
SUPPORTED_EXTENSIONS = (".mp3", ".wav", ".flac", ".ogg")
MIN_DURATION_S = 1.0

# MP4 sample-entry codes that mean "this stream is encrypted"
_DRM_SAMPLE_FORMATS = {
    "drms": "Apple FairPlay", "drmi": "Apple FairPlay", "p608": "Apple FairPlay",
    "enca": "Common Encryption", "encv": "Common Encryption",
}
_MP4_CONTAINERS = {b"moov", b"trak", b"mdia", b"minf", b"stbl"}


class AudioDecodeError(RuntimeError):
    """The file could not be turned into samples."""


class DRMProtectedError(AudioDecodeError):
    """The file is encrypted; no decoder can read it without the licence."""


@dataclass
class Audio:
    samples: np.ndarray                 # (channels, n) float32 at `sr`
    sr: int
    source_sr: int
    path: Path
    sha256: str
    _mono: np.ndarray | None = field(default=None, repr=False)

    @property
    def n_samples(self) -> int:
        return int(self.samples.shape[1])

    @property
    def duration(self) -> float:
        return self.n_samples / self.sr

    @property
    def mono(self) -> np.ndarray:
        if self._mono is None:
            self._mono = self.samples.mean(axis=0).astype(np.float32)
        return self._mono

    @property
    def stereo(self) -> np.ndarray:
        """(2, n): the first two channels, or the single channel twice."""
        if self.samples.shape[0] >= 2:
            return self.samples[:2]
        return np.repeat(self.samples, 2, axis=0)


def file_sha256(path: str | Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            buf = f.read(chunk)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


# ------------------------------------------------------------------------------------------------ DRM
def _mp4_boxes(f, start: int, end: int):
    pos = start
    while pos + 8 <= end:
        f.seek(pos)
        hdr = f.read(8)
        if len(hdr) < 8:
            return
        size, typ = struct.unpack(">I4s", hdr)
        header = 8
        if size == 1:                                    # 64-bit size follows
            big = f.read(8)
            if len(big) < 8:
                return
            size, header = struct.unpack(">Q", big)[0], 16
        elif size == 0:                                  # box runs to the end of the file
            size = end - pos
        if size < header or pos + size > end:
            return
        yield typ, pos + header, pos + size
        pos += size


def mp4_sample_formats(path: str | Path) -> list[str]:
    """The four-character sample-entry codes of every track in an MP4/M4A file ([] if it is not one)."""
    out: list[str] = []
    try:
        with open(path, "rb") as f:
            end = os.fstat(f.fileno()).st_size
            head = f.read(12)
            if len(head) < 12 or head[4:8] != b"ftyp":
                return []

            def walk(a: int, b: int, depth: int) -> None:
                for typ, s, e in _mp4_boxes(f, a, b):
                    if typ in _MP4_CONTAINERS and depth < 8:
                        walk(s, e, depth + 1)
                    elif typ == b"stsd":
                        f.seek(s)
                        data = f.read(min(e - s, 32))
                        if len(data) >= 16:              # version/flags, entry count, entry size, format
                            out.append(data[12:16].decode("latin-1"))

            walk(0, end, 0)
    except OSError:
        return []
    return out


def detect_drm(path: str | Path) -> str | None:
    """Name of the protection scheme if the file is an encrypted MP4, else None."""
    for fmt in mp4_sample_formats(path):
        if fmt in _DRM_SAMPLE_FORMATS:
            return _DRM_SAMPLE_FORMATS[fmt]
    return None


# --------------------------------------------------------------------------------------------- decode
def _decode_soundfile(path: Path) -> tuple[np.ndarray, int]:
    import soundfile as sf
    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    return np.ascontiguousarray(data.T), int(sr)


def _decode_ffmpeg(path: Path) -> tuple[np.ndarray, int]:
    exe = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if not exe:
        raise AudioDecodeError("ffmpeg is not installed, and libsndfile cannot read this file")
    cmd = [exe, "-nostdin", "-v", "error", "-i", str(path), "-vn", "-map", "0:a:0",
           "-f", "f32le", "-acodec", "pcm_f32le", "-ac", "2", "-ar", str(ANALYSIS_SR), "-"]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0 or not proc.stdout:
        msg = proc.stderr.decode("utf-8", "replace").strip().splitlines()
        raise AudioDecodeError("ffmpeg could not decode the file" + (": " + msg[-1] if msg else ""))
    data = np.frombuffer(proc.stdout, dtype="<f4")
    data = data[: len(data) // 2 * 2].reshape(-1, 2).T
    return np.ascontiguousarray(data), ANALYSIS_SR


def resample(x: np.ndarray, orig_sr: int, target_sr: int) -> np.ndarray:
    """Band-limited resampling along the last axis (soxr via librosa)."""
    if orig_sr == target_sr:
        return x
    import librosa
    return librosa.resample(np.asarray(x, dtype=np.float32), orig_sr=orig_sr, target_sr=target_sr,
                            res_type="soxr_hq", axis=-1).astype(np.float32)


def load_audio(path: str | Path, target_sr: int = ANALYSIS_SR) -> Audio:
    """Decode `path` to float32 at `target_sr`, keeping its channels."""
    path = Path(path).expanduser()
    if not path.is_file():
        raise AudioDecodeError(f"no such audio file: {path}")
    scheme = detect_drm(path)
    if scheme:
        raise DRMProtectedError(
            f"{path.name} is DRM-protected ({scheme}), so its audio cannot be decoded. "
            "Use a DRM-free copy of the track instead: a .wav, .flac, .mp3 or .ogg file "
            "(a track bought from the iTunes Store is a plain .m4a and works too).")
    if path.suffix.lower() not in SUPPORTED_EXTENSIONS:
        log.info("%s is not one of %s; trying anyway", path.suffix or "(no extension)", ", ".join(SUPPORTED_EXTENSIONS))
    try:
        data, sr = _decode_soundfile(path)
    except Exception as first:                           # libsndfile does not know the container
        log.debug("soundfile could not read %s (%s); trying ffmpeg", path.name, first)
        try:
            data, sr = _decode_ffmpeg(path)
        except AudioDecodeError as second:
            raise AudioDecodeError(f"could not decode {path.name}: {first}; {second}") from None
    if data.ndim != 2 or data.shape[1] == 0:
        raise AudioDecodeError(f"{path.name} contains no audio samples")
    data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
    source_sr = sr
    if sr != target_sr:
        data = resample(data, sr, target_sr)
    audio = Audio(samples=np.ascontiguousarray(data, dtype=np.float32), sr=target_sr, source_sr=source_sr,
                  path=path, sha256=file_sha256(path))
    if audio.duration < MIN_DURATION_S:
        raise AudioDecodeError(f"{path.name} is {audio.duration:.2f} s long; at least {MIN_DURATION_S:g} s is needed")
    return audio
