"""Session-scoped, immutable video blocks shared by independent tracking processes.

The producer publishes only fully initialized mappings. A worker opens a private
read-only view. A frame's NumPy buffer owns that view until its last reader
releases it. No model, label, review or filename is written to the index.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import mmap
import os
from pathlib import Path
import secrets
import shutil
import tempfile
import threading
import time


_MIB = 1 << 20
_current = ContextVar("frame_session", default=None)


def identity(path):
    path = Path(path).resolve()
    s = path.stat()
    return hashlib.sha256(os.fsencode(path) + f":{s.st_size}:{s.st_mtime_ns}".encode()).hexdigest()


def child_env():
    session = _current.get()
    return {"GAZE_FRAME_INDEX": str(session.index)} if session else {}


def current_stats():
    session = _current.get()
    return dict(session.stats) if session else {}


def setting(name, default):
    try:
        return max(0, int(os.getenv(name, default)))
    except ValueError:
        return default


def available():
    try:
        import psutil
        return psutil.virtual_memory().available
    except (ImportError, OSError):
        return 1024 * _MIB


def ram_budget():
    free = available()
    cap = min(setting("GAZE_RAM_MIB", 24576) * _MIB, int(free * .50))
    if os.name == "nt":
        return cap
    if Path("/dev/shm").is_dir():
        return min(cap, int(shutil.disk_usage("/dev/shm").free * .75))
    return 0


def disk_budget(root):
    limit = setting("GAZE_DISK_MIB", 65536) * _MIB
    return min(limit, max(0, shutil.disk_usage(root).free - 1024 * _MIB))


def _view(location, name, size, write=False):
    if location == "win":
        return mmap.mmap(-1, size, tagname=name, access=mmap.ACCESS_WRITE if write else mmap.ACCESS_READ)
    path = Path(location) / name
    with path.open("x+b" if write else "rb") as f:
        if write:
            if hasattr(os, "posix_fallocate"):
                os.posix_fallocate(f.fileno(), 0, size)
            else:
                f.truncate(size)
        return mmap.mmap(f.fileno(), size, access=mmap.ACCESS_WRITE if write else mmap.ACCESS_READ)


class Session:
    def __init__(self, path, limit=None):
        self.path = Path(path).resolve()
        self.key = identity(path)
        self.limit = ram_budget() if limit is None else limit
        self.root = Path(tempfile.mkdtemp(prefix="gaze-session-", dir=os.getenv("GAZE_CACHE_DIR") or None))
        self.disk = disk_budget(self.root) if limit is None else 0
        self.shared = None
        self.views = []
        self.index = self.root / "frames.jsonl"
        self.index.touch()
        self.stop = threading.Event()
        self.stats = {"ramLimit": self.limit, "diskLimit": self.disk, "passes": 0, "decoded": 0, "cached": 0, "ramBytes": 0,
                      "diskBytes": 0, "decoder": "software", "state": "loading"}
        from video_decode import wants_nvdec
        self.nvdec = wants_nvdec()
        self.thread = threading.Thread(target=self._produce, daemon=True, name="frame-producer")
        self.thread.start()

    def _allocate(self, size):
        name = secrets.token_hex(16)
        in_memory = self.stats["ramBytes"] + size <= self.limit and available() >= size + 768 * _MIB
        if not in_memory:
            if self.stats["diskBytes"] + size > self.disk or disk_budget(self.root) < size:
                raise BufferError("Frame storage budget reached")
            location = str(self.root)
            view = _view(location, name, size, True)
            self.stats["diskBytes"] += size
            return view, (location, name, size)
        if os.name == "nt":
            location = "win"
        else:
            if not self.shared:
                self.shared = tempfile.mkdtemp(dir="/dev/shm", prefix="gaze-")
            location = self.shared
        view = _view(location, name, size, True)
        if location == "win":
            self.views.append(view)
        self.stats["ramBytes"] += size
        return view, (location, name, size)

    def _produce(self):
        import numpy as np
        import av
        from frame_pipeline import oriented_pixels
        from video_decode import decoding

        with self.index.open("a", encoding="utf8", newline="\n") as index:
            def publish(data):
                index.write(json.dumps(data, separators=(",", ":")) + "\n")
                index.flush()

            try:
                with decoding(self.path, self.nvdec, self.stats) as (source, frames):
                    stream = source.streams.video[0]
                    self.stats["estimatedRGBBytes"] = (stream.frames * stream.codec_context.width
                                                       * stream.codec_context.height * 3)
                    if self.limit + self.disk == 0 or (self.disk and self.stats["estimatedRGBBytes"] > self.limit + self.disk):
                        raise BufferError("Clip exceeds cache capacity")
                    origin = (source.start_time or 0) / av.time_base
                    self.stats["passes"] += 1
                    previous = -1
                    rows = []
                    for frame in frames:
                        if self.stop.is_set():
                            raise InterruptedError("Session closed")
                        if frame.time is None:
                            continue
                        stamp = round((frame.time-origin)*1000)
                        if stamp <= previous:
                            continue
                        previous = stamp
                        rgb = oriented_pixels(frame, "rgb24")
                        self.stats["decoded"] += 1
                        if not rows:
                            shape = rgb.shape
                            capacity = max(1, min(24, (32 * _MIB) // rgb.nbytes))
                            view, mapping = self._allocate(capacity * rgb.nbytes)
                            block = np.ndarray((capacity, *shape), dtype=np.uint8, buffer=view)
                        if shape != rgb.shape:
                            raise ValueError("Frame size changed")
                        block[len(rows)] = rgb
                        rows.append([stamp, frame.pts, frame.duration, frame.time_base.numerator,
                                     frame.time_base.denominator])
                        if len(rows) == capacity:
                            publish([mapping, shape, rows])
                            self.stats["cached"] += len(rows)
                            rows = []
                    if rows:
                        publish([mapping, shape, rows])
                        self.stats["cached"] += len(rows)
                    if not self.stats["cached"] or self.key != identity(self.path):
                        raise ValueError("Empty or changed clip")
                self.stats["state"] = "complete"
            except Exception as exc:
                self.stats.update(state="fallback", reason=type(exc).__name__)
            finally:
                publish(self.stats["state"])

    def close(self):
        self.stop.set()
        self.thread.join()
        for view in self.views:
            view.close()
        if self.shared:
            shutil.rmtree(self.shared, ignore_errors=True)
        shutil.rmtree(self.root, ignore_errors=True)


class FramePool:
    """Keep the current clip available to later research and export jobs."""
    def __init__(self):
        self.lock = threading.Lock()
        self.current = None
        self.readers = {}
        self.closed = False
        self.timer = None

    def _expire(self, session):
        with self.lock:
            if self.current is session and not self.readers.get(session, 0):
                self.current = None
                session.close()


    @contextmanager
    def use(self, path, existing_only=False):
        session = retired = None
        if os.getenv("GAZE_FRAME_CACHE", "1") != "0":
            try:
                key = identity(path)
                with self.lock:
                    if not self.closed:
                        if self.current and self.current.key == key:
                            session = self.current
                        elif not existing_only:
                            session = Session(path)
                            retired, self.current = self.current, session
                            if self.readers.get(retired, 0):
                                retired = None
                        if session:
                            if self.timer:
                                self.timer.cancel()
                                self.timer = None
                            self.readers[session] = self.readers.get(session, 0) + 1
            except OSError:
                session = None
        if retired:
            retired.close()
        if session:
            session.stats["peakReaders"] = max(session.stats.get("peakReaders", 0), self.readers[session])
        token = _current.set(session)
        try:
            yield session
        finally:
            _current.reset(token)
            with self.lock:
                if session:
                    self.readers[session] -= 1
                    if not self.readers[session]:
                        del self.readers[session]
                        if session is not self.current:
                            session.close()
                        else:
                            ttl = setting("GAZE_CACHE_TTL", 300)
                            self.timer = threading.Timer(ttl, self._expire, args=(session,))
                            self.timer.daemon = True
                            self.timer.start()

    def close(self):
        with self.lock:
            self.closed = True
            if self.timer:
                self.timer.cancel()
            old, self.current = self.current, None
            if old and not self.readers.get(old, 0):
                old.close()


def descriptor():
    raw = child_env().get("GAZE_FRAME_INDEX") or os.getenv("GAZE_FRAME_INDEX")
    return Path(raw) if raw else None


def _blocks(index):
    start = time.monotonic()
    with index.open(encoding="utf8") as src:
        partial = ""
        while True:
            part = src.readline()
            if not part:
                if time.monotonic() - start > 60:
                    return
                time.sleep(.005)
                continue
            partial += part
            if not partial.endswith("\n"):
                continue
            row = json.loads(partial)
            if isinstance(row, str):
                if row == "complete":
                    yield None
                return
            yield row
            start, partial = time.monotonic(), ""


def read_block(entry):
    import numpy as np
    mapping, shape, rows = entry
    view = _view(*mapping)
    frames = np.frombuffer(view, dtype=np.uint8).reshape(-1, *shape)
    return rows, frames


def pixels(rgb, gpu):
    if not gpu:
        return rgb
    import cv2
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2RGBA)


def cached_frames(index, gpu, fallback):
    last = -1
    try:
        for entry in _blocks(index):
            if entry is None:
                return
            rows, frames = read_block(entry)
            for row, rgb in zip(rows, frames):
                last = row[0]
                yield last, pixels(rgb, gpu)
    except (OSError, ValueError, BufferError):
        pass
    for stamp, rgb in fallback():
        if stamp > last:
            yield stamp, rgb


def completed_blocks(index):
    if not index:
        return None
    try:
        entries = list(_blocks(index))
        if entries and entries[-1] is None:
            return entries[:-1]
    except (OSError, ValueError):
        pass
    return None


def reverse(entries, samples, gpu):
    i = len(samples)
    for entry in reversed(entries):
        rows, frames = read_block(entry)
        for j in range(len(rows)-1, -1, -1):
            i -= 1
            if i < 0 or rows[j][0] != samples[i][0]:
                raise ValueError("Reverse frame timestamp mismatch")
            yield i, pixels(frames[j], gpu)
    if i:
        raise ValueError("Incomplete reverse cache")
