"""Replay bilateral filtering and CLAHE on local eye patches.

Run from the repository root with python -m tools.eye_ablation VIDEO TRACK.gz NEW_DIR.
Keep output tracks private. Score each with the same tools/compare.mjs arguments.
"""
import argparse
import gzip
import json
from pathlib import Path

import av
import cv2
import numpy as np

from pixel_tracking import PixelTracker, dark_center


def replay(path, track):
    """Preserve geometry and target tracking. Only replace the eye centroids."""
    samples, obs, gaze, indices = (track[k] for k in ("samples", "observations", "gaze", "indices"))
    if not samples or len(samples) != len(obs) or len(samples) != len(gaze):
        raise ValueError("Expected one observation and gaze row per sample.")
    previous = -1
    for i, (s, o, row) in enumerate(zip(samples, obs, gaze)):
        if (len(s) not in (1, 1 + 2 * len(indices)) or type(s[0]) is not int or s[0] <= previous
                or not row or row[0] != s[0] or o.get("timestamp_ms") != s[0]
                or not isinstance(o.get("pixels"), dict)):
            raise ValueError(f"Invalid or misaligned track at sample {i}.")
        previous = s[0]

    eyes = {"right": [indices.index(i) for i in (33, 133, 159, 145)],
            "left": [indices.index(i) for i in (362, 263, 386, 374)]}
    turns = {90: cv2.ROTATE_90_COUNTERCLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_CLOCKWISE}
    equalize = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(2, 2)).apply

    def denoise(patch):
        return cv2.bilateralFilter(patch, 5, 25, 2)

    filters = {"bilateral": denoise, "clahe": equalize, "both": lambda x: equalize(denoise(x))}
    variants = {name: [dict(o["pixels"]) for o in obs] for name in filters}
    baseline = PixelTracker(indices)
    seen = checks = 0
    previous = -1
    with av.open(str(path)) as stream:
        if not stream.streams.video:
            raise ValueError("No video stream.")
        stream.streams.video[0].cctx.thread_count = 4
        origin = (stream.start_time or 0) / av.time_base
        for frame in stream.decode(video=0):
            if frame.time is None:
                continue
            # Match the analysis worker's presentation timestamps and duplicate handling.
            timestamp = round((frame.time - origin) * 1000)
            if timestamp <= previous:
                continue
            previous = timestamp
            i = seen
            if i >= len(samples) or samples[i][0] != timestamp:
                raise ValueError(f"Video timestamp mismatch at sample {i}.")
            seen += 1
            rgb = frame.to_ndarray(format="rgb24")
            if frame.rotation % 360 in turns:
                rgb = cv2.rotate(rgb, turns[frame.rotation % 360])
            raw = baseline.measure(rgb, samples[i])
            if raw != obs[i]["pixels"]:
                raise ValueError(f"Baseline mismatch at sample {i}. Check recording and software versions.")
            if not raw:
                continue
            points = np.asarray(samples[i][1:]).reshape(-1, 2) * rgb.shape[1::-1]
            for side, subset in eyes.items():
                checks += int(raw[side] is not None)
                for name, preprocess in filters.items():
                    variants[name][i][side] = dark_center(rgb, points[subset], preprocess=preprocess)
    if seen != len(samples) or not checks:
        raise ValueError("Incomplete video or no usable eye samples.")
    return variants


def run(video, source, destination):
    if destination.exists():
        raise FileExistsError("Choose a new private output directory.")
    with gzip.open(source) as stream:
        track = json.load(stream)
    variants = replay(video, track)
    destination.mkdir(mode=0o700)
    for name, data in variants.items():
        for o, pixels in zip(track["observations"], data, strict=True):
            o["pixels"] = pixels
        with gzip.open(destination / (name + ".json.gz"), "xt", compresslevel=4) as output:
            json.dump(track, output, allow_nan=False, separators=(",", ":"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("track", type=Path)
    parser.add_argument("output", type=Path, help="New private directory for three derived tracks")
    args = parser.parse_args()
    cv2.setNumThreads(1)
    try:
        run(args.video, args.track, args.output)
    except (OSError, KeyError, ValueError) as error:
        parser.error(str(error))
