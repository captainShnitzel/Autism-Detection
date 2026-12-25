"""Multi-view expression evidence inside the assigned infant head region."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import os
from pathlib import Path
import threading

import native_tasks
from infant_focus import HeadWindow, contrast_filter

PROFILE_VERSION = 3


def usable(view):
    return view[3] < 0.6 and view[4] < 0.5


def retry_views(views):
    # Different rotations are correlated. They only decide whether to keep looking.
    valid = [view for view in views if usable(view)]
    return len(valid) < 2 or any(view[1] >= 0.15 for view in valid)


def _base_window(size, head):
    w, h = size
    left, top, right, bottom = head
    x, y = (left + right) * w / 2, (top + bottom) * h / 2
    side = max((right - left) * w, (bottom - top) * h)
    return x, y, side


def choose_view(ms, size, head, tracker, observe):
    """Retry missing observations only. Never pool votes from different crops."""
    base = _base_window(size, head)
    first, boxes = observe(base, False)
    tracked = tracker.update(ms, size, boxes)
    return _finish(first, base, tracked, observe)


def _finish(first, base, tracked, observe):
    x, y, side = base
    if first is None:  # More than one face or an identity conflict.
        return [], "conflict"
    if any(map(usable, first)):
        return first, "original"
    windows = [("original", base), ("tight", (x, y, 0.75 * side))]
    if tracked:
        windows.append(("tracked", tracked))
    for enhance in (False, True):
        for key, window in windows if enhance else windows[1:]:
            views, _ = observe(window, enhance)
            if views is None:
                return [], "conflict"
            if any(map(usable, views)):
                return views, key + ("Contrast" if enhance else "")
    return [], "missing"


def separated(faces):
    """Two fits of the same head invalidate this rotation, two people veto the frame."""
    from math import dist

    if len(faces) != 2:
        return len(faces) > 1

    def bounds(points):
        xs, ys = zip(*((p.x, p.y) for p in points))
        size = max(max(xs) - min(xs), max(ys) - min(ys))
        return ((max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2), size

    (a, w), (b, h) = map(bounds, faces)
    return dist(a, b) >= 0.5 * min(w, h)


def _read_views(engine, rgb, head, window, direction, enhance):
    import cv2
    import mediapipe as mp
    import numpy as np

    from arm_selection import within

    h, w = rgb.shape[:2]
    x, y, side = window
    views, boxes = [], []
    for index, angle in enumerate((0, 45, 90, 15, 30, 60, 75)):
        if index >= 3 and not retry_views(views):
            break
        warp = cv2.getRotationMatrix2D((x, y), -direction * angle, 256 / side)
        warp[:, 2] += [128 - x, 128 - y]
        crop = cv2.warpAffine(rgb, warp, (256, 256), borderMode=cv2.BORDER_REPLICATE)
        if enhance:
            crop = enhance(crop)
        if hasattr(engine, "detect_rgb"):
            result = engine.detect_rgb(crop)
        else:
            result = engine.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=crop))
        if separated(result.face_landmarks):
            return None, []
        if len(result.face_landmarks) != 1:
            continue
        pts = result.face_landmarks[0]
        if not all(0.1 < pts[i].x < 0.9 and 0.1 < pts[i].y < 0.9 for i in (1, 13, 14)):
            continue
        xy = np.array([[p.x * 256, p.y * 256] for p in pts], np.float32)
        xy = cv2.transform(xy[None], cv2.invertAffineTransform(warp))[0]
        if not all(within(head, xy[i, 0] / w, xy[i, 1] / h) for i in (1, 13, 14)):
            return None, []
        a, b = xy.min(axis=0)
        c, d = xy.max(axis=0)
        boxes.append(tuple(map(float, ((a + c) / 2, (b + d) / 2, max(c - a, d - b)))))
        scores = {s.category_name: s.score for s in result.face_blendshapes[0]}
        pair = [
            round(max(scores[k + "Left"], scores[k + "Right"]), 4)
            for k in ("mouthSmile", "eyeSquint", "eyeBlink")
        ]
        # Only display the wider projected eye. Omit inferred far-side points
        # and vectors. Keep these locations separate from gaze measurements.
        eye = max(
            ((33, 133, 159, 145), (263, 362, 386, 374)),
            key=lambda pair: np.linalg.norm(xy[pair[0]] - xy[pair[1]]),
        )
        ids = [1, *eye, 61, 291, 13, 14]
        points = [
            [round(float(xy[j, 0] / w), 5), round(float(xy[j, 1] / h), 5)] for j in ids
        ]
        if not all(within(head, *point) for point in points):
            points = None
        views.append([angle, *pair, round(scores["jawOpen"], 4), points])
    return views, boxes


def worker_count():
    """Bound the native worker count even on high core-count workstations."""
    from frame_pipeline import thread_budget
    limit = min(4, thread_budget(4), max(1, (os.cpu_count() or 2) // 2))
    try:
        return max(1, min(limit, int(os.getenv("GAZE_PROFILE_WORKERS", limit))))
    except ValueError:
        return limit


def _cpu_engine(model):
    import mediapipe as mp

    v = mp.tasks.vision
    opts = v.FaceLandmarkerOptions(
        base_options=native_tasks.options(model_asset_path=str(model)),
        running_mode=v.RunningMode.IMAGE,
        num_faces=2,
        min_face_detection_confidence=0.25,
        min_face_presence_confidence=0.4,
        output_face_blendshapes=True,
    )
    return v.FaceLandmarker.create_from_options(opts)


def _ordered_batch(batch, head, tracker, observe, pool):
    """Only the original crop updates HeadWindow. Feed it in exact PTS order."""
    def first_view(frame):
        return observe(frame, _base_window(frame.shape[1::-1], head), False)

    def remaining(frame, first, base, tracked):
        return _finish(first, base, tracked, lambda area, enhanced:observe(frame, area, enhanced))

    firsts = [pool.submit(first_view, frame) for _, frame in batch]
    remaining_views = []
    for (ms, frame), initial in zip(batch, firsts):
        first, boxes = initial.result()
        size = frame.shape[1::-1]
        tracked = tracker.update(ms, size, boxes)
        # A snapshot of this frame's window, never the mutable tracker.
        remaining_views.append(pool.submit(remaining, frame, first, _base_window(size, head), tracked))
    for (ms, _), future in zip(batch, remaining_views):
        views, method = future.result()
        yield [ms, views, method]


def sample_profile(path, head, direction, model=None, progress=None, *, workers=None, engine=None):
    """Use independent IMAGE tasks. A supplied comparison engine runs serially."""
    import av
    from frame_pipeline import cadence, converted

    model = model or Path(__file__).with_name("models") / "face_landmarker.task"
    count = 1 if engine is not None else worker_count() if workers is None else workers
    if not 1 <= count <= 4:
        raise ValueError("Use one to four side-view workers.")
    observations = []
    tracker = HeadWindow(head)
    local = threading.local()
    lock = threading.Lock()
    with ExitStack() as stack:
        source = stack.enter_context(av.open(str(path)))
        duration = max(1, (source.duration or 0) / 1000)
        frames = converted(source, (source.start_time or 0) / av.time_base, False, cadence(100))

        def record(row):
            if progress and len(observations) % 5 == 0:
                progress(row[0], min(98, 96 + int(3 * row[0] / duration)))
            observations.append(row)

        def observe(frame, window, enhanced):
            if not hasattr(local, "detector"):
                # CLAHE and the task are private to the current thread.
                with lock:
                    local.detector = engine if engine is not None else stack.enter_context(_cpu_engine(model))
                    local.contrast = contrast_filter()
            return _read_views(local.detector, frame, head, window, direction,
                               local.contrast if enhanced else None)

        if count == 1:
            for ms, rgb in frames:
                if rgb is not None:
                    views, method = choose_view(ms, rgb.shape[1::-1], head, tracker,
                        lambda window, enhanced: observe(rgb, window, enhanced))
                    record([ms, views, method])
        else:
            # Join every task before closing any model or frame mapping. Keep
            # the input window small even with high-resolution videos.
            with ThreadPoolExecutor(count, thread_name_prefix="side-view") as pool:
                batch = []
                for ms, rgb in frames:
                    if rgb is None:
                        continue
                    batch.append((ms, rgb))
                    if len(batch) >= min(2 * count, max(1, (96 << 20) // rgb.nbytes)):
                        for row in _ordered_batch(batch, head, tracker, observe, pool):
                            record(row)
                        batch.clear()
                for row in _ordered_batch(batch, head, tracker, observe, pool):
                    record(row)
    return observations


def review_samples(rows, duration):
    """Look for repeated corner pull plus narrowing, without assigning AU6."""
    valid_ms = 0
    events, run = [], []

    def finish():
        if len(run) >= 3 and len(set().union(*(c[2] for c in run))) >= 2:
            events.append(
                {"startMs": run[0][0], "endMs": run[-1][1], "method": "profile review"}
            )
        run.clear()

    by_view, markers = {}, []
    for i, row in enumerate(rows):
        ms, views = row[:2]
        end = min(duration, ms + 135, rows[i + 1][0] if i + 1 < len(rows) else ms + 100)
        valid = [v for v in views if usable(v)]
        if valid:
            key = row[2] if len(row) > 2 else "original"
            by_view[key] = by_view.get(key, 0) + max(0, end - ms)
            valid_ms += max(0, end - ms)
            points = next((v[5] for v in valid if len(v) > 5 and v[5]), None)
            if points and end > ms:
                markers.append([ms, end, points])
        positive = {v[0] for v in valid if v[1] >= 0.2 and v[2] >= 0.25}
        if not positive or (run and ms != run[-1][1]):
            finish()
        if positive and end > ms:
            run.append((ms, end, positive))
    finish()
    return {
        "candidates": events,
        "validMs": valid_ms,
        "byViewMs": by_view,
        "markers": markers,
        "version": PROFILE_VERSION,
    }
