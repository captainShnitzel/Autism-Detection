"""Review-only 3D orientation between nearby, independently measured poses."""
import math

import cv2
import numpy as np

from angular_filter import axes
from gaze_features import yaw_pitch
from mesh3d import rotation


MAX_INTERVAL_MS = 150  # Between both observed anchors, including the leading frame.
MAX_DELTA_DEG = 15
MAX_RATE_DPS = 250


def _profile_rotation(head):
    # Profile retries store forward angles and the projected angle of the x-axis.
    # Recover that axis in 3D by enforcing orthogonality to the forward vector.
    values = [head.get(k) for k in ("yaw_deg", "pitch_deg", "roll_deg")]
    if None in values or not np.isfinite(values).all():
        return None
    yaw, pitch, roll = np.deg2rad(values)
    z = axes(yaw, pitch)[:, 2]
    if z[2] < .1:
        return None
    x = np.array([np.cos(roll), np.sin(roll), 0.])
    x[2] = -(z @ x) / z[2]
    x /= np.linalg.norm(x)
    return np.column_stack((x, np.cross(z, x), z))


def _orientation(obs, source):
    if source == "profile_retry":
        return _profile_rotation(obs["head"])
    model = obs.get(source) or {}
    r = np.asarray(model.get("rotation"), dtype=float)
    if (r.shape != (3, 3) or not np.isfinite(r).all() or r[2, 2] <= 0 or
            np.linalg.det(r) < .999 or not np.allclose(r.T @ r, np.eye(3), atol=.001)):
        return None
    return rotation(r)  # Remove rounding error in the serialized matrix.


def _consistent_position(rows, samples, dimensions, profile):
    # Body centers are averaged nose/ears, not nose tips. Compare like points
    # tightly and allow an offset when projecting a face nose onto a body track.
    bodies = [o.get("body") or {} for o in (rows if profile else rows[1:-1])]
    scales = []
    centers = []
    for b in bodies:
        span = b.get("shoulder_span_px")
        if b.get("crop_basis") == "torso":
            span = (b.get("torso_px") or 0) * .7
        center = np.array([b.get("center_x"), b.get("center_y")], dtype=float)
        if not (span and 32 <= span <= max(dimensions) and
                (b.get("min_visibility") or 0) >= .8 and np.all((0 <= center) & (center < 1))):
            return False
        scales.append(span)
        centers.append(center * dimensions)
    scale = min(scales)
    if max(scales) > 1.3 * scale:
        return False
    if profile:
        return all(np.linalg.norm(c - centers[0]) <= .25 * scale for c in centers[1:])

    # The last two sample coordinates are the normalized nose tip.
    if len(samples[0]) < 3 or len(samples[-1]) < 3:
        return False
    noses = np.array([samples[0][-2:], samples[-1][-2:]])
    if not np.all((0 <= noses) & (noses < 1)):
        return False
    first, last = noses * dimensions
    return (np.linalg.norm(first - last) <= .5 * scale and
            all(max(np.linalg.norm(c - first), np.linalg.norm(c - last)) <= .9 * scale
                for c in centers))


def _compatible_retry(o, yaw, pitch):
    # A single crop cannot supply a measured pose, but it can contradict a
    # proposed interpolation. Use the same spread limits as the crop stage.
    crop = (o.get("tracking") or {}).get("crop") or {}
    if crop.get("off_center") or crop.get("reason") in (
            "off_center", "no_crop", "invalid_transform", "yaw_spread", "pitch_spread"):
        return False
    return (all(abs(v - yaw) <= 15 for v in crop.get("yaws", ())) and
            all(abs(v - pitch) <= 20 for v in crop.get("pitches", ())))


def _fill(rows, samples, dimensions):
    first, last = rows[0], rows[-1]
    start, stop = first["timestamp_ms"], last["timestamp_ms"]
    interval = stop - start
    if not 0 < interval <= MAX_INTERVAL_MS:
        return 0
    source = first["head"].get("source")
    if source != last["head"].get("source") or source not in ("face_mesh", "profile_retry"):
        return 0
    previous = start - 1
    for o, sample in zip(rows, samples):
        t = o["timestamp_ms"]
        full_frame = (o.get("tracking") or {}).get("full_frame")
        # A sustained profile may have no recent full-frame anchor. The two
        # measured crop poses and their own body tracks are required instead.
        if (t <= previous or not sample or sample[0] != t or full_frame == "subject_rejected" or
                (full_frame == "no_anchor" and source == "face_mesh") or
                o.get("passes") in ("conflict", "head_conflict") or
                o.get("reason") in ("pass_conflict", "head_conflict", "subject_rejected",
                                    "invalid_transform", "crop_rejected")):
            return 0
        previous = t
    if not _consistent_position(rows, samples, dimensions, source == "profile_retry"):
        return 0
    if source == "face_mesh":
        source = "fitted" if first.get("fitted") and last.get("fitted") else "mesh"
    a, b = _orientation(first, source), _orientation(last, source)
    if a is None or b is None:
        return 0
    # Follow the short arc on SO(3) in presentation time, including across roll wrap.
    delta = cv2.Rodrigues(a.T @ b)[0]
    angle = math.degrees(np.linalg.norm(delta))
    if angle > min(MAX_DELTA_DEG, MAX_RATE_DPS * interval / 1000):
        return 0
    proposed = []
    for o in rows[1:-1]:
        fraction = (o["timestamp_ms"] - start) / interval
        pose = a @ cv2.Rodrigues(delta * fraction)[0]
        yaw, pitch = yaw_pitch(pose[:, 2])
        roll = math.degrees(math.atan2(pose[1, 0], pose[0, 0]))
        if not _compatible_retry(o, yaw, pitch):
            return 0
        proposed.append((o, yaw, pitch, roll, pose))
    for o, yaw, pitch, roll, pose in proposed:
        o["head"] = dict(source="temporal_3d", yaw_deg=round(yaw, 2),
                         pitch_deg=round(pitch, 2), roll_deg=round(roll, 2))
        o["temporal"] = dict(before_ms=start, after_ms=stop, anchor_source=source,
                             rotation=pose.round(5).tolist(), angle_deg=round(angle, 2))
    return len(rows) - 2


def recover_temporal(observations, samples, width, height):
    """Annotate only bounded gaps after all measurement and fitting stages."""
    if len(samples) != len(observations):
        raise ValueError("Samples and observations must be aligned")
    count = 0
    previous = None
    for i, obs in enumerate(observations):
        if not obs.get("head"):
            continue
        if previous is not None and i > previous + 1:
            count += _fill(observations[previous:i+1], samples[previous:i+1], (width, height))
        previous = i
    return count
