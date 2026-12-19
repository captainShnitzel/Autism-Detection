"""Run the installed local models in a separate environment from the review server."""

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


def reusable(saved, summary):
    """Cache hits need the same track length, valid timestamps and a supported model."""
    if (saved.get("backend") != "pyafar" or saved.get("mode") not in ("camera", "visible")
            or saved.get("frames") != summary.get("processed") or saved.get("stepMs") != 200
            or not isinstance(saved.get("durationMs"), int) or not saved.get("samples")):
        return False
    if saved.get("expressionsOnly") and full_models():
        return False
    last = -1
    for sample in saved["samples"]:
        t = sample.get("time") if isinstance(sample, dict) else None
        if type(t) is not int or not last < t < saved["durationMs"]:
            return False
        last = t
    return True


def full_models():
    assets = ROOT / "models" / "research"
    names = ("gazelle_dinov2_vitb14_inout.pt", "dinov2_vitb14_pretrain.pth", "gazelle/model.py",
             "mobileone_s0_gaze.onnx", "LibreFace_AU_Encoder.onnx", "LibreFace_AU_Presence.onnx")
    return all((assets / name).is_file() for name in names)


def command(path, options):
    # No user-provided filenames, executable paths, or model URLs in the API.
    mode = options.get("mode")
    backend = options.get("backend")
    if mode not in ("camera", "visible") or backend not in ("pyafar", "pyafar-box"):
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
    assets = ROOT / "models" / "research"
    required = ("face_detection_yunet_2023mar.onnx", "shape_predictor_5_face_landmarks.dat",
                "au_6.txt", "au_12.txt")
    if not all((assets / name).is_file() for name in required):
        raise ValueError("Standard review only. Run Setup-Research-Models.cmd once for automatic PyAFAR.")
    # Expression assistance remains useful without the scene or comparison weights.
    if not full_models():
        args.append("--expressions-only")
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
                "Model pass failed. Standard review is available. Check Setup-Research-Models.cmd and the local console."
            )
    return result
