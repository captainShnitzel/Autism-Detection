"""NVDEC is opt-in until the local driver passes a full clip comparison."""
from contextlib import contextmanager
from itertools import chain
import os
import numpy as np

from frame_pipeline import oriented_pixels, thread_budget


def wants_nvdec():
    from scheduler import preference
    return preference() != "cpu" and os.getenv("GAZE_NVDEC", "0") == "1"


def candidate(path):
    import av
    hw = av.codec.hwaccel.HWAccel("cuda", allow_software_fallback=False)
    return av.open(str(path), hwaccel=hw)


def signature(frame):
    return frame.pts, frame.time_base, frame.duration, frame.rotation


@contextmanager
def decoding(path, enabled, stats):
    """Choose the backend before publishing a single frame. A later decode
    failure leaves a valid prefix and readers resume via their software path.
    """
    import av
    with av.open(str(path)) as src:
        stream = src.streams.video[0]
        stream.codec_context.thread_count = thread_budget(2)
        software = src.decode(video=0)
        if not enabled:
            yield src, software
            return
        gpu = None
        try:
            gpu = candidate(path)
            if not gpu.streams.video[0].codec_context.is_hwaccel:
                raise RuntimeError("No hardware decoder")
            accelerated = gpu.decode(video=0)
            first = next(accelerated)
            reference = next(software)
            software = chain((reference,), software)
            if (src.start_time != gpu.start_time or signature(first) != signature(reference)
                    or not np.array_equal(oriented_pixels(first, "rgb24"),
                                          oriented_pixels(reference, "rgb24"))):
                raise ValueError("First frame failed parity")
        except Exception as exc:
            if gpu is not None:
                gpu.close()
            stats["nvdecFallback"] = type(exc).__name__
            yield src, software
            return
        stats["decoder"] = "nvdec"
        with gpu:
            yield gpu, chain((first,), accelerated)
