import math

import numpy as np

from observations import EyeObservation, EyeSample, FrameObservation, HeadObservation

# Corners from image left to right, upper lid, lower lid, iris center.
EYES = ((33, 133, 159, 145, 468), (362, 263, 386, 374, 473))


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


def measure_eye(landmarks, indices, width, height):
    if len(landmarks) <= max(indices) or any(landmarks[i] is None for i in indices):
        return EyeSample("missing")
    left, right, upper, lower, iris = (
        image_point(landmarks, index, width, height) for index in indices
    )
    if not all(0 <= x < width and 0 <= y < height for x, y in (left, right, upper, lower, iris)):
        return EyeSample("off_frame")
    eye_axis = right - left
    eye_width = float(np.linalg.norm(eye_axis))
    pixels = round(eye_width, 2)
    if eye_width < MIN_WIDTH_PX:
        return EyeSample("small", pixels)
    axis = eye_axis / eye_width
    down = np.array((-axis[1], axis[0]))
    opening = float(np.dot(lower - upper, down) / eye_width)
    horizontal = float(np.dot(iris - (left + right) / 2, axis) / eye_width)
    vertical = float(np.dot(iris - (upper + lower) / 2, down) / eye_width)
    # A second vertical coordinate uses the eye corners. Eyelids themselves
    # can move with the iris and hide displacement in the lid-relative value.
    iris_y = float(np.dot(iris - left, down) / eye_width)
    status = "ok"
    if opening < MIN_APERTURE:
        status = "narrow"
    elif opening > 0.8 or abs(horizontal) > 0.45 or abs(vertical) > opening * 0.65:
        status = "geometry"
    return EyeSample(status, pixels, round(opening, 5), round(horizontal, 5),
                     round(vertical, 5), round(iris_y, 5))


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
    weights = [eye.width_px * min(eye.opening, 0.25) for eye in usable]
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
