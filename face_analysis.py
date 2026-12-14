import gzip
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
from contextlib import contextmanager
from dataclasses import asdict

import gpu_backend
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from observations import FrameObservation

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

GAZE_TRACK_VERSION = 5

# Corners, eyelids and iris points, plus the nose tip for visual orientation.
LANDMARKS = (33, 133, 159, 145, 263, 362, 386, 374, 468, 469, 470, 471, 472,
             473, 474, 475, 476, 477, 1)


def setup_available(model_path):

    modules = ("av", "mediapipe", "numpy", "cv2", "websockets")

    return (
        model_path.is_file()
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
        base_options=mp.tasks.BaseOptions(model_asset_path=str(model_path)),
        running_mode=mp.tasks.vision.RunningMode.VIDEO,
        num_faces=1,
        output_facial_transformation_matrixes=True,
    )
    with (
        mp.tasks.vision.FaceLandmarker.create_from_options(options) as landmarker,
        recovery_models(model_path) as (pose, retry),
    ):
        yield landmarker, pose, retry, "CPU"


def analyze_face(video_path, model_path, update_progress, use_gpu=False):
    import av
    import mediapipe as mp
    import numpy as np
    from gaze_features import follow_subject, measure_frame
    from head_recovery import head_crop, head_center, recover_head

    model_hash = hashlib.sha256(model_path.read_bytes()).hexdigest()
    samples = []
    gaze = []
    observations = []
    head_centers = []
    detected = 0
    previous_ms = -1
    next_progress_ms = 0
    subject = None
    last_subject_ms = None
    with av.open(str(video_path)) as source:
        if not source.streams.video:
            raise ValueError("The file has no video stream.")
        origin_seconds = (source.start_time or 0) / av.time_base
        decoder = source.streams.video[0].cctx
        decoder.thread_count = 4
        decoder.thread_type = "AUTO"
        duration_ms = (source.duration or 0) * 1000 / av.time_base
        with analysis_models(model_path, use_gpu) as (landmarker, pose, retry, renderer):
            for frame in source.decode(video=0):
                if frame.time is None:
                    continue
                timestamp_ms = round((frame.time - origin_seconds) * 1000)
                if timestamp_ms <= previous_ms:
                    continue
                previous_ms = timestamp_ms
                rgb = frame.to_ndarray(format="rgb24")
                rotation = frame.rotation % 360
                if rotation in (90, 180, 270):
                    rgb = np.ascontiguousarray(np.rot90(rgb, k=int(rotation // 90)))
                image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
                result = landmarker.detect_for_video(image, timestamp_ms)
                sample = [timestamp_ms]
                if last_subject_ms is not None and timestamp_ms - last_subject_ms >= 500:
                    subject = None
                    last_subject_ms = None
                height, width = rgb.shape[:2]
                landmarks = result.face_landmarks[0] if result.face_landmarks else None
                region = follow_subject(landmarks, subject, width, height) if landmarks else None
                direction = None
                observation = FrameObservation(timestamp_ms)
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

                # The face track already locates the head. Run body pose only on misses.
                center = None
                if landmarks is None:
                    poses = pose.detect_for_video(image, timestamp_ms).pose_landmarks
                    center = head_center(poses)
                    crop = head_crop(
                        rgb,
                        poses,
                        subject
                    )

                    head = recover_head(crop, retry)

                    if head is not None:
                        observation = FrameObservation(
                            timestamp_ms,
                            head=head
                        )
                head_centers.append(center)
                samples.append(sample)
                gaze.append([timestamp_ms, *direction] if direction is not None else [timestamp_ms])
                observations.append(asdict(observation))
                if timestamp_ms >= next_progress_ms:
                    update_progress(timestamp_ms, min(99, round(100 * timestamp_ms / duration_ms))
                                    if duration_ms else None)
                    next_progress_ms = timestamp_ms + 500

    if not samples:
        raise ValueError("The video contained no decodable frames with timestamps.")
    summary = {"processed": len(samples), "detected": detected, "gazeTrackVersion": GAZE_TRACK_VERSION,
               "backend": "WebGL GPU" if use_gpu else "CPU", "renderer": renderer,
               "mediaPipeVersion": mp.__version__, "modelSha256": model_hash}
    payload = {
        "indices": LANDMARKS,
        "samples": samples,
        "gaze": gaze,
        "observations": observations,
        "headCenters": head_centers,
    }
    return summary, gzip.compress(json.dumps(payload, separators=(",", ":")).encode(), compresslevel=4)


def run_face_worker(video_path, model_path, update_progress):
    if os.environ.get("GAZE_DEVICE", "auto").lower() == "cpu":
        return run_attempt(video_path, model_path, update_progress, "--track")
    try:
        return run_attempt(video_path, model_path, update_progress, "--gpu")
    except RuntimeError as error:
        # A context loss invalidates temporal tracking. Restart from frame zero.
        print(f"GPU analysis unavailable, restarting on CPU: {error}", file=sys.stderr)
        update_progress(0, 0)
        summary, data = run_attempt(video_path, model_path, update_progress, "--track")
        summary["gpuFallback"] = str(error)[:300]
        return summary, data


def run_attempt(video_path, model_path, update_progress, mode):
    # Native decoder or inference failures should leave the review server running.
    with TemporaryDirectory(prefix="gaze-review-") as directory:
        result = Path(directory) / "eye-track.json.gz"
        log = Path(directory) / "worker.log"
        summary = None
        command = [sys.executable, str(Path(__file__).resolve()), mode, str(video_path),
                   str(model_path), str(result)]
        with log.open("w", encoding="utf-8") as diagnostics:

            with subprocess.Popen(
                command,
                stdout=subprocess.PIPE,
                stderr=diagnostics,
                encoding="utf-8",
                env={**os.environ, "PYTHONUTF8": "1"}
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
    if len(sys.argv) == 5 and sys.argv[1] in ("--track", "--gpu"):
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
