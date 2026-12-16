"""Recover a small face from accepted body-localized views, after full-frame fitting."""
from dataclasses import asdict
from math import hypot, isfinite

import numpy as np

from expressions import expression_scores, lip_points
from gaze_features import measure_frame


def crop_span(body):
    return body.torso_px * .7 if body.crop_basis == "torso" and body.torso_px else body.shoulder_span_px


def crop_lip_points(views, body, width, height):
    """Invert both crop transforms for the same unmirrored view as the eye dots."""
    for scale, mirrored, result in views:
        if not mirrored:
            side = 2 * crop_span(body) / scale
            return lip_points(result.face_landmarks[0], (body.center_x, body.center_y),
                              (side / width, side / height))
    return None


def paired_mouth(views, body, width, height):
    """Use only already accepted, agreeing crops when binocular gaze failed."""
    if not body or not .65 <= (body.min_visibility or 0) <= 1:
        return None
    span = crop_span(body)
    center = np.array([body.center_x * width, body.center_y * height])
    candidates = []
    for flip in (False, True):
        item = next(((s, r) for s, mirrored, r in views if mirrored == flip), None)
        if item is None:
            return None
        scale, result = item
        scores = expression_scores(result, "crop_mouth")
        points = result.face_landmarks[0]
        if not scores or "smileLeft" not in scores or len(points) < 478:
            return None
        # Invert the crop at original resolution. Compare the same anatomical
        # corners on both sides, including across different crop scales.
        indices = (1, 291, 61, 13, 14, 263, 33) if flip else (1, 61, 291, 13, 14, 33, 263)
        if any(points[i] is None for i in indices):
            return None
        xy = np.array([(points[i].x, points[i].y) for i in indices], dtype=float)
        if not np.isfinite(xy).all() or (xy < 0).any() or (xy >= 1).any():
            return None
        if flip:
            xy[:, 0] = 1 - xy[:, 0]
        xy = center + (xy - .5) * (2 * span / scale)
        if (not np.isfinite(xy).all() or (xy < 0).any() or (xy >= (width, height)).any()
                or np.linalg.norm(xy[1] - xy[2]) < 12):
            return None
        candidates.append((xy, scores))
    (a, normal), (b, mirrored) = candidates
    face_width = min(np.linalg.norm(p[5] - p[6]) for p in (a, b))
    if face_width < 24 or np.linalg.norm(a - b, axis=1).max() > .1 * face_width:
        return None
    mouth = {"source": "crop_mouth"}
    for side, opposite in (("smileLeft", "smileRight"), ("smileRight", "smileLeft")):
        if abs(normal[side] - mirrored[opposite]) > .35:
            return None
        mouth[side] = round((normal[side] + mirrored[opposite]) / 2, 6)
    return mouth


def paired_view(views, body, width, height, indices):
    """The two views share pixels. Their agreement is a consistency check only."""
    if not body or (body.min_visibility or 0) < .65:
        return None
    normal = next(((s, r) for s, flip, r in views if not flip), None)
    mirror = next(((s, r) for s, flip, r in views if flip), None)
    if normal is None or mirror is None:
        return None
    span = crop_span(body)
    signals = []
    for scale, result in (normal, mirror):
        pts = result.face_landmarks[0]
        if len(pts) < 478:
            return None
        factor = span / (128 * scale)
        matrix = np.asarray(result.facial_transformation_matrixes[0])
        obs, direction = measure_frame(0, pts, matrix, 256, 256)
        if not direction or not obs.eyes or obs.eyes.eyes_used != 2:
            return None
        if any(eye.width_px * factor < 8 or eye.opening < .14 or eye.lid_error > .035
               for eye in (obs.left, obs.right)):
            return None
        signals.append((obs, direction, factor, expression_scores(result, "crop_pair")))
    (obs, a, factor, exp), (_, b, _, mirrored) = signals
    if hypot(a[0]+b[0], a[1]-b[1]) > 10:
        return None
    # The inverse of head_crop and the zoom around (128, 128).
    pts = normal[1].face_landmarks[0]
    coords = [round(center + (p-.5)*256*factor/size, 6)
              for i in indices for center, p, size in
              ((body.center_x, pts[i].x, width), (body.center_y, pts[i].y, height))]
    if not all(isfinite(v) and 0 <= v <= 1 for v in coords):
        return None
    # Compare each anatomical pair across the two views independently.
    # A disputed mouth fit must not suppress a clean blink measurement.
    accepted = {}
    if exp and mirrored:
        for channel in ("smile", "cheek", "blink"):
            left, right = channel + "Left", channel + "Right"
            if left not in exp or left not in mirrored:
                continue
            if max(abs(exp[left]-mirrored[right]), abs(exp[right]-mirrored[left])) <= .35:
                accepted[left] = round((exp[left]+mirrored[right])/2, 6)
                accepted[right] = round((exp[right]+mirrored[left])/2, 6)
    exp = {**accepted, "source":"crop_pair"} if accepted else None
    eyes = {k: asdict(getattr(obs,k)) for k in ("left","right","eyes")}
    for side in ("left","right"):
        eyes[side]["width_px"] = round(eyes[side]["width_px"] * factor, 2)
    return dict(**eyes, expression=exp, coordinates=coords, direction=[
        round((a[0]-b[0])/2,2), round((a[1]+b[1])/2,2)])


def apply_crop_evidence(observations, gaze, samples):
    """Never mix a crop camera with the 3D camera fit or replace an accepted full view."""
    count = 0
    for o, row, points in zip(observations, gaze, samples):
        signal = o.pop("_paired", None)
        mouth = o.pop("_crop_mouth", None)
        lips = o.pop("_crop_lips", None)
        if not signal and not mouth:
            continue
        if (len(row) != 1 or len(points) != 1 or
                o.get("passes") not in (None, "missing") or o["reason"] != "profile_consensus" or
                (o.get("head") or {}).get("source") != "profile_retry" or
                o.get("tracking", {}).get("crop", {}).get("status") != "accepted"):
            continue
        if o.get("reverse_yaw") is not None and abs(o["reverse_yaw"] - o["head"]["yaw_deg"]) > 12:
            continue
        if not signal:
            if mouth and not o.get("expression"):
                o["expression"] = mouth
                o["_lips"] = lips
            continue
        o["_lips"] = lips
        row.extend(signal["direction"])
        points.extend(signal["coordinates"])
        for key in ("eyes", "left", "right"):
            o[key] = signal[key]
        o["expression"] = o.get("expression") or signal["expression"]
        o.update(passes="crop_pair", reason="crop_binocular")
        o["tracking"]["paired_crop"] = True
        count += 1
    return count
