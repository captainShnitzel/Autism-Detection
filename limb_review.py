"""Optional CPU pose pass for review of arm motion in single-subject videos.

Proposals are intervals to inspect, not labels of intent. A missing arm cannot
contribute evidence of motion or of absence. All times use the video PTS.
"""
from dataclasses import dataclass
from math import dist, hypot, isfinite
from pathlib import Path
from statistics import median

SIDES = ("left", "right")
MAX_STEP_MS = 100


@dataclass(frozen=True)
class Arm:
    # Wrist relative to shoulder, measured in shoulder widths in the image.
    x: float
    up: float
    # Model-space shoulder-to-wrist displacement / total arm length.
    extension: float
    forward: float


def _visible(point):
    return (0 <= point.x <= 1 and 0 <= point.y <= 1 and
            (point.visibility or 0) >= 0.65 and (point.presence or 0) >= 0.65)


def measure_arms(result, width, height):
    """Estimate raised wrist and extension after compensating for camera roll and scale."""
    if len(result.pose_landmarks) != 1 or len(result.pose_world_landmarks) != 1:
        return {}
    points, world = result.pose_landmarks[0], result.pose_world_landmarks[0]
    if min(len(points), len(world)) < 17 or not all(_visible(points[j]) for j in (0, 11, 12)):
        return {}

    def xy(i):
        return points[i].x * width, points[i].y * height

    # Use a frontal, shoulder-aligned body frame. A collapsed shoulder
    # axis or nose below that axis (e.g. crawling head down) is ambiguous.
    # Do not flip the axis on such frames, as that simulates a hand lift.
    a, b = xy(11), xy(12)
    span = dist(a, b)
    if span < 32:
        return {}
    dx, dy = (a[0] - b[0]) / span, (a[1] - b[1]) / span
    nx, ny = xy(0)
    head = ((nx - b[0]) * dy - (ny - b[1]) * dx) / span
    if not 0.18 <= head <= 2.5:
        return {}
    arms = {}
    for i, side in enumerate(SIDES):
        shoulder, elbow, wrist = (j + i for j in (11, 13, 15))
        if not (_visible(points[elbow]) and _visible(points[wrist])):
            continue
        s, e, w = [(p.x, p.y, p.z) for p in (world[shoulder], world[elbow], world[wrist])]
        length = dist(s, e) + dist(e, w)
        if not isfinite(length) or length < 0.02:
            continue
        sx, sy = xy(shoulder)
        wx, wy = xy(wrist)
        x, y = (wx - sx) / span, (wy - sy) / span
        if hypot(x, y) <= 2.5:
            arms[side] = Arm(x * dx + y * dy, x * dy - y * dx,
                             dist(s, w) / length, (s[2] - w[2]) / length)
    return arms


def _frames(source, detector):
    import av
    import cv2
    import mediapipe as mp

    origin = (source.start_time or 0) / av.time_base
    rotation = {90: cv2.ROTATE_90_COUNTERCLOCKWISE, 180: cv2.ROTATE_180,
                270: cv2.ROTATE_90_CLOCKWISE}
    last = -1
    for frame in source.decode(video=0):
        if frame.time is None:
            continue
        t = round((frame.time - origin) * 1000)
        if t <= last:
            continue
        last = t
        rgb = frame.to_ndarray(format="rgb24")
        rotate = rotation.get(frame.rotation % 360)
        if rotate is not None:
            rgb = cv2.rotate(rgb, rotate)
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        result = detector.detect_for_video(image, t)
        yield t, measure_arms(result, rgb.shape[1], rgb.shape[0])


def _track(video_path, model_path):
    import av
    import mediapipe as mp

    model = model_path or Path(__file__).with_name("models") / "pose_landmarker_lite.task"
    vision = mp.tasks.vision
    options = vision.PoseLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(model)),
        running_mode=vision.RunningMode.VIDEO, num_poses=1)
    with av.open(str(video_path)) as source, vision.PoseLandmarker.create_from_options(options) as detector:
        if not source.streams.video:
            raise ValueError("The file has no video stream.")
        samples = list(_frames(source, detector))
        duration = round((source.duration or 0) * 1000 / av.time_base)
        if not samples:
            raise ValueError("The video has no readable timestamps.")
        if duration <= samples[-1][0]:
            steps = [b[0] - a[0] for a, b in zip(samples, samples[1:])]
            duration = samples[-1][0] + (round(median(steps)) if steps else 1)
        return samples, duration


def _propose(run, side, output):
    """Look for motion in observations at most 100 ms apart from one arm only."""
    if len(run) < 4:
        return
    # A three-sample median rejects isolated pose jumps. Never filter
    # across a tracking break or count a static raised hand as a lift.
    values = [a for _, _, a in run]
    for i in range(1, len(run) - 1):
        values[i] = Arm(*(median(getattr(row[2], field) for row in run[i-1:i+2])
                          for field in ("x", "up", "extension", "forward")))

    active = {"reach": [], "gesture": []}
    # Compute observed duration once, even on long uninterrupted recordings.
    elapsed, observed_at = 0, {}
    for i, (t, end, _) in enumerate(run):
        observed_at[t] = elapsed
        elapsed += end - t
        observed_at[end] = elapsed
        a = values[i]
        for j in range(i - 1, -1, -1):
            dt = t - run[j][0]
            if dt > 600:
                break
            if dt < 120:
                continue
            b = values[j]
            move = hypot(a.x - b.x, a.up - b.up)
            # Thresholds are engineering settings for review, in shoulder
            # widths and fractions of model arm length. Depth alone is noisy.
            if max(a.up, b.up) >= 0.05 and min(a.up, b.up) >= -0.35 and move >= 0.25:
                active["gesture"].append((run[j][0], end, t, move))
            growth = hypot(a.x, a.up) - hypot(b.x, b.up)
            if (a.up >= -0.25 and move >= 0.18 and a.extension >= 0.90
                    and a.extension - b.extension >= 0.08
                    and (growth >= 0.25 or a.forward - b.forward >= 0.25)):
                active["reach"].append((run[j][0], end, t, a.extension))

    # Intervals describe the evidence window, not the duration of an action.
    # Require support at two distinct window endpoints.
    for kind, windows in active.items():
        groups = []
        for window in sorted(windows):
            if not groups or window[0] > groups[-1][0] + 150:
                groups.append([window[1], []])
            group = groups[-1]
            group[0] = max(group[0], window[1])
            group[1].append(window)
        for end, group in groups:
            start = group[0][0]
            if end - start < 180 or len({w[2] for w in group}) < 2:
                continue
            observed = observed_at[end] - observed_at[start]
            if observed < 0.75 * (end - start):
                continue
            event = dict(startMs=start, endMs=end, side=side, unobservedMs=end - start - observed)
            if kind == "reach":
                event["peakMs"] = max(group, key=lambda w: w[3])[2]
            output[kind].append(event)


def summarize_arms(samples, duration_ms):
    """Convert time-stamped arm observations to review windows and measured coverage."""
    if duration_ms <= 0 or not samples:
        raise ValueError("Expected a nonempty track with positive duration.")
    output = dict(reach=[], gesture=[], frames=len(samples), durationMs=duration_ms,
                  backend="CPU", reviewOnly=True)
    coverage = dict.fromkeys(SIDES, 0)
    tracked_ms = 0
    runs = {s: [] for s in SIDES}
    for i, (t, arms) in enumerate(samples):
        stop = samples[i+1][0] if i+1 < len(samples) else duration_ms
        if not 0 <= t < stop <= duration_ms:
            raise ValueError("Arm timestamps must increase within the video.")
        end = min(stop, t + MAX_STEP_MS)
        if arms:
            tracked_ms += end - t
        for side, run in runs.items():
            a = arms.get(side)
            if a is None:
                continue
            if run:
                last_t, _, last = run[-1]
                if (t - last_t > MAX_STEP_MS or
                        hypot(a.x - last.x, a.up - last.up) > 0.75):
                    _propose(run, side, output)
                    run.clear()
            coverage[side] += end - t
            run.append((t, end, a))
    for side, run in runs.items():
        _propose(run, side, output)
    for key in ("reach", "gesture"):
        output[key].sort(key=lambda e: e["startMs"])
    output.update(coverage=tracked_ms / duration_ms, trackedMs=tracked_ms,
                  sideCoverage={side: ms / duration_ms for side, ms in coverage.items()})
    return output


def review_limbs(video_path, model_path=None):
    """Run a dedicated CPU pass independent of the gaze tracker and human labels."""
    return summarize_arms(*_track(video_path, model_path))


if __name__ == "__main__":
    import argparse
    import json

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("--model", type=Path, help="Local Pose Landmarker task file")
    args = parser.parse_args()
    print(json.dumps(review_limbs(args.video, args.model), indent=2, allow_nan=False))
