"""Recover head orientation when the primary face fit drops out."""
import native_tasks

from contextlib import contextmanager
from statistics import median

import math

import cv2
import mediapipe as mp
import numpy as np

from gaze_features import measure_head
from observations import BodyObservation, HeadObservation


@contextmanager
def recovery_models(model_path):

    vision = mp.tasks.vision

    pose_options = vision.PoseLandmarkerOptions(
        base_options=native_tasks.options(
            model_asset_path=str(
                model_path.with_name("pose_landmarker_lite.task")
            )
        ),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=1,
    )

    face_options = vision.FaceLandmarkerOptions(
        base_options=native_tasks.options(
            model_asset_path=str(model_path)
        ),
        running_mode=vision.RunningMode.IMAGE,
        min_face_detection_confidence=0.25,
        output_facial_transformation_matrixes=True,
        output_face_blendshapes=True,
    )

    with vision.PoseLandmarker.create_from_options(
        pose_options
    ) as pose:

        with vision.FaceLandmarker.create_from_options(
            face_options
        ) as retry:

            yield pose, retry


def locate_body(poses, width, height):
    """Use a body track to propose a head location, never a gaze direction."""
    if len(poses) != 1 or len(poses[0]) < 13:
        return None
    points = [poses[0][i] for i in (0, 7, 8, 11, 12)]
    xy = np.array([(p.x * width, p.y * height) for p in points])
    if not np.isfinite(xy).all():
        return None
    center = xy[:3].mean(axis=0)
    if not (0 <= center[0] < width and 0 <= center[1] < height):
        return None
    across = xy[3] - xy[4]
    span = float(np.linalg.norm(across))
    visible = [getattr(p, "visibility", None) for p in points]
    quality = min(visible) if all(v is not None and np.isfinite(v) for v in visible) else None
    # Signed nose displacement in shoulder-width units, for review only.
    shift = float(np.dot(xy[0] - xy[1:3].mean(axis=0), across) / span**2) if span else None
    torso = None
    roll = None
    basis = "shoulders"
    if len(poses[0]) >= 25:
        hips = np.array([(p.x * width, p.y * height) for p in poses[0][23:25]])
        axis = hips.mean(axis=0) - xy[3:5].mean(axis=0)
        length = float(np.linalg.norm(axis))
        if np.isfinite(length) and length >= 64:
            torso = round(length, 2)
            roll = round(float(np.degrees(np.arctan2(-axis[0], axis[1]))), 2)
            # Overlapping shoulders collapse the original crop on a side roll.
            if span < 0.38 * length:
                basis = "torso"
    return BodyObservation(
        round(float(center[0] / width), 6), round(float(center[1] / height), 6),
        round(span, 2), round(float(quality), 4) if quality is not None else None,
        round(shift, 4) if shift is not None else None, torso, roll, basis,
    )


def head_crop(rgb, body, previous):
    if body is None:
        return None
    scale = body.shoulder_span_px
    if body.crop_basis == "torso" and body.torso_px is not None:
        scale = body.torso_px * 0.70
    if scale < 32:
        return None
    height, width = rgb.shape[:2]
    center = np.array([body.center_x * width, body.center_y * height])
    if previous is not None:
        nose, size = previous
        if np.linalg.norm(center - nose) > 1.1 * size:
            return None
    transform = cv2.getRotationMatrix2D(tuple(center), 0, 128 / scale)
    transform[:, 2] += 128 - center
    return cv2.warpAffine(rgb, transform, (256, 256))


def pose_profile(body, world_poses):
    """A coarse turn estimate when foreshortening collapses the shoulder span.

    Require a side-on torso, visible keypoints, strong depth separation of
    the ears and a nose pointing away from the camera in the same direction.
    The resulting angles are proxies from pose landmarks, not face-mesh fits.
    """
    if (body is None or body.crop_basis != "torso" or body.min_visibility is None
            or body.min_visibility < 0.8 or len(world_poses) != 1 or len(world_poses[0]) < 9):
        return None
    points = world_poses[0]
    nose, left, right = np.array([(points[i].x, points[i].y, points[i].z) for i in (0, 7, 8)])
    ear = left - right
    direction = nose - (left + right) / 2
    if not np.isfinite([ear, direction]).all() or min(np.linalg.norm(ear), np.linalg.norm(direction)) < 0.01:
        return None
    depth = math.degrees(math.atan2(ear[2], math.hypot(ear[0], ear[1])))
    x, y, z = direction
    yaw = math.degrees(math.atan2(x, -z))
    pitch = math.degrees(math.atan2(-y, math.hypot(x, z)))
    if abs(depth) < 55 or abs(yaw) < 55 or depth * yaw <= 0 or abs(x) < 0.1 * np.linalg.norm(direction):
        return None
    return HeadObservation(round(yaw, 2), round(pitch, 2), "pose_profile")


def consensus(heads):
    """Estimate orientation independently of the threshold for an away event."""
    return _consensus(heads)[0]


def _consensus(heads):
    if not heads:
        return None, "no_face"
    if len(heads) == 1:
        return None, "single_view"

    yaws = [head.yaw_deg for head in heads]
    pitches = [head.pitch_deg for head in heads]

    if not all(math.isfinite(v) for v in yaws + pitches):
        return None, "invalid_transform"
    if max(yaws) - min(yaws) > 15:
        return None, "yaw_spread"
    if max(pitches) - min(pitches) > 20:
        return None, "pitch_spread"

    return HeadObservation(
        median(yaws),
        median(pitches),
        "profile_retry",
        median(h.roll_deg for h in heads) if all(h.roll_deg is not None for h in heads) else None,
    ), "consistent"


def recover_head(crop, retry, diagnostic=None, *, accepted_views=None):
    """Retry crops and report why individual views or the whole fit failed."""
    heads = []
    views = []
    counts = dict(attempts=0, no_face=0, off_center=0, invalid_transform=0)
    scales = (1.0, 0.75, 1.25) if crop is not None else ()

    for scale in scales:
        # Keep every in-bounds estimate from the same scale together. Never
        # search for a favorable pair after two usable views have disagreed.
        if len(heads) >= 2:
            break

        transform = cv2.getRotationMatrix2D(
            (128, 128),
            0,
            scale
        )

        view = crop if scale == 1.0 else cv2.warpAffine(crop, transform, (256, 256))

        # In the browser both detections use a single crop upload.
        if view.shape[2] == 4 and callable(getattr(type(retry), "detect_pair", None)):
            results = retry.detect_pair(view)
        else:
            results = []
            for data in (view, cv2.flip(view, 1)):
                image = data if data.shape[2] == 4 else mp.Image(
                    image_format=mp.ImageFormat.SRGB, data=data)
                results.append(retry.detect(image))
        for mirrored, result in zip((False, True), results, strict=True):
            counts["attempts"] += 1

            if not result.face_landmarks or len(result.face_landmarks[0]) < 2:
                counts["no_face"] += 1
                continue

            nose = result.face_landmarks[0][1]
            offset = math.hypot(nose.x - 0.5, nose.y - 0.5) if nose is not None else math.inf
            if not math.isfinite(offset) or offset > 0.40 * scale:
                counts["off_center"] += 1
                continue

            matrices = result.facial_transformation_matrixes
            head = measure_head(np.asarray(matrices[0])) if matrices else None

            if head is None:
                counts["invalid_transform"] += 1
                continue

            if mirrored:
                head = HeadObservation(
                    -head.yaw_deg,
                    head.pitch_deg,
                    "mirrored",
                    -head.roll_deg if head.roll_deg is not None else None,
                )

            heads.append(head)
            views.append((scale, mirrored, result))

    estimate, reason = _consensus(heads)
    if crop is None:
        reason = "no_crop"
    elif not heads:
        if counts["invalid_transform"]:
            reason = "invalid_transform"
        elif counts["off_center"]:
            reason = "off_center"
    if diagnostic is not None:
        diagnostic.update(
            counts, status="accepted" if estimate else "rejected", reason=reason,
            usable=len(heads), yaws=[h.yaw_deg for h in heads],
            pitches=[h.pitch_deg for h in heads],
        )
    if estimate is not None and accepted_views is not None:
        accepted_views.extend(views)
    return estimate
