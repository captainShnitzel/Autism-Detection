"""Compare complete CPU and WebGL worker runs without changing project data."""
import argparse
from contextlib import nullcontext
import gzip
import json
import statistics
import sys
from pathlib import Path
from time import perf_counter

from load_monitor import LoadMonitor
from face_analysis import MODEL_PATH, run_attempt, setup_available


def benchmark(video, device, monitor=False):
    last = -1

    def progress(position, percent):
        nonlocal last
        if percent is not None and percent // 10 > last:
            last = percent // 10
            print(f"{device.upper()} {percent}% at {position / 1000:.1f} s", file=sys.stderr)

    mode = "--track" if device == "cpu" else "--gpu"
    with (LoadMonitor() if monitor else nullcontext()) as load:
        started = perf_counter()
        summary, compressed = run_attempt(video, MODEL_PATH, progress, mode)
        elapsed = perf_counter() - started
    if load is not None:
        summary["systemLoad"] = load.report()
    track = json.loads(gzip.decompress(compressed))
    if summary["processed"] != len(track["gaze"]) or not track["gaze"]:
        raise RuntimeError("Worker returned an incomplete track")
    observations = track["observations"]
    summary.pop("devicePreference", None)
    summary.update(elapsedSeconds=round(elapsed, 3),
                   framesPerSecond=round(len(observations) / elapsed, 2),
                   headFrames=sum(bool(o["head"]) and o["head"]["source"] != "temporal_3d"
                                  and o.get("passes") != "head_conflict"
                                  for o in observations),
                   twoEyeFrames=sum(bool(o["eyes"] and o["eyes"]["eyes_used"] == 2) for o in observations))
    return summary, track["gaze"]


def agreement(cpu, gpu):
    if len(cpu) != len(gpu) or any(a[0] != b[0] for a, b in zip(cpu, gpu)):
        raise ValueError("CPU and GPU timestamps differ. Compare the tracks before interpreting speed.")
    differences = [((a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2) ** 0.5
                   for a, b in zip(cpu, gpu) if len(a) == len(b) == 3]
    return {
        "pairedDirections": len(differences),
        "onlyOneDirection": sum(len(a) != len(b) for a, b in zip(cpu, gpu)),
        "medianDifferenceDeg": round(statistics.median(differences), 3) if differences else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("--device", choices=("cpu", "gpu", "both"), default="both")
    parser.add_argument("--monitor", action="store_true",
                        help="Sample machine-wide CPU and available NVIDIA counters locally.")
    args = parser.parse_args()
    if not args.video.is_file() or not setup_available(MODEL_PATH):
        parser.error("Check the video path and run Setup-Face-Analysis.cmd first.")
    results = {}
    gaze = {}
    success = True
    for device in (("cpu", "gpu") if args.device == "both" else (args.device,)):
        try:
            # Request each backend explicitly. Never report a CPU retry as a GPU result.
            results[device], gaze[device] = benchmark(args.video, device, args.monitor)
        except RuntimeError as error:
            results[device] = {"error": str(error)}
            success = False
    if len(gaze) == 2:
        try:
            results["comparison"] = agreement(gaze["cpu"], gaze["gpu"])
            results["comparison"]["cpuSecondsDividedByGpuSeconds"] = round(
                results["cpu"]["elapsedSeconds"] / results["gpu"]["elapsedSeconds"], 3)
        except ValueError as error:
            results["comparison"] = {"error": str(error)}
            success = False
    print(json.dumps(results, indent=2))
    return 0 if success else 1


if __name__ == "__main__":
    sys.exit(main())
