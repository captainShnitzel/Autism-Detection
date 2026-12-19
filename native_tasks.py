"""Request the native MediaPipe delegate only inside an isolated worker."""
import os

_enabled = False


def requested():
    return os.getenv("GAZE_NATIVE_GPU", "0") == "1"


def enable():
    global _enabled
    _enabled = True


def backend():
    return "MediaPipe native GPU requested" if _enabled else "CPU"


def options(**kwargs):
    import mediapipe as mp
    if _enabled:
        kwargs["delegate"] = mp.tasks.BaseOptions.Delegate.GPU
    return mp.tasks.BaseOptions(**kwargs)


def probe():
    """Smoke test the same tasks on synthetic pixels without opening a video."""
    import numpy as np
    import mediapipe as mp
    from face_analysis import analysis_models, MODEL_PATH
    from tracking import full_frame_model
    enable()
    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.zeros((256,256,3),np.uint8))
    with (analysis_models(MODEL_PATH,False) as (primary,pose,retry,_),
          full_frame_model(MODEL_PATH,primary,False) as detector):
        primary.detect_for_video(image,0)
        pose.detect_for_video(image,0)
        retry.detect(image)
        detector.detect(image)


if __name__ == "__main__":
    import native_tasks
    native_tasks.probe()
    print("Native GPU request accepted. Verify hardware execution with the load monitor.")
