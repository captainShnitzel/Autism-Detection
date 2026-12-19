"""Local PyAFAR and gaze worker. No video or label data is sent to a model service."""

from __future__ import annotations

import argparse
import json
import os
from contextlib import nullcontext
from pathlib import Path

from frame_pipeline import thread_budget, cadence, converted
from scene_models import (
    ASSETS,
    FULL,
    FaceSearch,
    IndependentModels,
    InfantActions,
    SceneGaze,
    expand,
    overlap,
    region,
)

STEP_MS = 200


def configuration(mode, infant, caregiver, backend):
    if mode not in ("visible", "camera") or backend not in ("pyafar", "pyafar-box"):
        raise ValueError("Select the camera setup and an infant model.")
    if mode == "camera":
        return FULL, None
    baby, adult = region(infant), region(caregiver)
    if overlap(baby, adult) > 0:
        raise ValueError("Use separate search regions for the infant and caregiver.")
    return baby, adult


def mesh_tracker():
    import mediapipe as mp

    opts = mp.tasks.vision.FaceLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(
            model_asset_path=str(ASSETS.parent / "face_landmarker.task")
        ),
        running_mode=mp.tasks.vision.RunningMode.VIDEO,
        num_faces=2,
    )
    return mp.tasks.vision.FaceLandmarker.create_from_options(opts)


def mesh_evidence(ms, rgb, area, mesh, actions, infant, *, strict=False):
    import mediapipe as mp
    import numpy as np

    h, w = rgb.shape[:2]
    x, y, right, bottom = (np.array(area) * [w, h, w, h]).round().astype(int)
    crop = np.ascontiguousarray(rgb[y:bottom, x:right])
    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=crop)
    faces = mesh.detect_for_video(image, ms).face_landmarks
    if len(faces) > 1:
        return None, 'conflict' if strict else None
    if not infant:
        return None, None
    if not faces:
        return box_evidence(rgb, actions, infant)
    # A second person or stale mesh must not supply the infant expression.
    nose = faces[0][1]
    nx, ny = (x + nose.x * (right - x)) / w, (y + nose.y * (bottom - y)) / h
    l, t, r, b = expand(infant["face"])
    if not (l <= nx <= r and t <= ny <= b):
        return None, 'conflict' if strict else None
    scores = actions.mesh_actions(crop, faces[0])
    if scores is not None:
        return scores, "mesh"
    return box_evidence(rgb, actions, infant)


def box_evidence(rgb, actions, infant):
    # Fallback registration is one measurement, never a second vote.
    scores = actions.predict(rgb, infant) if infant else None
    return (scores, "box") if scores is not None else (None, None)


def focused_actions(ms, rgb, baby, finder, actions, mesh, retry):
    """The first usable reading wins. A conflict must never trigger a different identity."""
    from arm_selection import within
    h, w = rgb.shape[:2]
    x, y, r, b = (round(v*n) for v,n in zip(baby, (w,h,w,h)))
    if min(r-x, b-y) < 12:
        return None, None, None, False
    first = None
    for enhanced in (False, True):
        if enhanced:
            if not retry:
                break
            apply, model = retry
            image = rgb.copy()
            image[y:b,x:r] = apply(rgb[y:b,x:r])
        else:
            image, model = rgb, mesh
        face = finder.find(image, baby, (45, 90, -45, -90))
        if finder.ambiguous:
            return None, None, None, False
        if face:
            left, top, right, bottom = face["face"]
            if not within(baby, (left+right)/2, (top+bottom)/2):
                return None, None, None, False
            if first and overlap(first["face"], face["face"]) <= 0:
                return None, None, None, False
        if not enhanced:
            first = face
        scores, source = (mesh_evidence(ms, image, baby, model, actions, face, strict=True)
                          if model is not None else box_evidence(image, actions, face))
        if source == "conflict":
            return None, None, None, False
        if scores is not None:
            return first or face, scores, source, enhanced
    return first, None, None, False


def measure(ms, rgb, baby, adult, finder, actions, gaze, mesh, extra, *, retry=None):
    enhanced = False
    if retry is not None:
        infant, scores, source, enhanced = focused_actions(ms, rgb, baby, finder, actions, mesh, retry)
    else:
        infant = finder.find(rgb, baby, (-55, 55, -90, 90) if adult else ())
        scores, source = (mesh_evidence(ms, rgb, baby, mesh, actions, infant)
                          if mesh is not None else box_evidence(rgb, actions, infant))
    caregiver = finder.find(rgb, adult, (35, -35)) if adult else None
    if infant and caregiver and overlap(infant["face"], caregiver["face"]) > 0:
        infant = caregiver = scores = source = None
        enhanced = False
    # No face target in a side view means unknown, even if the child is easy to see.
    target = None
    if gaze is not None and infant and (not adult or caregiver):
        target = gaze.predict(rgb, expand(infant["face"]))
    mobile, libre = extra.predict(rgb, infant) if extra else (None, None)
    return {
        "time": ms,
        "mobile": mobile,
        "libre": libre,
        "aspect": rgb.shape[1] / rgb.shape[0],
        "infant": infant["face"] if infant else None,
        "caregiver": caregiver["face"] if caregiver else None,
        "target": target,
        "actions": scores, "source": source,
        **({"enhanced": True} if enhanced else {}),
    }


def analyze(path, mode, infant=None, caregiver=None, backend="pyafar", progress=None, *, expressions_only=False, camera_target=False):
    import av
    import cv2
    cv2.setNumThreads(1)
    baby, adult = configuration(mode, infant, caregiver, backend)
    from infant_focus import companion, contrast_filter
    from arm_selection import automatic_regions
    focus = automatic_regions(path, ASSETS.parent / "pose_landmarker_lite.task") if mode == "camera" else None
    if focus:
        body, baby = focus
        if not camera_target:
            adult = companion(body, baby)
            if adult:
                mode = "visible"
    actions = InfantActions()
    finder = FaceSearch()
    extra = gaze = batches = None
    if not expressions_only:
        import torch
        from gaze_batches import Batches

        torch.set_num_threads(thread_budget(min(6, os.cpu_count() or 1)))
        extra = IndependentModels()
        gaze = SceneGaze("cpu" if os.environ.get("GAZE_DEVICE", "").lower() == "cpu" else "auto")
        batches = Batches(gaze)
    samples = []
    frames = 0
    with (
        av.open(str(path)) as src,
        mesh_tracker() if backend == "pyafar" else nullcontext() as mesh,
        mesh_tracker() if mesh is not None and (focus or adult) else nullcontext() as retry_mesh,
    ):
        retry = (contrast_filter(), retry_mesh) if focus or adult else None
        src.streams.video[0].cctx.thread_count = thread_budget(2)
        duration = round((src.duration or 0) * 1000 / av.time_base)
        for ms, rgb in converted(src, (src.start_time or 0) / av.time_base, False, cadence(STEP_MS, grace=1)):
            frames += 1
            if rgb is None:
                continue
            row = measure(ms, rgb, baby, adult, finder, actions, None, mesh, extra, retry=retry)
            samples.append(row)
            if batches and row["infant"] and (not adult or row["caregiver"]):
                batches.add(row, rgb, expand(row["infant"]))
            if progress and len(samples) % 5 == 1:
                progress(ms, duration)
    if batches:
        batches.flush()
    if not samples:
        raise ValueError("No frames decoded.")
    from inference_runtime import yunet_targets
    ort_models = (dict(mobile=extra.direction, libreEncoder=extra.encoder, libreAU=extra.presence)
                  if extra else {})
    return {
        "inference": {key: model.report() for key,model in ort_models.items()},
        "yunet": {"backend":"OpenCV CPU", "cudaTargets":yunet_targets()},
        "mode": mode,
        "autoFocus": bool(focus), "cameraTarget": camera_target,
        "enhancedSamples": sum(bool(s.get("enhanced")) for s in samples),
        "infantRegion": baby,
        "caregiverRegion": adult,
        "backend": backend,
        "stepMs": STEP_MS,
        "device": gaze.device if gaze else "cpu",
        "gazeBatches": batches.stats if batches else None,
        "expressionsOnly": expressions_only,
        "actionSources": {key: sum(s["source"] == key for s in samples) for key in ("mesh", "box")},
        "samples": samples,
        "frames": frames,
        "durationMs": duration,
    }


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("video", type=Path)
    cli.add_argument("--mode", choices=["camera", "visible"], required=True)
    cli.add_argument("--infant", type=float, nargs=4)
    cli.add_argument("--caregiver", type=float, nargs=4)
    cli.add_argument("--backend", choices=["pyafar", "pyafar-box"], default="pyafar")
    cli.add_argument("--progress", action="store_true")
    cli.add_argument("--expressions-only", action="store_true")
    cli.add_argument("--camera-target", action="store_true", help="Keep the infant crop with a fixed camera target")
    args = cli.parse_args()

    def report(ms, duration):
        print(json.dumps({"positionMs": ms, "durationMs": duration}), flush=True)

    result = analyze(
        args.video,
        args.mode,
        args.infant,
        args.caregiver,
        args.backend,
        report if args.progress else None,
        expressions_only=args.expressions_only, camera_target=args.camera_target,
    )
    print(json.dumps(result, separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
