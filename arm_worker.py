"""Isolate native pose inference and stream its progress to the local server."""

import json
import os
import frame_store
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


def _attempt(path, model, body, head, gpu, origin, notify, discover):
    args = [
        sys.executable,
        str(Path(__file__).with_name("limb_review.py")),
        str(path),
        "--model",
        str(model),
        "--progress",
    ]
    if body:
        args.extend(["--body", *map(str, body), "--head", *map(str, head)])
    elif discover:
        args.append("--discover")
    env = {**os.environ, **frame_store.child_env(), "PYTHONUTF8": "1"}
    if gpu:
        args.append("--gpu")
        if origin:
            env["GAZE_REVIEW_ORIGIN"] = origin
            if env.get("GAZE_GPU_MODE", "auto").lower() == "auto":
                env["GAZE_GPU_MODE"] = "embedded"
    result = None
    with TemporaryDirectory(prefix="arm-analysis-") as tmp:
        log = Path(tmp) / "worker.log"
        with (
            log.open("w", encoding="utf-8") as diagnostics,
            subprocess.Popen(
                args, stdout=subprocess.PIPE, stderr=diagnostics, encoding="utf-8", env=env
            ) as process,
        ):
            for line in process.stdout:
                if not line.startswith("{"):
                    continue
                packet = json.loads(line)
                if "joints" in packet:
                    result = packet
                else:
                    notify(packet)
        if process.returncode or result is None:
            lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
            raise RuntimeError(lines[-1][:500] if lines else "Arm worker stopped.")
    return result


def run(path, model, body, head, origin, notify, discover=False):
    preference = os.environ.get("GAZE_DEVICE", "auto").lower()
    failure = None
    if preference != "cpu":
        try:
            notify({"backend": "Starting GPU"})
            return _attempt(path, model, body, head, True, origin, notify, discover)
        except (OSError, RuntimeError, ValueError) as exc:
            failure = str(exc)
        finally:
            notify({"gpuWorker": None})
    # Start with fresh trackers and discard all partial GPU detections.
    backend = "CPU fallback" if failure else "CPU"

    def progress(packet):
        notify({**packet, "backend": backend})

    progress({"percent": 0, "positionMs": 0})
    result = _attempt(path, model, body, head, False, origin, progress, discover)
    if failure:
        result["gpuFallback"] = failure
    return result
