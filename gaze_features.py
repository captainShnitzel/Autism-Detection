import math

import numpy as np

from observations import EyeObservation, FrameObservation, HeadObservation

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
    if size <= 0:
        return None
    if previous is not None:
        last_center, last_size = previous
        if not 0.5 * last_size <= size <= 2 * last_size:
            return None
        if np.linalg.norm(center - last_center) > 1.1 * last_size:
            return None
    return center, size


def eye_offset(landmarks, indices, width, height):
    left, right, upper, lower, iris = (
        image_point(landmarks, index, width, height) for index in indices
    )
    eye_axis = right - left
    eye_width = np.linalg.norm(eye_axis)
    if eye_width < 8 or not (0 <= iris[0] < width and 0 <= iris[1] < height):
        return None
    axis = eye_axis / eye_width
    down = np.array((-axis[1], axis[0]))
    opening = np.dot(lower - upper, down) / eye_width
    horizontal = np.dot(iris - (left + right) / 2, axis) / eye_width
    vertical = np.dot(iris - (upper + lower) / 2, down) / eye_width
    if opening < 0.10 or abs(horizontal) > 0.45 or abs(vertical) > opening * 0.65:
        return None
    return horizontal, vertical


def yaw_pitch(vector):
    x, y, z = vector
    return math.degrees(math.atan2(x, z)), math.degrees(math.atan2(y, math.hypot(x, z)))


def measure_eyes(landmarks, width, height):
    if len(landmarks) < 478:
        return None
    offsets = [eye_offset(landmarks, eye, width, height) for eye in EYES]
    visible = [offset for offset in offsets if offset is not None]
    if not visible:
        return None
    horizontal, vertical = np.mean(visible, axis=0)
    return EyeObservation(float(horizontal), float(vertical), len(visible))


def measure_frame(timestamp_ms, landmarks, matrix, width, height):
    eyes = measure_eyes(landmarks, width, height)
    if matrix is None or matrix.shape != (4, 4) or not np.isfinite(matrix).all():
        return FrameObservation(timestamp_ms, eyes=eyes), None

    rotation = matrix[:3, :3]
    camera_direction = -matrix[:3, 3]
    if camera_direction[2] <= 0 or rotation[2, 2] <= 0:
        return FrameObservation(timestamp_ms, eyes=eyes), None

    camera_yaw, camera_pitch = yaw_pitch(camera_direction)
    head_yaw, head_pitch = yaw_pitch(rotation[:, 2])
    head = HeadObservation(
        yaw_deg=round(head_yaw - camera_yaw, 2),
        pitch_deg=round(head_pitch - camera_pitch, 2),
        source="face_mesh",
    )
    observation = FrameObservation(timestamp_ms, eyes=eyes, head=head)
    if eyes is None or rotation[2, 2] < 0.28:
        return observation, None

    correction_x, correction_y = np.clip(
        (2.0 * eyes.horizontal_offset, -1.7 * eyes.vertical_offset), -0.45, 0.45
    )
    gaze_vector = rotation @ np.array((correction_x, correction_y, 1))
    yaw, pitch = yaw_pitch(gaze_vector)
    return observation, (round(yaw - camera_yaw, 2), round(pitch - camera_pitch, 2))
