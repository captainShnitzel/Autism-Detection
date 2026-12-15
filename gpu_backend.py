"""Local MediaPipe WebGL delegate for Windows, with no remote page or CDN."""
import hashlib
import json
import os
import secrets
import shutil
import struct
import subprocess
import tarfile
import threading
from contextlib import ExitStack, contextmanager
from pathlib import Path
from queue import Empty, Queue
from tempfile import TemporaryDirectory
from types import SimpleNamespace

VERSION = "1.4.0"
BUNDLE = f"tasks-vision-{VERSION}.tgz"
URL = "https://registry.npmjs.org/@mediapipe/tasks-vision/-/" + BUNDLE
SHA256 = "90c7f13f997d961821da79409f9bfa4c943641e5786d2142da26970a74adfae1"


def browser_paths():
    found = []
    for variable in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        if variable not in os.environ:
            continue
        for name in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"):
            path = Path(os.environ[variable]) / name
            if path.is_file():
                found.append(str(path))
    found.extend(shutil.which(name) for name in ("chromium", "google-chrome"))
    return list(dict.fromkeys(p for p in found if p))


def assets(model_path):
    archive = model_path.with_name(BUNDLE)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
        raise ValueError("Invalid GPU runtime. Run Setup-Face-Analysis.cmd again.")
    files = {
        "": b'<!doctype html><script type="module" src="worker.mjs"></script>',
        "worker.mjs": Path(__file__).with_name("gpu_worker.mjs").read_bytes(),
        "face.task": model_path.read_bytes(),
        "pose.task": model_path.with_name("pose_landmarker_lite.task").read_bytes(),
    }
    with tarfile.open(archive) as package:
        for member in package:
            name = member.name.removeprefix("package/")
            if name == "vision_bundle.mjs" or name.startswith("wasm/"):
                stream = package.extractfile(member) if member.isfile() else None
                if stream:
                    files[name] = stream.read()
    return files


def receive(connection, timeout):
    result = json.loads(connection.recv(timeout=timeout))
    if "error" in result:
        raise RuntimeError(result["error"])
    return result


class WebTask:
    def __init__(self, connection, task):
        self.connection = connection
        self.task = task
        self.pixel_bytes = 0
        self.web_ms = 0.0

    def detect_for_video(self, rgba, timestamp_ms):
        import numpy as np

        height, width, channels = rgba.shape
        if channels != 4 or rgba.dtype != np.uint8:
            raise ValueError("The GPU worker expects an RGBA frame.")
        header = struct.pack("<4I", self.task, width, height, timestamp_ms)
        if self.task == 1:
            # Pose follows a primary miss. Reuse that exact image in the worker.
            self.connection.send(header)
        else:
            pixels = memoryview(np.ascontiguousarray(rgba)).cast("B")
            self.connection.send([header, pixels])
            self.pixel_bytes += len(pixels)
        result = receive(self.connection, 30)
        self.web_ms += result["ms"]
        if self.task == 1:
            return SimpleNamespace(pose_landmarks=[
                [SimpleNamespace(x=x, y=y, visibility=v) for x, y, v in pose]
                for pose in result["poses"]
            ], pose_world_landmarks=[
                [SimpleNamespace(x=x, y=y, z=z) for x, y, z in pose]
                for pose in result["world"]
            ])

        # Preserve MediaPipe's original indices and relative depth for dense registration.
        points = [None] * result["count"]
        for index, x, y, z in result["points"]:
            points[index] = SimpleNamespace(x=x, y=y, z=z)
        matrix = result.get("matrix")
        return SimpleNamespace(
            face_landmarks=[points] if points else [],
            # MediaPipe Web serializes the transformation in column-major order.
            facial_transformation_matrixes=[np.array(matrix).reshape(4, 4).T] if matrix else [],
        )

    def detect(self, image):
        return self.detect_for_video(image, 0)


@contextmanager
def web_models(model_path):
    browsers = browser_paths()
    if not browsers:
        raise RuntimeError("Edge or Chrome unavailable")
    files = assets(model_path)
    failures = []
    with ExitStack() as stack:
        for browser in browsers:
            try:
                models = stack.enter_context(browser_session(files, browser))
            except (OSError, RuntimeError, TimeoutError, EOFError) as exc:
                failures.append(f"{Path(browser).name}: {str(exc) or type(exc).__name__}")
                continue
            yield models
            return
    raise RuntimeError(" | ".join(failures))


@contextmanager
def browser_session(files, browser):
    from websockets.sync.server import serve
    from websockets.exceptions import WebSocketException

    prefix = "/" + secrets.token_urlsafe(32) + "/"
    connected = Queue()
    done = threading.Event()

    def handle(connection):
        connected.put(connection)
        done.wait()

    def resource(connection, request):
        if request.headers.get("Host") != host or not request.path.startswith(prefix):
            return connection.respond(404, "Unknown asset")
        name = request.path[len(prefix):]
        if name == "frames" and request.headers.get("Origin") == origin:
            return None
        if name not in files:
            return connection.respond(404, "Unknown asset")
        body = files[name]
        mime = {".wasm": "application/wasm", ".js": "text/javascript", ".mjs": "text/javascript",
                ".task": "application/octet-stream"}.get(Path(name).suffix, "text/html")
        response = connection.respond(200, "")
        response.body = body
        for key, value in (("Content-Type", mime), ("Content-Length", str(len(body)))):
            del response.headers[key]
            response.headers[key] = value
        response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; "
            f"connect-src 'self' ws://{host}; worker-src 'self' blob:"
        )
        return response

    with TemporaryDirectory(ignore_cleanup_errors=True) as profile, serve(
        handle, "127.0.0.1", 0, process_request=resource, compression=None, close_timeout=1
    ) as server:
        host = f"127.0.0.1:{server.socket.getsockname()[1]}"
        origin = "http://" + host
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        command = [browser, "--headless=new", "--enable-gpu", "--force_high_performance_gpu", "--no-first-run",
                   "--disable-background-networking", "--disable-extensions",
                   "--user-data-dir=" + profile, origin + prefix]
        with subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
            try:
                try:
                    connection = connected.get(timeout=25)
                    renderer = receive(connection, 60)["renderer"]
                except Empty as exc:
                    raise RuntimeError(f"No local worker connection in 25 s (exit {process.poll()})") from exc
                except WebSocketException as exc:
                    raise RuntimeError(f"Worker disconnected during initialization ({exc})") from exc
                yield (WebTask(connection, 0), WebTask(connection, 1), WebTask(connection, 2), renderer)
            finally:
                done.set()
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
