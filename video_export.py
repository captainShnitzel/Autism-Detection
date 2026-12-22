"""Burn the player's transparent overlays into a local, timestamped MP4."""
import base64
from concurrent.futures import Future
from contextlib import nullcontext
from fractions import Fraction
from export_codec import choose_codec, video_stream, media
from frame_store import FramePool, completed_blocks, descriptor
from pathlib import Path
from queue import Empty, Full, Queue
import secrets
import struct
from tempfile import NamedTemporaryFile
import threading

from frame_pipeline import oriented_pixels
from projects import ProjectError, file_identity


def display_size(path):
    import av
    with av.open(str(path)) as source:
        first = next(source.decode(video=0), None)
        if first is None:
            raise ProjectError("The source has no readable video frames.")
        if first.rotation % 180 == 90:
            return first.height, first.width
        return first.width, first.height


def composite(image, overlay, cache=None):
    """Blend straight alpha using a bounded dictionary local to this export."""
    import cv2
    import numpy as np
    if not isinstance(overlay, (list, tuple)) or len(overlay) not in (3,4):
        raise ProjectError("Invalid overlay patch.")
    x, y, encoded = overlay[:3]
    if type(x) is not int or type(y) is not int or x < 0 or y < 0:
        raise ProjectError("Invalid overlay position.")
    if type(encoded) is int:
        if cache is None or len(overlay)!=3 or encoded not in cache:
            raise ProjectError("Unknown overlay reference.")
        patch = cache[encoded]
        height, width = patch.shape[:2]
    else:
        if not isinstance(encoded, str):
            raise ProjectError("Invalid overlay data.")
        raw = base64.b64decode(encoded, validate=True)
        if raw[:8] != b"\x89PNG\r\n\x1a\n" or len(raw) < 24:
            raise ProjectError("Invalid overlay image.")
        width, height = struct.unpack_from(">II", raw, 16)
        if not width or not height or x+width>image.shape[1] or y+height>image.shape[0]:
            raise ProjectError("Overlay dimensions do not match the video.")
        patch = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
        if patch is None or patch.shape != (height, width, 4) or patch.dtype != np.uint8:
            raise ProjectError("Could not read the transparent overlay.")
        if len(overlay)==4:
            slot = overlay[3]
            if (cache is None or type(slot) is not int or not 0<=slot<64 or slot in cache
                    or sum(item.nbytes for item in cache.values())+patch.nbytes > 128*1024*1024):
                raise ProjectError("Invalid overlay cache entry.")
            cache[slot] = patch
    if x+width>image.shape[1] or y+height>image.shape[0]:
        raise ProjectError("Overlay dimensions do not match the video.")
    region = image[y:y + height, x:x + width]
    alpha = patch[:, :, 3:4].astype(np.uint16)
    region[:] = (patch[:, :, :3] * alpha + region * (255 - alpha) + 127) // 255


def comparison_layout(size):
    """Keep the entire upright recording beside the review, reserving space for labels."""
    width, height = size
    scale = min(1008 / width, 1080 / height)
    return {"width": 1920, "height": 1080,
            "videoWidth": max(2, 2 * round(width * scale / 2)),
            "videoHeight": max(2, 2 * round(height * scale / 2))}


def encode_video(path, temporary, size, overlays, report=None, layout=None):
    import av
    import cv2
    import numpy as np
    width, height = size
    output_size = size
    if layout:
        output_size = layout["width"], layout["height"]
        rect = layout["videoWidth"], layout["videoHeight"]
        # Review patches replace whole cells only on changes. Keep one canvas per job.
        board = np.full((output_size[1], output_size[0], 3), (48, 33, 20), dtype=np.uint8)
    with (av.open(str(path)) as source,
          av.open(str(temporary), "w", format="mp4", options={"movflags": "+faststart"}) as output):
        video = source.streams.video[0]
        origin = (source.start_time or 0) / av.time_base
        report = {} if report is None else report
        entries = completed_blocks(descriptor())
        codec = choose_codec(video, output_size, report)
        stream = video_stream(output, video, output_size, codec)
        if layout:
            stream.cctx.sample_aspect_ratio = Fraction(1, 1)
        report.update(encoder=codec, reusedFrames=bool(entries))
        audio = source.streams.audio[0] if source.streams.audio else None
        if audio is not None:
            copy_audio = audio.cctx.name == "aac"
            sound = output.add_stream_from_template(audio) if copy_audio else output.add_stream(
                "aac", rate=48000, layout="mono" if audio.cctx.channels == 1 else "stereo")

        patches = {}
        previous = -1
        for packet, sample in media(source, video, audio, entries):
            if packet is not None:
                if copy_audio:
                    if packet.dts is not None:
                        offset = round(origin / packet.time_base)
                        packet.dts -= offset
                        if packet.pts is not None:
                            packet.pts -= offset
                        packet.stream = sound
                        output.mux(packet)
                else:
                    for frame in packet.decode():
                        if frame.pts is not None:
                            frame.pts -= round(origin / frame.time_base)
                        output.mux(sound.encode(frame))
                continue

            pts, time_base, duration, frame = sample
            ms = round((float(pts*time_base) - origin) * 1000)
            if ms <= previous:
                continue
            previous = ms
            row = next(overlays, None)
            if not row or row[0] != ms:
                raise ProjectError("Overlay timing differs from the source. Reanalyze the clip.")
            pixels = (cv2.cvtColor(frame, cv2.COLOR_RGB2BGR) if entries
                      else oriented_pixels(frame, "bgr24"))
            if pixels.shape[:2] != (height, width):
                raise ProjectError("The video changes size during playback.")
            if layout:
                interpolation = cv2.INTER_AREA if rect[0] < width else cv2.INTER_LINEAR
                cv2.resize(pixels, rect, dst=board[:rect[1], :rect[0]], interpolation=interpolation)
                pixels = board
            for patch in row[1:]:
                composite(pixels, patch, patches)
            if not layout and (width % 2 or height % 2):
                pixels = cv2.copyMakeBorder(pixels, 0, height % 2, 0, width % 2, cv2.BORDER_REPLICATE)
            rendered = av.VideoFrame.from_ndarray(pixels, format="bgr24")
            rendered.time_base = time_base
            rendered.pts = pts - round(origin / time_base)
            rendered.duration = duration
            # A reordered final frame can report a duration past the MP4 edit boundary.
            if video.duration is not None:
                remaining = (video.start_time or 0) + video.duration - pts
                if 0 < remaining < rendered.duration:
                    rendered.duration = remaining
            output.mux(stream.encode(rendered))

        if previous < 0 or next(overlays, None) is not None:
            raise ProjectError("The video ended before all analyzed frames were exported.")
        output.mux(stream.encode())
        if audio is not None and not copy_audio:
            output.mux(sound.encode())


class ExportJob:
    """One encoder thread. Keep at most one extra batch of overlays in memory."""
    def __init__(self, project_id, total, path, identity, destination, frames=None, comparison=False):
        self.frames = frames if isinstance(frames, FramePool) else None
        self.report = {}
        self.project_id = project_id
        self.token = secrets.token_urlsafe(24)
        self.size = display_size(path)
        self.layout = comparison_layout(self.size) if comparison else None
        self.total = total
        self.sent = 0
        self.queue = Queue(maxsize=1)
        self.cancelled = threading.Event()
        self.result = Future()
        self.lock = threading.Lock()
        threading.Thread(target=self.run, args=(path, identity, destination), daemon=True).start()

    def overlays(self):
        remaining = self.total
        while remaining:
            try:
                batch = self.queue.get(timeout=90)
            except Empty:
                raise ProjectError("Export timed out waiting for the review page. Try again.")
            for row in batch:
                if self.cancelled.is_set():
                    raise ProjectError("Export cancelled.")
                yield row
            remaining -= len(batch)

    def run(self, path, identity, destination):
        try:
            previous = file_identity(destination) if destination.exists() else None
            with NamedTemporaryFile(dir=destination.parent, prefix=".gaze-", suffix=".mp4",
                                    delete=False) as file:
                temporary = Path(file.name)
            try:
                with self.frames.use(path, existing_only=True) if self.frames else nullcontext():
                    encode_video(path, temporary, self.size, self.overlays(), self.report, self.layout)
                if self.cancelled.is_set():
                    raise ProjectError("Export cancelled.")
                if identity != file_identity(path):
                    raise ProjectError("The source changed during export. Open it again.", 409)
                if previous != (file_identity(destination) if destination.exists() else None):
                    raise ProjectError("The destination changed during export. Choose another name.", 409)
                temporary.replace(destination)
            finally:
                temporary.unlink(missing_ok=True)
        except ProjectError as error:
            self.result.set_exception(error)
        except Exception as error:
            self.result.set_exception(ProjectError(f"Could not export the MP4. {error}"))
        else:
            reply = {"saved": destination.name}
            if self.frames:
                reply.update(self.report)
            self.result.set_result(reply)

    def send(self, data):
        with self.lock:
            if self.result.done():
                return self.result.result()
            if data.get("cancel") is True:
                self.cancelled.set()
                try:
                    self.queue.put_nowait([None])
                except Full:
                    pass
                self.result.exception()
                return {"cancelled": True}
            batch = data.get("frames")
            if not isinstance(batch, list) or not 1 <= len(batch) <= min(16, self.total - self.sent):
                raise ProjectError("Invalid overlay batch.")
            while not self.result.done():
                try:
                    self.queue.put(batch, timeout=.25)
                    self.sent += len(batch)
                    if self.sent < self.total:
                        return {"received": self.sent}
                    break
                except Full:
                    continue
            return self.result.result()


class VideoExports:
    def __init__(self, analysis, picker):
        self.analysis = analysis
        self.picker = picker
        self.lock = threading.Lock()
        self.job = None

    def handle(self, project_id, data):
        comparison = data.keys() == {"comparison"}
        if comparison and data["comparison"] != project_id:
            raise ProjectError("These annotations belong to a different recording.", 409)
        if data and not comparison:
            job = self.job
            if not job or job.project_id != project_id or data.get("token") != job.token:
                raise ProjectError("No matching video export.", 409)
            return job.send(data)

        if not self.lock.acquire(blocking=False):
            raise ProjectError("A Save As window is already open.", 409)
        try:
            if self.job and not self.job.result.done():
                raise ProjectError("Another video export is running.", 409)
            status = self.analysis.status(project_id)
            if status["phase"] != "ready":
                raise ProjectError("Complete gaze analysis before exporting.", 409)
            path, _, identity = self.analysis.projects.video(project_id)
            # Only the native dialog can select a destination. No request accepts a path.
            name = self.picker(path, project_id[:8]) if comparison else self.picker(path)
            if not name:
                return {"cancelled": True}
            destination = Path(name)
            if destination.suffix.lower() != ".mp4":
                raise ProjectError("Choose a filename ending in .mp4.")
            if destination == path or (destination.exists() and destination.samefile(path)):
                raise ProjectError("Choose a different filename to keep the original video.")
            job = self.job = ExportJob(project_id, status["summary"]["processed"], path, identity, destination,
                                       getattr(self.analysis, "frames", None), comparison)
            reply = {"token": job.token, "size": job.size, "total": job.total, "patchCache": 1}
            if comparison:
                reply.update(layout=job.layout, patchCache=0)
            return reply
        finally:
            self.lock.release()
