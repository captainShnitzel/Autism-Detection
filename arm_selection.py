"""Conservative initial crop suggestion for a reclined child and a second person."""
import json
import time
from math import dist
from statistics import median


def suggest(pairs, size):
    """Look for repeated, separated poses of very different apparent size.

    A small, stationary horizontal torso and a consistently larger person on
    the same side are required. This is spatial selection, not identification.
    """
    width, height = size
    votes = []
    for pair in pairs:
        if len(pair) != 2:
            continue
        smaller, bigger = sorted(pair, key=lambda x: x[2])
        (x, y), hips, span = smaller
        (u, v), other_hips, other_span = bigger
        length = dist((x, y), hips)
        if (
            not 0.07 * min(size) < length < 0.35 * min(size)
            or abs(hips[0] - x) < 1.5 * abs(hips[1] - y)
            or span > 0.45 * length
            or other_span < max(1.8 * span, 0.06 * min(size))
            or dist((u, v), other_hips) < 1.5 * length
            or abs(x - u) < 2.5 * length
        ):
            continue
        votes.append((x, y, length, 1 if u > x else -1))
    if len(votes) < 3:
        return None
    x, y, length, side = map(median, zip(*votes))
    if not side or sum(d == side and dist((x, y), (a, b)) < length for a, b, _, d in votes) < 0.8 * len(
        votes
    ):
        return None

    def bounds(near, far, above, below):
        dx = sorted([x - side * near * length, x + side * far * length])
        box = (
            dx[0] / width,
            (y - above * length) / height,
            dx[1] / width,
            (y + below * length) / height,
        )
        return [round(min(1.0, max(0.0, coord)), 3) for coord in box]

    # Allow extra space for outstretched arms on the caregiver side.
    boxes = bounds(2.5, 4.5, 1.8, 1.8), bounds(2, 1, 1.2, 1.2)
    if any(min(r - l, b - t) < 0.04 for l, t, r, b in boxes):
        return None
    return boxes


def scout(video_path, model, report):
    """Sample just the opening seconds before the main video pass."""
    import av
    import mediapipe as mp

    from frame_pipeline import cadence, converted

    v = mp.tasks.vision
    opts = v.PoseLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(model)),
        running_mode=v.RunningMode.VIDEO,
        num_poses=2,
    )
    pairs = []
    if report:
        report(0, 0)
    with av.open(str(video_path)) as src, v.PoseLandmarker.create_from_options(opts) as detector:
        for ms, rgb in converted(src, (src.start_time or 0) / av.time_base, False, cadence(400, relative=True)):
            if ms > 6000:
                break
            if rgb is None:
                continue
            h, w = rgb.shape[:2]
            result = detector.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), ms)
            if len(result.pose_landmarks) != 2:
                continue
            pair = []
            for points in result.pose_landmarks:
                nose, a, b, l, r = (points[j] for j in (0, 11, 12, 23, 24))
                if (
                    min(nose.visibility or 0, nose.presence or 0) < 0.65
                    or min(p.visibility or 0 for p in (a, b, l, r)) < 0.5
                ):
                    continue
                pair.append(
                    (
                        (nose.x * w, nose.y * h),
                        ((l.x + r.x) * w / 2, (l.y + r.y) * h / 2),
                        dist((a.x * w, a.y * h), (b.x * w, b.y * h)),
                    )
                )
            pairs.append(pair)
    return suggest(pairs, (w, h)) if pairs else None


def automatic_regions(path, model, report=None):
    """Share the same pose decision between all three workers for one decode session."""
    from frame_store import descriptor

    if path is None:
        return None
    index = descriptor()
    if index is None:
        return scout(path, model, report)
    # The frame pool owns a private directory for this recording. Publish the
    # complete pair atomically. A cancelled scout cannot block a later retry.
    output = index.with_name("subject.json")
    if output.exists():
        return json.loads(output.read_text(encoding="utf-8"))
    claim = index.with_name("subject.pending")
    try:
        claim.touch(exist_ok=False)
    except FileExistsError:
        end = time.monotonic() + 12
        while not output.exists() and claim.exists() and time.monotonic() < end:
            time.sleep(.05)
        if output.exists():
            return json.loads(output.read_text(encoding="utf-8"))
        return scout(path, model, report)
    except OSError:
        return scout(path, model, report)
    published = False
    try:
        if output.exists():
            return json.loads(output.read_text(encoding="utf-8"))
        result = scout(path, model, report)
        try:
            claim.write_text(json.dumps(result), encoding="utf-8")
            claim.replace(output)
            published = True
        except OSError:
            pass
        return result
    finally:
        if not published:
            claim.unlink(missing_ok=True)


def within(box, x, y):
    return box is None or (box[0] <= x <= box[2] and box[1] <= y <= box[3])


def isolate(pixels, body):
    """Exclude other people without changing pixels, intrinsics or display coordinates inside the body area."""
    if body is None:
        return pixels
    import numpy as np
    h, w = pixels.shape[:2]
    x, y, r, b = (round(v*n) for v,n in zip(body, (w,h,w,h)))
    masked = np.zeros_like(pixels)
    if pixels.shape[2] == 4:
        masked[:,:,3] = 255
    masked[y:b, x:r] = pixels[y:b, x:r]
    return masked
