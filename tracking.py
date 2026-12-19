"""A fresh, single-frame face fit and per-channel tracking diagnostics."""
import native_tasks
from contextlib import contextmanager

import numpy as np

from gaze_features import follow_subject, measure_head


@contextmanager
def full_frame_model(model_path, primary, use_gpu):
    """Keep the independent detector out of both VIDEO trackers' state."""
    if use_gpu:
        from gpu_backend import WebTask
        yield WebTask(primary.connection, 3)
        return

    import mediapipe as mp
    vision = mp.tasks.vision
    options = vision.FaceLandmarkerOptions(
        base_options=native_tasks.options(model_asset_path=str(model_path)),
        running_mode=vision.RunningMode.IMAGE,
        min_face_detection_confidence=0.5,
        output_face_blendshapes=True,
        output_facial_transformation_matrixes=True,
    )
    with vision.FaceLandmarker.create_from_options(options) as detector:
        yield detector


def redetect(detector, image, timestamp, subject, width, height, use_gpu):
    """Only restore landmarks near the recently tracked subject at a similar size."""
    if subject is None:
        return None, "no_anchor"
    # The WebGL worker already has this exact frame. The timestamp checks the
    # cached pixels, while the detector itself runs in stateless IMAGE mode.
    result = detector.detect_for_video(image, timestamp) if use_gpu else detector.detect(image)
    if not result.face_landmarks:
        return None, "no_face"
    if not result.facial_transformation_matrixes or measure_head(
        np.asarray(result.facial_transformation_matrixes[0])
    ) is None:
        return None, "invalid_transform"
    region = follow_subject(result.face_landmarks[0], subject, width, height)
    center, size = subject
    if (region is None or not 0.65 * size <= region[1] <= 1.5 * size or
            np.linalg.norm(region[0] - center) > 0.45 * size):
        return None, "subject_rejected"
    return result, "accepted"


def describe_tracking(record, row):
    """Describe sensor support after reverse reconciliation, independently of events."""
    tracking = record["tracking"]
    source = (record.get("head") or {}).get("source")
    if source == "face_mesh":
        head = ("reverse" if tracking.get("reverse_used") else
                "redetected" if tracking["full_frame"] == "accepted" else "measured")
    else:
        head = {"profile_retry": "crop", "pose_profile": "body", "temporal_3d": "inferred"}.get(
            source, "located" if record.get("body") and record.get("reason") != "crop_rejected" else "missing"
        )
    if record.get("passes") in ("conflict", "head_conflict") or record.get("reason") == "eyes_disagree":
        gaze = "conflict"
    elif len(row) == 3:
        gaze = "binocular" if (record.get("eyes") or {}).get("eyes_used") == 2 else "monocular"
    else:
        gaze = "unavailable"
    tracking.update(head=head, gaze=gaze)
    for side in ("right", "left"):
        tracking[side] = (record.get(side) or {}).get("status", "unavailable")
