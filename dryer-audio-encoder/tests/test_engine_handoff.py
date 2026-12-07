"""The engine hand-off, checked against the engine itself.

`mapping.to_engine_track` writes what `SignalBus.loadTrack()` takes. This test plays such a track through
the engine's own SignalBus (plain Node, no build, no browser) and is skipped when Node or the engine
folder is not there.
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from audio_encoder import mapping

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT.parent / "engine"
CHECK = ROOT / "tools" / "check_engine_track.mjs"


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.skipif(not (ENGINE / "src" / "sequencer" / "SignalBus.js").is_file(), reason="the engine is not next to this project")
def test_engine_plays_the_track(package, tmp_path):
    track = tmp_path / "track.json"
    track.write_text(json.dumps(mapping.to_engine_track(package), separators=(",", ":")))
    run = subprocess.run(["node", str(CHECK), str(ENGINE), str(track)], capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stdout + run.stderr
    out = run.stdout
    assert "ALL PASSED" in out and not [line for line in out.splitlines() if line.startswith("FAIL")]
    for line in ("loadTrack() set the engine timeline", "every event in the track fired exactly once",
                 "fault lines are in bus.faults", "a second pass after reset() repeats the first"):
        assert line in out, line
