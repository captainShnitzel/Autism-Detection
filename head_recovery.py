"""Recover large head turns when the primary face fit drops out."""

from contextlib import contextmanager
from statistics import median

import cv2
import mediapipe as mp
import numpy as np

from gaze_features import measure_frame
from observations import HeadObservation


@contextmanager
def recovery_models(model_path):

    vision = mp.tasks.vision

    pose_options = vision.PoseLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(
            model_asset_path=str(
                model_path.with_name("pose_landmarker_lite.task")
            )
        ),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=1,
    )

    face_options = vision.FaceLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(
            model_asset_path=str(model_path)
        ),
        running_mode=vision.RunningMode.IMAGE,
        min_face_detection_confidence=0.25,
        output_facial_transformation_matrixes=True,
    )

    with vision.PoseLandmarker.create_from_options(
        pose_options
    ) as pose:

        with vision.FaceLandmarker.create_from_options(
            face_options
        ) as retry:

            yield pose, retry


def head_center(poses):
    """Estimate head position using the nose and ears."""

    if len(poses) != 1:
        return None

    points = poses[0]

    x = sum(points[i].x for i in (0, 7, 8)) / 3
    y = sum(points[i].y for i in (0, 7, 8)) / 3

    if 0 <= x < 1 and 0 <= y < 1:
        return [round(x, 6), round(y, 6)]

    return None


def head_crop(rgb, poses, previous):
    """Extract a region surrounding the subject's head."""

    if len(poses) != 1:
        return None

    points = poses[0]
    height, width = rgb.shape[:2]

    xy = np.array([
        (p.x * width, p.y * height)
        for p in points
    ])

    center = xy[[0, 7, 8]].mean(axis=0)

    shoulders = np.linalg.norm(xy[11] - xy[12])

    if not np.isfinite(xy).all() or shoulders < 32:
        return None

    if not (
        0 <= center[0] < width
        and 0 <= center[1] < height
    ):
        return None

    if previous is not None:
        nose, size = previous

        if np.linalg.norm(center - nose) > 1.1 * size:
            return None

    transform = cv2.getRotationMatrix2D(
        tuple(center),
        0,
        128 / shoulders
    )

    transform[:, 2] += 128 - center

    return cv2.warpAffine(
        rgb,
        transform,
        (256, 256)
    )


def consensus(heads):
    """Reject inconsistent head orientation measurements."""

    if len(heads) < 2:
        return None

    yaws = [head.yaw_deg for head in heads]
    pitches = [head.pitch_deg for head in heads]

    if min(map(abs, yaws)) < 55:
        return None

    if max(yaws) - min(yaws) > 15:
        return None

    if max(pitches) - min(pitches) > 20:
        return None

    return HeadObservation(
        median(yaws),
        median(pitches),
        "profile_retry"
    )


def recover_head(crop, retry):
    """Retry face detection at multiple scales and orientations."""

    if crop is None:
        return None

    heads = []

    for scale in (1.0, 0.75, 1.25):

        if len(heads) >= 2:
            break

        transform = cv2.getRotationMatrix2D(
            (128, 128),
            0,
            scale
        )

        view = cv2.warpAffine(
            crop,
            transform,
            (256, 256)
        )

        for mirrored in (False, True):

            data = cv2.flip(view, 1) if mirrored else view

            image = mp.Image(
                image_format=mp.ImageFormat.SRGB,
                data=data
            )

            result = retry.detect(image)

            if (
                not result.facial_transformation_matrixes
                or not result.face_landmarks
            ):
                continue

            landmarks = result.face_landmarks[0]
            nose = landmarks[1]

            if np.hypot(
                nose.x - 0.5,
                nose.y - 0.5
            ) > 0.40 * scale:
                return None

            matrix = np.asarray(
                result.facial_transformation_matrixes[0]
            )

            observation, _ = measure_frame(
                0,
                landmarks,
                matrix,
                256,
                256
            )

            head = observation.head

            if head is None:
                continue

            if mirrored:
                head = HeadObservation(
                    -head.yaw_deg,
                    head.pitch_deg,
                    "mirrored"
                )

            heads.append(head)

    return consensus(heads)