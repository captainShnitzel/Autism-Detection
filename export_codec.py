"""Local H.264 selection and ordered presentation of an existing RGB cache."""
from fractions import Fraction
from io import BytesIO
import os
import shutil

from frame_store import read_block


def video_stream(output, source, size, codec):
    import av

    width,height = size
    options = ({"preset":"p4","rc":"vbr","cq":"18","b":"0","bf":"0"}
               if codec == "h264_nvenc" else {"crf":"18","preset":"veryfast"})
    stream = output.add_stream(codec, rate=source.guessed_rate or source.average_rate or 30,
                               options=options)
    stream.cctx.width, stream.cctx.height = width + width % 2, height + height % 2
    stream.cctx.pix_fmt = "yuv420p"
    stream.cctx.time_base = source.time_base
    stream.cctx.flags |= av.codec.context.Flags.frame_duration
    aspect = source.sample_aspect_ratio
    if aspect and aspect.numerator > 0:
        ratio = Fraction(aspect.numerator, aspect.denominator)
        stream.cctx.sample_aspect_ratio = 1 / ratio if width != source.cctx.width else ratio
    return stream


def probe(video, size):
    """Open and flush a real encoder before taking anything from the UI queue."""
    import av
    import numpy as np
    with av.open(BytesIO(), "w", format="mp4") as out:
        stream = video_stream(out, video, size, "h264_nvenc")
        frame = av.VideoFrame.from_ndarray(np.zeros((stream.cctx.height, stream.cctx.width, 3),
                                                    np.uint8), format="bgr24")
        frame.time_base, frame.pts = video.time_base, 0
        packets = list(stream.encode(frame)) + list(stream.encode())
        if not packets:
            raise RuntimeError("No encoded packet")
        out.mux(packets)


def choose_codec(video, size, report):
    enabled = os.getenv("GAZE_NVENC","auto").lower()
    if (enabled != "0" and os.getenv("GAZE_DEVICE","auto").lower() != "cpu"
            and (enabled == "1" or shutil.which("nvidia-smi"))):
        try:
            probe(video,size)
            return "h264_nvenc"
        except Exception as exc:
            report["nvencFallback"] = type(exc).__name__
    return "libx264"


def cached_stream(entries):
    for entry in entries:
        rows, block = read_block(entry)
        for (_, pts, duration, num, den), rgb in zip(rows,block):
            yield pts, Fraction(num,den), duration, rgb


def media(source, video, audio, entries):
    """Interleave audio packets and video by source presentation time."""
    if not entries:
        for packet in source.demux(*([video,audio] if audio is not None else [video])):
            if packet.stream == audio:
                yield packet, None
            else:
                for frame in packet.decode():
                    if frame.time is not None:
                        yield None, (frame.pts, frame.time_base, frame.duration, frame)
        return
    frames = cached_stream(entries)
    current = next(frames, None)
    if audio is not None:
        for packet in source.demux(audio):
            pts = packet.pts if packet.pts is not None else packet.dts
            if pts is not None:
                stamp = pts * packet.time_base
                while current is not None and current[0]*current[1] <= stamp:
                    yield None, current
                    current = next(frames, None)
            yield packet, None
    if current is not None:
        yield None, current
    for current in frames:
        yield None, current
