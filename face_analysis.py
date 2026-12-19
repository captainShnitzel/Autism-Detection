import native_tasks
import gzip
import hashlib
import importlib.metadata
import importlib.util
import json
import os
import frame_store
import scheduler
import subprocess
import sys
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter, process_time
from urllib.request import urlopen

import gpu_backend
from observations import FrameObservation
from expressions import LIP_INDICES, expression_scores, lip_points

MODEL_PATH = Path(__file__).resolve().parent / "models" / "face_landmarker.task"
MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task"
MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"
POSE_PATH = MODEL_PATH.with_name("pose_landmarker_lite.task")

POSE_URL = (
    "https://storage.googleapis.com/mediapipe-models/"
    "pose_landmarker/pose_landmarker_lite/float16/1/"
    "pose_landmarker_lite.task"
)

POSE_SHA256 = (
    "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a"
)

GAZE_TRACK_VERSION = 16

# Corners, eyelids and iris points, plus the nose tip for visual orientation.
LANDMARKS = (33, 133, 159, 145, 263, 362, 386, 374, 468, 469, 470, 471, 472,
             473, 474, 475, 476, 477, 1)


def setup_available(model_path):

    modules = ("av", "mediapipe", "numpy", "cv2", "websockets", "openpyxl")

    try:
        installed = importlib.metadata.version("mediapipe")
    except importlib.metadata.PackageNotFoundError:
        return False
    return (
        installed == gpu_backend.VERSION
        and model_path.is_file()
        and model_path.with_name(POSE_PATH.name).is_file()
        and all(
            importlib.util.find_spec(module) is not None
            for module in modules
        )
    )


def download_verified(path, url, digest):

    if (
        path.is_file()
        and hashlib.sha256(path.read_bytes()).hexdigest() == digest
    ):
        return

    print(f"Downloading {path.name}...")

    with urlopen(url, timeout=50) as response:
        model = response.read(16_000_001)

    if hashlib.sha256(model).hexdigest() != digest:
        raise RuntimeError(
            f"Checksum mismatch for {path.name}."
        )

    path.parent.mkdir(parents=True, exist_ok=True)

    temporary = path.with_suffix(".download")
    temporary.write_bytes(model)
    temporary.replace(path)

    print(f"{path.name} downloaded successfully.")


def download_model():

    download_verified(
        MODEL_PATH,
        MODEL_URL,
        MODEL_SHA256
    )

    download_verified(
        POSE_PATH,
        POSE_URL,
        POSE_SHA256
    )

    try:
        download_verified(MODEL_PATH.with_name(gpu_backend.BUNDLE), gpu_backend.URL, gpu_backend.SHA256)
    except (OSError, RuntimeError) as error:
        print(f"Optional GPU runtime unavailable ({error}). CPU analysis available.")


@contextmanager
def analysis_models(model_path, use_gpu):
    if use_gpu:
        with gpu_backend.web_models(model_path) as models:
            yield models
        return

    import mediapipe as mp
    from head_recovery import recovery_models

    options = mp.tasks.vision.FaceLandmarkerOptions(
        base_options=native_tasks.options(model_asset_path=str(model_path)),
        running_mode=mp.tasks.vision.RunningMode.VIDEO,
        num_faces=1,
        output_face_blendshapes=True,
        output_facial_transformation_matrixes=True,
    )
    with (
        mp.tasks.vision.FaceLandmarker.create_from_options(options) as landmarker,
        recovery_models(model_path) as (pose, retry),
    ):
        yield landmarker, pose, retry, native_tasks.backend()


def requested_passes():
    return 1 if os.environ.get("GAZE_PASSES") == "1" else 2


def analyze_face(video_path, model_path, update_progress, use_gpu=False):
    started = perf_counter()
    cpu_start = process_time()
    passes = requested_passes()
    forward_percent = 48 if passes == 2 else 89
    import av
    from mesh3d import capture, reconstruct
    from crop_evidence import paired_view, paired_mouth, crop_lip_points, apply_crop_evidence
    from tracking import describe_tracking, full_frame_model, redetect
    from frame_pipeline import thread_budget, prepared, converted, enabled
    import mediapipe as mp
    import numpy as np
    from gaze_features import follow_subject, measure_frame
    from head_recovery import head_crop, locate_body, pose_profile, recover_head

    from arm_selection import automatic_regions, isolate, within
    focus = automatic_regions(video_path, model_path.with_name(POSE_PATH.name), update_progress)
    body_area, head_area = focus or (None, None)
    model_hash = hashlib.sha256(model_path.read_bytes()).hexdigest()
    samples = []
    gaze = []
    observations = []
    head_centers = []
    detected = 0
    next_progress_ms = 0
    subject = None
    last_subject_ms = None
    timings = dict.fromkeys(("decode", "pixels", "face", "features", "pose", "recovery", "records"), 0.0)
    redetections = 0
    full_frame_checks = 0
    pose_frames = 0
    crop_frames = 0
    pose_profiles = 0
    with av.open(str(video_path)) as source:
        if not source.streams.video:
            raise ValueError("The file has no video stream.")
        origin_seconds = (source.start_time or 0) / av.time_base
        decoder = source.streams.video[0].cctx
        decoder.thread_count = thread_budget(4)
        decoder.thread_type = "AUTO"
        duration_ms = (source.duration or 0) * 1000 / av.time_base
        with (
            analysis_models(model_path, use_gpu) as (landmarker, pose, retry, renderer),
            full_frame_model(model_path, landmarker, use_gpu) as detector,
            prepared(converted(source, origin_seconds, use_gpu)) as frames,
        ):
            # Only the forward pass always consumes pose on a primary miss.
            if use_gpu and os.getenv("GAZE_BUNDLE_POSE", "1") != "0":
                landmarker.pose_on_miss = pose
            tick = perf_counter()
            timings["initialization"] = tick - started
            for timestamp_ms, rgb in frames:
                now = perf_counter()
                # Wall time blocked on decoding and rotation after overlap.
                timings["decode"] += now - tick
                tick = now
                rgb = isolate(rgb, body_area)
                image = rgb if use_gpu else mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
                now = perf_counter()
                timings["pixels"] += now - tick
                result = landmarker.detect_for_video(image, timestamp_ms)
                tick = perf_counter()
                timings["face"] += tick - now
                sample = [timestamp_ms]
                if last_subject_ms is not None and timestamp_ms - last_subject_ms >= 500:
                    subject = None
                    last_subject_ms = None
                height, width = rgb.shape[:2]
                tracking = {"full_frame": "not_needed"}
                if not result.face_landmarks:
                    # Pose is itself a video tracker. Feed every primary miss so
                    # a successful face retry cannot shift later body crops.
                    pose_frames += 1
                    pose_result = pose.detect_for_video(image, timestamp_ms)
                    now = perf_counter()
                    timings["pose"] += now - tick
                    tick = now
                    fresh, status = redetect(detector, image, timestamp_ms, subject, width, height, use_gpu)
                    tracking["full_frame"] = status
                    full_frame_checks += int(status != "no_anchor")
                    if fresh is not None:
                        result = fresh
                        redetections += 1
                    now = perf_counter()
                    timings["recovery"] += now - tick
                    tick = now
                landmarks = result.face_landmarks[0] if result.face_landmarks else None
                region = follow_subject(landmarks, subject, width, height) if landmarks else None
                if region and not within(head_area, landmarks[1].x, landmarks[1].y):
                    region = None
                direction = None
                observation = FrameObservation(timestamp_ms, reason="subject_rejected")
                if landmarks is not None and region is not None:
                    subject = region
                    last_subject_ms = timestamp_ms
                    detected += 1
                    for index in LANDMARKS:
                        point = landmarks[index]
                        sample.extend((round(point.x, 6), round(point.y, 6)))

                    matrix = (
                        np.asarray(result.facial_transformation_matrixes[0])
                        if result.facial_transformation_matrixes else None
                    )
                    observation, direction = measure_frame(
                        timestamp_ms, landmarks, matrix, width, height
                    )

                # Only fall back to a head crop if the fresh face fit also failed.
                now = perf_counter()
                timings["features"] += now - tick
                center = None
                paired = mouth = None
                if landmarks is None:
                    body = locate_body(pose_result.pose_landmarks, width, height)
                    if body and not within(head_area, body.center_x, body.center_y):
                        body = None
                    tick = perf_counter()
                    timings["pose"] += tick - now
                    crop = head_crop(rgb, body, subject)
                    head = None
                    if crop is not None and body is not None:
                        center = [body.center_x, body.center_y]
                        head = pose_profile(body, pose_result.pose_world_landmarks)
                        if head is not None:
                            pose_profiles += 1
                        else:
                            crop_frames += 1
                            tracking["crop"] = {}
                            views = []
                            head = recover_head(crop, retry, tracking["crop"], accepted_views=views)
                            if views:
                                paired = paired_view(views, body, width, height, LANDMARKS)
                                if not paired and abs(head.yaw_deg) <= 40 and abs(head.pitch_deg) <= 35:
                                    mouth = paired_mouth(views, body, width, height)
                    reason = ("pose_profile" if head and head.source == "pose_profile" else
                              "profile_consensus" if head is not None else
                              "no_pose" if body is None else
                              "crop_rejected" if crop is None else "no_profile_consensus")
                    observation = FrameObservation(timestamp_ms, head=head, body=body, reason=reason)
                    now = perf_counter()
                    timings["recovery"] += now - tick
                head_centers.append(center)
                samples.append(sample)
                gaze.append([timestamp_ms, *direction] if direction is not None else [timestamp_ms])
                observations.append({**asdict(observation), "tracking": tracking, "expression": None})
                if paired:
                    observations[-1]["_paired"] = paired
                elif mouth:
                    observations[-1]["_crop_mouth"] = mouth
                if paired or mouth:
                    observations[-1]["_crop_lips"] = crop_lip_points(views, body, width, height)
                if region is not None:
                    observations[-1]["_lips"] = lip_points(landmarks)
                if region is not None and observation.head is not None:
                    source_fit = "redetected" if tracking["full_frame"] == "accepted" else "forward"
                    observations[-1]["expression"] = expression_scores(result, source_fit)
                    observations[-1]["_cloud"] = capture(landmarks, matrix, width, height)
                if timestamp_ms >= next_progress_ms:
                    update_progress(timestamp_ms, min(forward_percent, round(forward_percent * timestamp_ms / duration_ms))
                                    if duration_ms else None)
                    next_progress_ms = timestamp_ms + 500
                tick = perf_counter()
                timings["records"] += tick - now

    if not samples:
        raise ValueError("The video contained no decodable frames with timestamps.")
    counts = {}
    reverse_renderer = None
    tasks = [landmarker, pose, retry, detector]
    if passes == 2:
        from second_pass import refine
        tick = perf_counter()
        update_progress(samples[-1][0], 49)
        with analysis_models(model_path, use_gpu) as (backward, _, crop_retry, reverse_renderer):
            counts = refine(video_path, samples, gaze, observations, LANDMARKS,
                            backward, crop_retry, use_gpu,
                            lambda t, pct: update_progress(t, 49 + round((pct-55)*40/44)), focus=focus)
        timings["reverse"] = perf_counter() - tick
        tasks.extend([backward, crop_retry])
    from pixel_tracking import augment
    tick = perf_counter()
    counts.update(augment(video_path, samples, observations, LANDMARKS, update_progress))
    timings["imageEvidence"] = perf_counter() - tick
    tick = perf_counter()
    from calibrated import run_model
    scene = {}
    clouds = [o.get("_cloud") for o in observations]
    counts.update(reconstruct(observations, gaze, scene))
    timings["geometry3d"] = perf_counter() - tick
    tick = perf_counter()
    try:
        counts.update(run_model(observations, gaze, scene, clouds, (width, height)))
    except (np.linalg.LinAlgError, FloatingPointError):
        # Do not discard the original measurements for a degenerate fit.
        for observation in observations:
            observation.pop("fitted", None)
        scene = {"template": scene.get("template"), "fitStatus": "Unstable numerical fit"}
    camera = scene.get("camera") or {}
    counts["cameraMethod"] = camera.get("method", "unavailable")
    counts["cameraFocalPx"] = camera.get("f")
    counts["cameraCenterX"] = camera.get("cx")
    counts["cameraCenterY"] = camera.get("cy")
    del clouds
    timings["eyeFit"] = perf_counter() - tick
    from temporal_pose import recover_temporal
    tick = perf_counter()
    counts["fullFrameChecks"] = full_frame_checks
    counts["fullFrameRecovered"] = redetections
    counts["temporalHeads"] = recover_temporal(observations, samples, width, height)
    counts["pairedCropFrames"] = apply_crop_evidence(observations, gaze, samples)
    lip_samples = [o.pop("_lips", None) for o in observations]
    counts["lipFrames"] = sum(points is not None for points in lip_samples)
    for record, row in zip(observations, gaze):
        describe_tracking(record, row)
    timings["tracking"] = perf_counter() - tick
    counts["expressionFrames"] = sum(o["expression"] is not None for o in observations)
    counts["cropMouthFrames"] = sum((o.get("expression") or {}).get("source") == "crop_mouth"
                                    for o in observations)
    counts["pairedExpressionFrames"] = sum("expression_passes" in o for o in observations)
    summary = {**counts, "passes": passes, "reverseRenderer": reverse_renderer, "processed": len(samples), "detected": detected, "gazeTrackVersion": GAZE_TRACK_VERSION,
               "backend": "WebGL GPU" if use_gpu else native_tasks.backend(), "renderer": renderer,
               "mediaPipeVersion": mp.__version__, "modelSha256": model_hash}
    if focus:
        summary["infantFocus"] = scene["infantFocus"] = {"body":body_area, "head":head_area}
    payload = {
        "scene": scene,
        "indices": LANDMARKS,
        "samples": samples,
        "lipIndices": LIP_INDICES,
        "lipSamples": lip_samples,
        "gaze": gaze,
        "observations": observations,
        "headCenters": head_centers,
    }
    tick = perf_counter()
    compressed = gzip.compress(json.dumps(
        payload, separators=(",", ":"), allow_nan=False
    ).encode(), compresslevel=4)
    timings["compression"] = perf_counter() - tick
    summary.update({
        "prefetch": enabled(),
        "workerCpuSeconds": round(process_time() - cpu_start, 3),
        "timingsSeconds": {name: round(value, 4) for name, value in timings.items()},
        "poseFrames": pose_frames, "cropFrames": crop_frames, "poseProfiles": pose_profiles,
        "poseSha256": hashlib.sha256(model_path.with_name(POSE_PATH.name).read_bytes()).hexdigest(),
        "devicePreference": os.environ.get("GAZE_DEVICE", "auto").lower(),
    })
    if use_gpu:
        summary["gpuRuntime"] = gpu_backend.VERSION
        summary["pixelBytes"] = sum(task.pixel_bytes for task in tasks)
        summary["resultBytes"] = sum(task.result_bytes for task in tasks)
        summary["gpuCalls"] = sum(task.calls for task in tasks)
        summary["gpuExchanges"] = sum(task.exchanges for task in tasks)
        summary["roundTripMs"] = round(sum(task.exchange_ms for task in tasks), 2)
        summary["webTaskMs"] = round(sum(task.web_ms for task in tasks), 2)
    return summary, compressed


def run_face_worker(video_path, model_path, update_progress, *, gpu_worker=None, review_origin=None):
    if scheduler.preference() == "cpu":
        return run_attempt(video_path, model_path, update_progress, "--track")
    native_error = None
    if native_tasks.requested():
        try:
            return run_attempt(video_path, model_path, update_progress, "--native")
        except (OSError, RuntimeError, ValueError) as error:
            native_error = str(error)[:500]
            scheduler.checkpoint()
            update_progress(0, 0)
    try:
        summary, data = run_attempt(video_path, model_path, update_progress, "--gpu",
                                    gpu_worker=gpu_worker, review_origin=review_origin)
        if native_error:
            summary["nativeFallback"] = native_error
        return summary, data
    except RuntimeError as error:
        # A context loss invalidates temporal tracking. Restart from frame zero.
        print(f"GPU analysis unavailable, restarting on CPU: {error}", file=sys.stderr)
        if gpu_worker is not None:
            gpu_worker(None)
        update_progress(0, 0)
        summary, data = run_attempt(video_path, model_path, update_progress, "--track")
        if native_error:
            summary["nativeFallback"] = native_error
        summary["gpuFallback"] = str(error)[:1200]
        return summary, data


def run_attempt(video_path, model_path, update_progress, mode, *, gpu_worker=None, review_origin=None):
    # Native decoder or inference failures should leave the review server running.
    with TemporaryDirectory(prefix="gaze-review-") as directory:
        result = Path(directory) / "eye-track.json.gz"
        log = Path(directory) / "worker.log"
        summary = None
        command = [sys.executable, str(Path(__file__).resolve()), mode, str(video_path),
                   str(model_path), str(result)]
        env = {**os.environ, **frame_store.child_env(), "PYTHONUTF8": "1"}
        if mode == "--gpu" and gpu_worker is not None and review_origin:
            env["GAZE_REVIEW_ORIGIN"] = review_origin
            if env.get("GAZE_GPU_MODE", "auto").lower() == "auto":
                env["GAZE_GPU_MODE"] = "embedded"
        with log.open("w", encoding="utf-8") as diagnostics:

            with scheduler.launch(
                command,
                stdout=subprocess.PIPE,
                stderr=diagnostics,
                encoding="utf-8",
                env=env
            ) as worker:

                output = worker.stdout

                if output is None:
                    raise RuntimeError(
                        "Analysis worker output pipe is unavailable."
                    )

                for line in output:
                    if line.startswith("{"):
                        update = json.loads(line)

                        if "summary" in update:
                            summary = update["summary"]
                        elif "gpuWorker" in update:
                            if gpu_worker is not None:
                                gpu_worker(update["gpuWorker"])
                        else:
                            update_progress(
                                update["positionMs"],
                                update["percent"]
                            )

        exit_status = worker.wait()
        if exit_status or summary is None or not result.exists():
            messages = log.read_text(encoding="utf-8", errors="replace").splitlines()
            last_message = messages[-1] if messages else f"Worker exit code {exit_status}."
            raise RuntimeError(last_message)
        return summary, result.read_bytes()


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] in ("--track", "--gpu", "--native"):
        if sys.argv[1] == "--native":
            native_tasks.enable()
        def report(position, percent):
            print(json.dumps({"positionMs": position, "percent": percent}), flush=True)

        summary, payload = analyze_face(Path(sys.argv[2]), Path(sys.argv[3]), report,
                                        use_gpu=sys.argv[1] == "--gpu")
        Path(sys.argv[4]).write_bytes(payload)
        print(json.dumps({"summary": summary}), flush=True)
    else:
        download_model()
        import av
        import mediapipe

        print(f"Face Landmarker is ready (MediaPipe {mediapipe.__version__}, PyAV {av.__version__}).")
