"""Recheck an occluded arm with local image motion on both sides of its extension."""

from bisect import bisect_left
from math import dist


def proposal(group, ends, setup, cues, target_at):
    """A sustained, shoulder-connected contour appears already extended."""
    from arm_motion import _candidate, toward_caregiver

    side, origin, length, direction = setup
    start = group[0]
    if ends[group[-1]] - start < 300:
        return None
    early = [t for t in group if t - start <= 200]
    if len(early) < 3:
        return None
    peak = max(early, key=lambda t: dist(cues[t][1:3], origin))
    tip = cues[peak][1:3]
    target = target_at(peak)
    if not (
        0.95 * length <= dist(origin, tip) <= 1.35 * length
        and (tip[0] - origin[0]) * direction > 0.5 * length
        and origin[1] - tip[1] >= 0.25 * length
        and toward_caregiver(origin, tip, length, target)
    ):
        return None
    return _candidate(
        side, start, ends[group[-1]], peak, origin, tip, length, target, "profile sweep"
    )


def _background_shift(first, last, axis):
    """Estimate common image translation from the periphery of the crop."""
    import cv2
    import numpy as np

    h, w = first.shape
    grid = np.array(
        [
            (u * w, v * h)
            for u in np.linspace(0.08, 0.92, 9)
            for v in np.linspace(0.08, 0.92, 9)
            if u < 0.2 or u > 0.8 or v < 0.2 or v > 0.8
        ],
        np.float32,
    )
    options = {"winSize": (15, 15), "maxLevel": 2}
    end, ok, _ = cv2.calcOpticalFlowPyrLK(first, last, grid, None, **options)
    start, back, _ = cv2.calcOpticalFlowPyrLK(last, first, end, None, **options)
    keep = ((ok & back).ravel() == 1) & (np.linalg.norm(start - grid, axis=1) < 2.0)
    if keep.sum() < 8:
        return None
    return np.median((end[keep] - grid[keep]) @ axis)


def _leg(frames, peak, times, points, length, axis, minimum):
    """Track current arm features to one side of the peak, rejecting drift and gaps."""
    import cv2
    import numpy as np

    active, initial = points, points
    prev = peak
    options = {"winSize": (15, 15), "maxLevel": 2}
    support = 0
    for t in times:
        if abs(t - prev) > 100 or abs(t - peak) > 600:
            break
        updates, ok, _ = cv2.calcOpticalFlowPyrLK(
            frames[prev], frames[t], active, None, **options
        )
        check, back, _ = cv2.calcOpticalFlowPyrLK(
            frames[t], frames[prev], updates, None, **options
        )
        keep = ((ok & back).ravel() == 1) & (
            np.linalg.norm(check - active, axis=1) < max(1.5, 0.02 * length)
        )
        if keep.sum() < 10:
            break
        active, initial = updates[keep], initial[keep]
        travel = (active - initial) @ axis
        movement = np.median(travel)
        drift = (
            _background_shift(frames[peak], frames[t], axis)
            if abs(t - peak) >= 100 and movement >= minimum * length
            else None
        )
        if drift is not None and movement - drift >= minimum * length:
            support += 1
            if support >= 2:
                return True
        else:
            support = 0
        prev = t
    return False


def confirmed(frames, peak, origin, tip, length, direction):
    """The same extended arm must rise into view and then draw back."""
    import numpy as np

    if peak not in frames:
        return False
    axis = np.subtract(tip, origin, dtype=np.float32)
    normal = np.array([-axis[1], axis[0]], dtype=np.float32)
    points = np.array(
        [
            origin + axis * u + normal * v
            for u in (0.5, 0.6, 0.7, 0.8, 0.9)
            for v in (-0.07, -0.035, 0, 0.035, 0.07)
        ],
        dtype=np.float32,
    )
    ts = sorted(frames)
    i = bisect_left(ts, peak)
    return _leg(
        frames, peak, reversed(ts[:i]), points, length, (0.0, 1.0), 0.10
    ) and _leg(frames, peak, ts[i + 1 :], points, length, (-direction, 0.0), 0.20)


def verify(path, events, setup, size, cues):
    """Decode only candidate windows for tracking, retaining at most 1.2 s of crops."""
    if not events:
        return
    import av
    import cv2
    import numpy as np

    from frame_pipeline import converted
    from infant_focus import contrast_filter

    _, origin, length, direction = setup
    w, h = size
    x0, x1 = sorted(
        [origin[0] + direction * 1.75 * length, origin[0] - direction * 0.65 * length]
    )
    left, top = max(0, round(x0)), max(0, round(origin[1] - 1.7 * length))
    r, b = min(w, round(x1)), min(h, round(origin[1] + 0.6 * length))
    offset = np.array([left, top])
    enhance = contrast_filter()
    queue = iter(events)
    event = next(queue)
    frames = {}

    def accept(ms):
        # The iterator advances the active event as the clip is decoded.
        return ms >= event["peakMs"] - 600

    def matched(candidate):
        peak = candidate["peakMs"]
        return confirmed(
            frames, peak, origin - offset, cues[peak][1:3] - offset, length, direction
        )

    with av.open(str(path)) as src:
        # Keep the first frame of the following window if the two overlap.
        for ms, rgb in converted(
            src, (src.start_time or 0) / av.time_base, False, accept
        ):
            while ms > event["peakMs"] + 600:
                if matched(event):
                    yield event
                event = next(queue, None)
                if not event:
                    return
                frames = {k: v for k, v in frames.items() if k >= event["peakMs"] - 600}
            if rgb is not None and ms >= event["peakMs"] - 600:
                if rgb.shape[:2] != (h, w):
                    return
                frames[ms] = cv2.cvtColor(
                    enhance(rgb[top:b, left:r]), cv2.COLOR_RGB2GRAY
                )
        if matched(event):
            yield event
        for event in queue:
            if matched(event):
                yield event
