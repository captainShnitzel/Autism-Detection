"""Overlap decoding with inference without advancing the model out of PTS order."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import os


def enabled():
    return os.environ.get("GAZE_PREFETCH", "1") != "0"


@contextmanager
def prepared(source):
    """The tracker stays on the caller thread. There is at most one read in flight."""
    items = iter(source)
    if not enabled():
        try:
            yield items
        finally:
            if hasattr(items, "close"):
                items.close()
        return

    end = object()
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="video-decode") as worker:
        def stream():
            pending = worker.submit(next, items, end)
            while (item := pending.result()) is not end:
                pending = worker.submit(next, items, end)
                yield item

        try:
            yield stream()
        finally:
            # Closing a decoder that is still producing frames can crash PyAV.
            # Queue the close behind the last read, even on worker cancellation.
            if hasattr(items, "close"):
                worker.submit(items.close).result()


def oriented_pixels(frame, pixel_format):
    """Keep exported pixels and tracked landmarks in the same display orientation."""
    import cv2
    rotations = {90: cv2.ROTATE_90_COUNTERCLOCKWISE, 180: cv2.ROTATE_180,
                 270: cv2.ROTATE_90_CLOCKWISE}
    pixels = frame.to_ndarray(format=pixel_format)
    rotation = rotations.get(frame.rotation % 360)
    return cv2.rotate(pixels, rotation) if rotation is not None else pixels


def converted(source, origin, gpu):
    from frame_store import cached_frames, descriptor
    index = descriptor()
    if index:
        yield from cached_frames(index, gpu, lambda: decoded(source, origin, gpu))
    else:
        yield from decoded(source, origin, gpu)


def decoded(source, origin, gpu):
    previous = -1
    for frame in source.decode(video=0):
        if frame.time is None:
            continue
        time = round((frame.time - origin) * 1000)
        if time <= previous:
            continue
        previous = time
        yield time, oriented_pixels(frame, "rgba" if gpu else "rgb24")
