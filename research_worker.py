"""Launch optional inference in a separate environment from the review server."""

import json
import os
import frame_store
import scheduler
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def interpreter():
    folder = ROOT / ".venv-research"
    binary = folder / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    return str(binary) if binary.is_file() else sys.executable


def command(path, options):
    # No user-provided filenames, executable paths, or model URLs in the API.
    mode = options.get("mode")
    backend = options.get("backend")
    if mode not in ("camera", "visible") or backend not in ("pyafar", "pyafar-box", "infant-onnx"):
        raise ValueError("Choose a supported camera setup and model.")
    args = [
        interpreter(),
        str(ROOT / "scene_pass.py"),
        str(path),
        "--mode",
        mode,
        "--backend",
        backend,
        "--progress",
    ]
    if mode == "visible":
        from scene_pass import configuration

        baby, caregiver = configuration(
            mode, options.get("infant"), options.get("caregiver"), backend
        )
        args.extend(["--infant", *map(str, baby), "--caregiver", *map(str, caregiver)])
    if backend == "infant-onnx":
        assets = ROOT / "models" / "research"
        if not all((assets / f"infantAFAR_AU{i}.onnx").is_file() for i in (6, 12)):
            raise ValueError(
                "The original Infant AFAR ONNX weights are missing. Select PyAFAR infant."
            )
    if not (ROOT / "models" / "research" / "gazelle_dinov2_vitb14_inout.pt").is_file():
        raise ValueError("Run Setup-Research-Models.cmd first, then retry the comparison.")
    return args


def run(args, progress):
    env = {**os.environ, **frame_store.child_env(), "PYTHONUTF8": "1", "HF_HUB_OFFLINE": "1", "OMP_NUM_THREADS": "1"}
    result = None
    with tempfile.TemporaryFile() as diagnostics:
        with scheduler.launch(
            args, stdout=subprocess.PIPE, stderr=diagnostics, encoding="utf-8", env=env
        ) as proc:
            for line in proc.stdout:
                if not line.startswith("{"):
                    continue
                message = json.loads(line)
                if "samples" in message:
                    result = message
                else:
                    progress(message["positionMs"], message["durationMs"])
        if proc.returncode or not result:
            diagnostics.seek(0)
            lines = diagnostics.read().decode("utf-8", errors="replace").splitlines()
            if lines:
                print(lines[-1], file=sys.stderr)
            raise ValueError(
                "Model pass failed. Check the local console, weights and research environment."
            )
    return result
