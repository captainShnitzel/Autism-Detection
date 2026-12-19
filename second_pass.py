"""Independent reverse tracking, aligned by the original presentation timestamps."""
from dataclasses import asdict
from math import hypot
from types import SimpleNamespace

import av
import cv2
import mediapipe as mp
import numpy as np

from arm_selection import isolate, within
from expressions import combine_expressions, expression_scores, lip_points
from mesh3d import capture
from frame_pipeline import thread_budget, prepared
from gaze_features import EYE_INDICES, follow_subject, measure_frame


def reverse_frames(path, samples, gpu):
    """Seek in bounded blocks. Never hold or write a second entire recording."""
    from frame_store import completed_blocks, descriptor, reverse
    entries = completed_blocks(descriptor())
    if entries:
        yield from reverse(entries, samples, gpu)
        return
    with av.open(str(path)) as video:
        stream = video.streams.video[0]
        stream.cctx.thread_count = thread_budget(4)
        origin = (video.start_time or 0) / av.time_base
        limit = max(1, min(180, (128 << 20) // max(1, stream.cctx.width * stream.cctx.height * 4)))
        for stop in range(len(samples), 0, -limit):
            first = max(0, stop - limit)
            indices = {samples[i][0]: i for i in range(first, stop)}
            block = {}
            # A small preroll avoids skipping a keyframe due to millisecond rounding.
            target = int((origin + samples[first][0] / 1000 - 0.05) / stream.time_base)
            video.seek(max(stream.start_time or 0, target), stream=stream, backward=True)
            for frame in video.decode(video=0):
                if frame.time is None:
                    continue
                stamp = round((frame.time - origin) * 1000)
                if stamp > samples[stop - 1][0]:
                    break
                if stamp not in indices or stamp in block:
                    continue
                pixels = frame.to_ndarray(format="rgba" if gpu else "rgb24")
                rotation = frame.rotation % 360
                if rotation in (90, 180, 270):
                    pixels = cv2.rotate(pixels, {90: cv2.ROTATE_90_COUNTERCLOCKWISE,
                                                180: cv2.ROTATE_180, 270: cv2.ROTATE_90_CLOCKWISE}[rotation])
                block[stamp] = pixels
            for stamp in reversed(indices):
                if stamp in block:
                    yield indices[stamp], block.pop(stamp)


def image_for(pixels):
    return pixels if pixels.shape[2] == 4 else mp.Image(image_format=mp.ImageFormat.SRGB, data=pixels)


def crop_eyes(pixels, region, retry, landmarks, matrix, time):
    """Refit at native pixel resolution, retaining the full-frame camera transform."""
    h, w = pixels.shape[:2]
    center, size = region
    radius = round(size * 0.95)
    x, y = (round(v) for v in center)
    x0, y0 = max(0, x - radius), max(0, y - radius)
    crop = np.ascontiguousarray(pixels[y0:y + radius, x0:x + radius])
    ch, cw = crop.shape[:2]
    if min(cw, ch) < 64:
        return None
    result = retry.detect(image_for(crop))
    if not result.face_landmarks:
        return None
    points = result.face_landmarks[0]
    if hypot(points[1].x * cw + x0 - x, points[1].y * ch + y0 - y) > 0.15 * size:
        return None
    mapped = list(landmarks)
    if len(points) <= max(EYE_INDICES) or any(points[i] is None for i in EYE_INDICES):
        return None
    for i in EYE_INDICES:
        mapped[i] = SimpleNamespace(x=(points[i].x * cw + x0) / w, y=(points[i].y * ch + y0) / h,
                                    z=getattr(landmarks[i], "z", np.nan))
    obs, direction = measure_frame(time, mapped, matrix, w, h)
    if direction and obs.eyes and obs.eyes.eyes_used == 2:
        return mapped, obs, direction
    return None


def reconcile(forward, backward):
    """Only average compatible directions. A disagreement is not a new look."""
    if forward is None or backward is None:
        return (forward or backward), ("forward" if forward else "reverse" if backward else "missing")
    if hypot(forward[0] - backward[0], forward[1] - backward[1]) > 12:
        return None, "conflict"
    return tuple(round((x + y) / 2, 2) for x, y in zip(forward, backward)), "both"


def refine(path, samples, gaze, observations, indices, tracker, retry, gpu, progress, *, focus=None):
    with prepared(reverse_frames(path, samples, gpu)) as frames:
        return _reconcile_frames(frames, samples, gaze, observations, indices, tracker, retry, progress, focus)


def _reconcile_frames(frames, samples, gaze, observations, indices, tracker, retry, progress, focus=None):
    counts = dict(reverseFrames=0, cropChecks=0, cropFits=0, conflicts=0, reverseRecovered=0)
    subject = None
    last = None
    end = samples[-1][0]
    for i, rgb in frames:
        t = samples[i][0]
        if i % 15 == 0:
            progress(t, min(99, 55 + round(44 * (1 - i / len(samples)))))
        rgb = isolate(rgb, focus[0] if focus else None)
        result = tracker.detect_for_video(image_for(rgb), end - t)
        counts["reverseFrames"] += 1
        forward = observations[i]
        forward["passes"] = "forward" if len(gaze[i]) == 3 else "missing"
        if not result.face_landmarks or not result.facial_transformation_matrixes:
            continue
        if last is not None and last - t >= 500:
            subject = None
        points = result.face_landmarks[0]
        if focus and not within(focus[1], points[1].x, points[1].y):
            continue
        h, w = rgb.shape[:2]
        region = follow_subject(points, subject, w, h)
        if region is None or forward["reason"] == "subject_rejected":
            continue
        center, size = region
        anchor = samples[i][-2:] if len(samples[i]) > 1 else None
        if anchor and hypot(center[0] - anchor[0]*w, center[1] - anchor[1]*h) > size * 0.35:
            continue
        if not anchor:
            body = forward.get("body")
            if not body or hypot(center[0] - body["center_x"]*w, center[1] - body["center_y"]*h) > size:
                continue
        subject, last = region, t
        matrix = np.asarray(result.facial_transformation_matrixes[0])
        obs, direction = measure_frame(t, points, matrix, w, h)
        if not obs.head:
            continue
        old_head = forward.get("head")
        if old_head and abs(old_head["yaw_deg"] - obs.head.yaw_deg) > 25:
            forward["passes"] = "head_conflict"
            forward["expression"] = None
            forward.pop("_lips", None)
            continue
        original = tuple(gaze[i][1:]) or None
        cropped = False
        if (not original or not direction) and abs(obs.head.yaw_deg) < 40:
            counts["cropChecks"] += 1
            fit = crop_eyes(rgb, region, retry, points, matrix, t)
            if fit:
                points, obs, direction = fit
                counts["cropFits"] += 1
                cropped = True
        combined, source = reconcile(original, direction)
        if source == "conflict":
            counts["conflicts"] += 1
        if source == "reverse" or (not old_head and obs.head):
            observations[i] = {**asdict(obs), "body": forward.get("body"),
                               "tracking": {**forward.get("tracking", {}), "reverse_used": True}}
            observations[i]["_cloud"] = capture(points, matrix, w, h)
            observations[i]["_lips"] = lip_points(points)
            samples[i] = [t] + [v for k in indices for v in (round(points[k].x, 6), round(points[k].y, 6))]
            counts["reverseRecovered"] += int(source == "reverse")
        record = observations[i]
        # An eye-only crop never supplies mouth or cheek scores.
        combine_expressions(record, forward.get("expression"), expression_scores(result, "reverse"))
        record.update(passes=source, crop_fit=cropped, forward_direction=original,
                      backward_direction=direction, reverse_yaw=obs.head.yaw_deg)
        if source == "conflict":
            record["reason"] = "pass_conflict"
        gaze[i] = [t, *combined] if combined else [t]
    counts["reverseMissing"] = len(samples) - counts["reverseFrames"]
    return counts
