import math

import numpy as np

from observations import EyeObservation, EyeSample, FrameObservation, HeadObservation

# Overlay anchors remain compact. Each measurement also uses the full contours.
# Lid points run from the image-left corner toward image-right.
CONTOURS = {
    468: ((246, 161, 160, 159, 158, 157, 173), (7, 163, 144, 145, 153, 154, 155)),
    473: ((398, 384, 385, 386, 387, 388, 466), (382, 381, 380, 374, 373, 390, 249)),
}
EYES = ((33, 133, 159, 145, 468), (362, 263, 386, 374, 473))


EYE_INDICES = frozenset(i for eye in EYES for i in eye).union(
    range(468, 478), (i for pair in CONTOURS.values() for lid in pair for i in lid))


def image_point(landmarks, index, width, height):
    point = landmarks[index]
    return np.array((point.x * width, point.y * height))


def follow_subject(landmarks, previous, width, height):
    """Reject a face that jumps too far from the primary subject track."""
    center = image_point(landmarks, 1, width, height)
    size = np.linalg.norm(image_point(landmarks, 10, width, height)
                          - image_point(landmarks, 152, width, height))
    if not np.isfinite(center).all() or not math.isfinite(size) or size <= 0:
        return None
    if previous is not None:
        last_center, last_size = previous
        if not 0.5 * last_size <= size <= 2 * last_size:
            return None
        if np.linalg.norm(center - last_center) > 1.1 * last_size:
            return None
    return center, size


# Geometric screening heuristics, not calibrated probabilities.
MIN_WIDTH_PX = 8
MIN_APERTURE = 0.10
MAX_DISPARITY = 0.22  # fraction of eye width
MAX_VERTICAL_DISPARITY = 0.12


def fit_lid(points, x):
    """Fit a quadratic in eye-width units, rejecting one isolated bad point."""
    u, v = points.T
    if np.ptp(u) < 0.4:
        return None
    design = np.column_stack((u*u, u, np.ones_like(u)))
    fit, _, rank, _ = np.linalg.lstsq(design, v, rcond=None)
    if rank < 3:
        return None
    errors = np.abs(design @ fit - v)
    if errors.max() > 0.04:
        keep = np.arange(len(u)) != errors.argmax()
        fit, _, rank, _ = np.linalg.lstsq(design[keep], v[keep], rcond=None)
        if rank < 3:
            return None
        errors = np.abs(design[keep] @ fit - v[keep])
    return float(np.polyval(fit, x)), float(np.sqrt(np.mean(errors**2)))


def measure_eye(landmarks, indices, width, height):
    left, right, _, _, center = indices
    upper, lower = CONTOURS[center]
    ids = (left, right, center, *range(center+1, center+5), *upper, *lower)
    if len(landmarks) <= max(ids) or any(landmarks[i] is None for i in ids):
        return EyeSample("missing")
    xy = np.array([(landmarks[i].x * width, landmarks[i].y * height) for i in ids])
    if not np.isfinite(xy).all() or (xy < 0).any() or (xy >= (width, height)).any():
        return EyeSample("off_frame")
    axis = xy[1] - xy[0]
    eye_width = float(np.linalg.norm(axis))
    pixels = round(eye_width, 2)
    if eye_width < MIN_WIDTH_PX:
        return EyeSample("small", pixels)
    # Remove roll and magnification before measuring iris and eyelid geometry.
    basis = np.array([[axis[0], -axis[1]], [axis[1], axis[0]]])
    local = (xy - xy[0]) @ basis / eye_width**2
    rim = local[3:7]
    mids = (rim[:2] + rim[2:]) / 2
    centers = np.vstack((local[2], mids))
    iris = np.median(centers, axis=0)
    error = float(np.linalg.norm(centers - iris, axis=1).max())
    diameters = np.linalg.norm(rim[:2] - rim[2:], axis=1)
    diameter = float(diameters.mean())
    if error > 0.09 or not 0.12 <= diameter <= 0.85 or diameters.min() < 0.45*diameters.max():
        return EyeSample("geometry", pixels, iris_diameter=round(diameter,5), center_error=round(error,5))
    top = fit_lid(local[7:14], iris[0])
    bottom = fit_lid(local[14:], iris[0])
    if top is None or bottom is None:
        return EyeSample("geometry", pixels)
    lid_error = max(top[1], bottom[1])
    opening = bottom[0] - top[0]
    horizontal = float(iris[0]) - 0.5
    iris_y = float(iris[1])
    vertical = iris_y - (top[0]+bottom[0])/2
    status = "ok"
    if lid_error > 0.045 or opening > 0.8 or abs(horizontal) > 0.45:
        status = "geometry"
    elif opening < MIN_APERTURE:
        status = "narrow"
    elif abs(vertical) > opening * 0.65:
        status = "geometry"
    return EyeSample(status, pixels, round(opening,5), round(horizontal,5),
                     round(vertical,5), round(iris_y,5), round(diameter,5),
                     round(error,5), round(lid_error,5))


def fuse_eyes(right, left):
    usable = [eye for eye in (right, left) if eye.status == "ok"]
    if not usable:
        return None, "eyes_unusable"
    if len(usable) == 2 and (
        abs(right.horizontal - left.horizontal) > MAX_DISPARITY
        or abs(right.vertical - left.vertical) > MAX_VERTICAL_DISPARITY
    ):
        return None, "eyes_disagree"
    # Favor the less foreshortened eye. Cap the aperture term for wide eyes.
    weights = [eye.width_px * min(eye.opening, 0.25) /
               (1 + 10 * (eye.center_error or 0) + 10 * (eye.lid_error or 0))
               for eye in usable]
    total = sum(weights)
    x = sum(eye.horizontal * w for eye, w in zip(usable, weights)) / total
    y = sum(eye.vertical * w for eye, w in zip(usable, weights)) / total
    return EyeObservation(round(x, 6), round(y, 6), len(usable)), (
        "binocular" if len(usable) == 2 else "monocular"
    )


def yaw_pitch(vector):
    x, y, z = vector
    return math.degrees(math.atan2(x, z)), math.degrees(math.atan2(y, math.hypot(x, z)))


def measure_head(matrix):
    if matrix is None or matrix.shape != (4, 4) or not np.isfinite(matrix).all():
        return None
    rotation = matrix[:3, :3]
    camera_direction = -matrix[:3, 3]
    if camera_direction[2] <= 0 or rotation[2, 2] <= 0:
        return None
    camera_yaw, camera_pitch = yaw_pitch(camera_direction)
    head_yaw, head_pitch = yaw_pitch(rotation[:, 2])
    return HeadObservation(
        yaw_deg=round(head_yaw - camera_yaw, 2),
        pitch_deg=round(head_pitch - camera_pitch, 2),
        source="face_mesh",
        roll_deg=round(math.degrees(math.atan2(rotation[1, 0], rotation[0, 0])), 2),
    )


def measure_frame(timestamp_ms, landmarks, matrix, width, height):
    right, left = (measure_eye(landmarks, eye, width, height) for eye in EYES)
    eyes, reason = fuse_eyes(right, left)
    head = measure_head(matrix)
    if head is None:
        reason = "invalid_transform"
    elif matrix[2, 2] < 0.28:
        reason = "steep_pose"
    observation = FrameObservation(timestamp_ms, eyes, head, right, left, reason=reason)
    if head is None or eyes is None or reason == "steep_pose":
        return observation, None
    correction_x, correction_y = np.clip(
        (2.0 * eyes.horizontal_offset, -1.7 * eyes.vertical_offset), -0.45, 0.45
    )
    gaze_vector = matrix[:3, :3] @ np.array((correction_x, correction_y, 1))
    yaw, pitch = yaw_pitch(gaze_vector)
    camera_yaw, camera_pitch = yaw_pitch(-matrix[:3, 3])
    return observation, (round(yaw - camera_yaw, 2), round(pitch - camera_pitch, 2))
