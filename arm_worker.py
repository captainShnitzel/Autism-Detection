"""Isolate native pose inference and stream its progress to the local server."""
import native_tasks

import json
import os
import frame_store
import scheduler
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


def _attempt(path, model, body, head, gpu, origin, notify, discover, *, refresh_ms=None, single=False):
    args = [
        sys.executable,
        str(Path(__file__).with_name("limb_review.py")),
        str(path),
        "--model",
        str(model),
        "--progress",
    ]
    if refresh_ms is not None:
        args.extend(["--refresh-profile", str(refresh_ms)])
        if single:
            args.append("--single-profile")
    else:
        args.append("--defer-profile")
    if body:
        args.extend(["--body", *map(str, body), "--head", *map(str, head)])
    elif discover:
        args.append("--discover")
    env = {**os.environ, **frame_store.child_env(), "PYTHONUTF8": "1"}
    if gpu == "native":
        args.append("--native")
    elif gpu:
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
            scheduler.launch(
                args, stdout=subprocess.PIPE, stderr=diagnostics, encoding="utf-8", env=env
            ) as process,
        ):
            for line in process.stdout:
                if not line.startswith("{"):
                    continue
                packet = json.loads(line)
                if "joints" in packet or (refresh_ms is not None and "profileReview" in packet):
                    result = packet
                else:
                    notify(packet)
        if process.returncode or result is None:
            lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
            raise RuntimeError(lines[-1][:500] if lines else "Arm worker stopped.")
    return result


def _profile(path, model, saved, notify, *, gpu=False, origin=None, single=False):
    from time import monotonic
    started = monotonic()
    notify({"percent": 96, "positionMs": 0, "backend": "WebGL GPU" if gpu else "CPU",
            "durationMs":saved["durationMs"], "gpuWorker":None})
    data = _attempt(path, model, saved["body"], saved["head"], gpu, origin, notify,
                    False, refresh_ms=saved["durationMs"], single=single)
    if "profileMetrics" in data:
        data["profileMetrics"]["seconds"] = round(monotonic() - started, 3)
    return data


def refresh_profile(path, model, saved, notify):
    from expression_profile import PROFILE_VERSION
    # A failed worker must never leave partial evidence in a review. Try an
    # entirely fresh serial process, including after a native worker crash.
    for single in (False, True):
        try:
            patch = _profile(path, model, saved, notify, single=single)
            return {**saved, "profileReview":patch["profileReview"],
                    "profileMetrics":patch.get("profileMetrics")}
        except (OSError, RuntimeError, ValueError, KeyError) as error:
            scheduler.checkpoint()
            if single:
                return {**saved, "profileMetrics":None, "profileReview":{
                    "version":PROFILE_VERSION, "error":type(error).__name__,
                    "validMs":0, "candidates":[]}}


def compare_profile(path, model, saved, origin, notify):
    """Read-only trial. All measurements used by the application stay intact."""
    if scheduler.preference() == "cpu":
        raise RuntimeError("GPU disabled or low GPU memory. Keep the saved CPU analysis.")
    base = saved["profileReview"]
    metrics = saved.get("profileMetrics") or {}
    # Older installed builds only stored aggregate results. Rebuild a reference
    # when per-sample provenance is missing, and compare that to the saved data.
    if not metrics.get("digest"):
        reference = _profile(path, model, saved, notify)
        if reference["profileReview"] != base:
            raise RuntimeError("CPU results differ from the saved run. Check the regions and repeat arm tracking.")
        metrics = reference["profileMetrics"]
    trial = _profile(path, model, saved, notify, gpu=True, origin=origin)
    other, gpu = trial["profileReview"], trial["profileMetrics"]
    count = metrics["samples"]
    if count <= 0 or metrics["model"] != gpu["model"]:
        raise RuntimeError("Missing samples or a different model. Repeat arm tracking first.")
    same = (count == gpu["samples"] and metrics["digest"] == gpu["digest"] and base == other)
    return {"identical":same, "eventsMatch":base["candidates"] == other["candidates"],
            "validMsMatch":base["validMs"] == other["validMs"],
            "cpuSeconds":metrics["seconds"], "gpuSeconds":gpu["seconds"],
            "renderer":gpu["renderer"], "cpuSamples":count, "gpuSamples":gpu["samples"],
            "cpuEvents":len(base["candidates"]), "gpuEvents":len(other["candidates"]),
            "cpuWorkers":metrics["workers"], "measured":base["validMs"] > 0}


def run(path, model, body, head, origin, notify, discover=False):
    preference = scheduler.preference()
    failure = None
    native_error = None
    if preference != "cpu":
        if native_tasks.requested():
            try:
                notify({"backend": "Trying native GPU"})
                return _attempt(path, model, body, head, "native", origin, notify, discover)
            except (OSError, RuntimeError, ValueError) as exc:
                native_error = str(exc)[:500]
                scheduler.checkpoint()
        try:
            notify({"backend": "Starting GPU"})
            result = _attempt(path, model, body, head, True, origin, notify, discover)
            if native_error:
                result["nativeFallback"] = native_error
            return result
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
    if native_error:
        result["nativeFallback"] = native_error
    if failure:
        result["gpuFallback"] = failure
    return result
