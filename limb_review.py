"""Parallel pose pass for review of one subject's arm motion.

Proposals are intervals to inspect, not labels of intent. A missing arm cannot
contribute evidence of motion or of absence. All times use the video PTS.
"""
import native_tasks
from contextlib import ExitStack
from dataclasses import dataclass
from math import dist, hypot, isfinite
from pathlib import Path
from statistics import median

from frame_pipeline import thread_budget, converted

SIDES = ("left", "right")
MAX_STEP_MS = 100
OVERLAY_VERSION = 4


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
            (point.visibility or 0) >= 0.65 and
            (point.presence is None or point.presence >= 0.65))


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


def arm_regions(body=None, head=None):
    """Use display coordinates for both boxes, even on a rotated phone video."""
    if body is None and head is None:
        return None, None
    if body is None or head is None:
        raise ValueError("Mark both the infant's body and head, or use the full frame.")
    from scene_models import overlap, region

    body, head = region(body), region(head)
    if not overlap(body, head):
        raise ValueError("The head area must overlap the body area.")
    return list(body), list(head)


def arm_frame(result, crop, width, height, head=None):
    """Separate drawable segments from stricter body-relative movement measures."""
    empty = {}, None
    if len(result.pose_landmarks) != 1:
        return empty
    points = result.pose_landmarks[0]
    if len(points) < 17:
        return empty
    x, y, right, bottom = crop
    w, h = right - x, bottom - y

    def point(i):
        p = points[i]
        if not _visible(p):
            return None
        return [round((x + p.x*w) / width, 5), round((y + p.y*h) / height, 5)]

    if head:
        nose = point(0)
        l, t, r, b = head
        if not nose or not (l <= nose[0] <= r and t <= nose[1] <= b):
            return empty

    links = []
    # Endpoints closer than the marker diameters would look like a single
    # high-confidence dot on a foreshortened or poorly resolved limb.
    min_length = max(4, .012 * min(width, height))

    def resolved(end, elbow):
        if end and hypot((end[0]-elbow[0])*width, (end[1]-elbow[1])*height) >= min_length:
            return end
        return None

    for i in range(2):
        shoulder, elbow, wrist = (point(j + i) for j in (11, 13, 15))
        if not elbow:
            links.append(None)
            continue
        shoulder, wrist = resolved(shoulder, elbow), resolved(wrist, elbow)
        links.append([shoulder, elbow, wrist] if shoulder or wrist else None)
    return measure_arms(result, w, h), links if any(links) else None


def _adult(result, width, height, head):
    """In the two-person mode, accept a second head with independent torso support."""
    if len(result.pose_landmarks) != 1 or len(result.pose_landmarks[0]) < 13:
        return None
    pts = result.pose_landmarks[0]
    if not all(_visible(pts[i]) for i in (0, 11, 12)):
        return None
    nose, a, b = pts[0], pts[11], pts[12]
    l, top, r, bottom = head
    def away(p):
        return hypot(max(l-p.x, 0, p.x-r)*width, max(top-p.y, 0, p.y-bottom)*height)
    span = hypot((a.x-b.x)*width, (a.y-b.y)*height)
    if min(map(away, (nose, a, b))) < .05*min(width, height) or span < .07*min(width, height):
        return None
    return [round(nose.x, 5), round(nose.y, 5)]


def _frames(source, new_detector, body, head, joints, *, gpu=False, extra=None, progress=None):
    import av
    import numpy as np
    from frame_pipeline import prepared

    def detect(detector, pixels, t):
        data = np.ascontiguousarray(pixels)
        if not gpu:
            import mediapipe as mp
            data = mp.Image(image_format=mp.ImageFormat.SRGB, data=data)
        return detector.detect_for_video(data, t)

    origin = (source.start_time or 0) / av.time_base
    duration = round((source.duration or 0) * 1000 / av.time_base)
    detectors, started, last_seen = {}, {}, {}
    last_progress = last_target = -1000
    with prepared(converted(source, origin, gpu)) as frames:
        for ms, rgb in frames:
            height, width = rgb.shape[:2]
            crop = tuple(round(v * size) for v, size in
                         zip(body or (0, 0, 1, 1), (width, height, width, height)))
            x, y, right, bottom = crop
            if min(right - x, bottom - y) < 16:
                raise ValueError("Use a larger body area.")
            roi = rgb[y:bottom, x:right]
            # For a reclined infant, a second pose tracker sees an upright
            # version of the same image. Each video stream has its own state.
            turn = 0
            if head and extra is not None:
                dx = ((head[0]+head[2])*width-x-right)/2
                dy = ((head[1]+head[3])*height-y-bottom)/2
                if abs(dx) > max(abs(dy), .12*(right-x)):
                    turn = 1 if dx > 0 else -1
            for slot in range(2 if turn else 1):
                if slot not in detectors:
                    detectors[slot] = new_detector(slot) if slot else new_detector()
                    started[slot] = last_seen[slot] = ms
                pixels = np.rot90(roi, turn) if slot else roi
                pose = detect(detectors[slot], pixels, ms)
                if slot:
                    for person in pose.pose_landmarks:
                        for p in person:
                            p.x, p.y = (1-p.y, p.x) if turn == 1 else (p.y, 1-p.x)
                measurements, links = arm_frame(pose, crop, width, height, head)
                if slot == 0:
                    primary = measurements
                if links:
                    last_seen[slot] = ms
                    (extra["alternate"] if slot else joints)[str(ms)] = links
                elif head and pose.pose_landmarks and ms-last_seen[slot] > 240 and ms-started[slot] > 650:
                    del detectors[slot]
            if extra is not None:
                extra["size"] = [width, height]
                if head and ms-last_target >= 360:
                    # Independent full-frame body track. Keep negative readings
                    # as gaps, so that an adult leaving cannot remain a target.
                    if 2 not in detectors:
                        detectors[2] = new_detector(2)
                    other = detect(detectors[2], rgb, ms)
                    extra["targets"][str(ms)] = _adult(other, width, height, head)
                    last_target = ms
            if progress and ms-last_progress >= 300:
                progress(ms, min(89, round(89*ms/duration)) if duration else None)
                last_progress = ms
            yield ms, primary


def _track(video_path, model_path, body, head, joints, extra=None, progress=None, gpu=False):
    import av

    model = model_path or Path(__file__).with_name("models") / "pose_landmarker_lite.task"
    with av.open(str(video_path)) as source, ExitStack() as active:
        if not source.streams.video:
            raise ValueError("The file has no video stream.")
        source.streams.video[0].codec_context.thread_count = thread_budget(2)
        if gpu:
            from gpu_backend import WebTask, web_models
            face = Path(model).with_name("face_landmarker.task")
            tasks = active.enter_context(web_models(face, arms=True))
            extra["renderer"] = tasks[-1]

            def new_detector(slot=0):
                return WebTask(tasks[0].connection, 5+slot)
        else:
            import mediapipe as mp
            vision = mp.tasks.vision
            options = vision.PoseLandmarkerOptions(
                base_options=native_tasks.options(model_asset_path=str(model)),
                running_mode=vision.RunningMode.VIDEO, num_poses=1)
            streams = [active.enter_context(ExitStack()) for _ in range(3)]

            def new_detector(slot=0):
                streams[slot].close()
                return streams[slot].enter_context(vision.PoseLandmarker.create_from_options(options))

        samples = list(_frames(source, new_detector, body, head, joints,
                               gpu=gpu, extra=extra, progress=progress))
        duration = round((source.duration or 0) * 1000 / av.time_base)
        if not samples:
            raise ValueError("The video has no readable timestamps.")
        if duration <= samples[-1][0]:
            steps = [b[0] - a[0] for a, b in zip(samples, samples[1:])]
            duration = samples[-1][0] + (round(median(steps)) if steps else 1)
        return samples, duration


def _held_lifts(run, values):
    """Require a lowered arm, a sustained forward lift and a measured release."""
    low = hold = None
    strong = 0
    for i, (t, end, _) in enumerate(run):
        a = values[i]
        if i and run[i-1][1] != t:
            low = hold = None
        if hold is not None:
            if a.up < -.8:
                if 800 <= t - hold <= 3500 and strong >= 500:
                    yield low, t
                low = hold = None
            elif t - hold > 3500:
                low = hold = None
            else:
                if a.forward >= .4 and a.extension <= .85:
                    strong += end - t
                continue
        if low is not None and t - low > 1500:
            low = None
        if a.up <= -1 and a.extension >= .9 and a.forward <= .35:
            low, origin = t, a
        elif (low is not None and t - low >= 150 and a.up >= -.4 and
              a.up - origin.up >= .6 and a.forward >= .45 and a.extension <= .85 and
              abs(origin.x) - abs(a.x) >= .3 and a.x * origin.x >= 0):
            hold, strong = t, end - t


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

    # A hand coming toward the camera can shorten in projection and stay
    # below shoulder height. Report it only as a possible gesture. Existing
    # proposals on this arm take priority over the additional pattern.
    for start, stop in _held_lifts(run, values):
        if any(e["side"] == side and e["startMs"] < stop and start < e["endMs"]
               for key in ("reach", "gesture") for e in output[key]):
            continue
        output["gesture"].append(dict(startMs=start, endMs=stop, side=side,
                                      unobservedMs=0, method="sustained hand lift"))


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


def review_limbs(video_path, model_path=None, body=None, head=None, *, progress=None, gpu=False,
                 discover=False, defer_profile=False):
    """Run a dedicated pose pass independent of gaze and human labels."""
    import arm_motion
    body, head = arm_regions(body, head)
    selection = "selected" if body else "full"
    if discover and not body:
        from arm_selection import automatic_regions
        model_path = model_path or Path(__file__).with_name("models") / "pose_landmarker_lite.task"
        suggestion = automatic_regions(video_path, model_path, progress)
        selection = "auto"
        if suggestion:
            body, head = arm_regions(*suggestion)
    joints, extra = {}, {"alternate": {}, "targets": {}}
    samples, duration = _track(video_path, model_path, body, head, joints, extra, progress, gpu)
    result = summarize_arms(samples, duration)
    drawn = sum(min(MAX_STEP_MS, (samples[i+1][0] if i+1 < len(samples) else duration) - t)
                for i, (t, _) in enumerate(samples) if str(t) in joints)
    result.update(overlayVersion=OVERLAY_VERSION, joints=joints, overlayMs=drawn,
                  body=body, head=head, backend="WebGL GPU" if gpu else native_tasks.backend(),
                  renderer=extra.get("renderer"), selection=selection)
    setup = arm_motion.calibration(joints, extra.get("size"), head, body)
    cues = arm_motion.appearance(video_path, setup, head, extra["size"], progress) if setup else {}
    if setup and progress:
        progress(duration, 95)
    arm_motion.refine(result, [s[0] for s in samples], [s[1] for s in samples], extra, setup, cues,
                      path=video_path)
    result["profileReview"] = None
    if setup and defer_profile:
        # Return every completed arm measurement before launching the optional
        # CPU expression worker. Standalone replays keep their original behavior.
        result["profilePending"] = True
        return result
    if setup:
        from expression_profile import sample_profile, review_samples
        try:
            rows = sample_profile(video_path, head, setup[3], progress=progress)
            result["profileReview"] = review_samples(rows, duration)
        except (OSError, ImportError, RuntimeError, ValueError) as error:
            # Keep a successful arm track when the optional crop pass fails.
            result["profileReview"] = {"error":type(error).__name__,"validMs":0,"candidates":[]}
    if progress:
        progress(duration, 99)
    return result


if __name__ == "__main__":
    import argparse
    import json

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("--model", type=Path, help="Local Pose Landmarker task file")
    parser.add_argument("--body", type=float, nargs=4, help="Infant body area, normalized L T R B")
    parser.add_argument("--head", type=float, nargs=4, help="Infant head area, normalized L T R B")
    parser.add_argument("--discover", action="store_true", help="Look for a stable reclined subject")
    parser.add_argument("--defer-profile", action="store_true", help="Return arm evidence before side-view expressions")
    parser.add_argument("--gpu", action="store_true", help="Use the local WebGL worker")
    parser.add_argument("--single-profile", action="store_true", help="Use the original serial CPU execution")
    parser.add_argument("--refresh-profile", type=int, metavar="DURATION_MS",
                        help="Refresh a previously calibrated side view without repeating pose inference")
    parser.add_argument("--progress", action="store_true", help="Emit progress as JSON lines")
    parser.add_argument("--native", action="store_true", help="Request native MediaPipe GPU")
    args = parser.parse_args()
    if args.native:
        native_tasks.enable()

    backend = "WebGL GPU" if args.gpu else native_tasks.backend()

    def report(t, percent):
        print(json.dumps({"positionMs":t, "percent":percent, "backend":backend}), flush=True)

    if args.refresh_profile is not None:
        import hashlib
        from expression_profile import sample_profile, review_samples, worker_count
        body, head = arm_regions(args.body, args.head)
        if not body or not head or args.refresh_profile <= 0:
            parser.error("A saved head region, body region and duration are required.")
        direction = -1 if head[0]+head[2] > body[0]+body[2] else 1
        face_model = (args.model.with_name("face_landmarker.task") if args.model
                      else Path(__file__).with_name("models")/"face_landmarker.task")
        workers = 1 if args.single_profile or args.gpu else worker_count()
        renderer = None
        progress = report if args.progress else None
        if args.gpu:
            from gpu_backend import web_models, ProfileGPU
            with web_models(face_model, profile=True) as tasks:
                renderer = tasks[-1]
                engine = ProfileGPU(tasks[0].connection)
                rows = sample_profile(args.video, head, direction, face_model, progress, engine=engine)
        else:
            backend = "CPU x " + str(workers)
            if progress:
                progress(0, 96)
            rows = sample_profile(args.video, head, direction, face_model, progress, workers=workers)
        if not rows:
            raise ValueError("No side-view frames were decoded.")
        payload = json.dumps(rows, separators=(",",":"), allow_nan=False).encode()
        result = {"profileReview":review_samples(rows, args.refresh_profile),
                  "profileMetrics":{"workers":workers, "samples":len(rows), "renderer":renderer,
                      "digest":hashlib.sha256(payload).hexdigest(),
                      "model":hashlib.sha256(face_model.read_bytes()).hexdigest()}}
    else:
        result = review_limbs(args.video, args.model, args.body, args.head, gpu=args.gpu,
                              discover=args.discover, defer_profile=args.defer_profile,
                              progress=report if args.progress else None)
    print(json.dumps(result, separators=(",", ":"), allow_nan=False))
