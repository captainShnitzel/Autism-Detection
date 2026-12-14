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
from contextlib import contextmanager
from pathlib import Path
from queue import Queue
from tempfile import TemporaryDirectory
from types import SimpleNamespace

BUNDLE = "tasks-vision-0.10.35.tgz"
URL = "https://registry.npmjs.org/@mediapipe/tasks-vision/-/" + BUNDLE
SHA256 = "84597a25e13d123b5f4cbe768bb72e97a2c28c7a465f0ace287d8cbe5246bff0"


def browser_path():
    for variable in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        if variable not in os.environ:
            continue
        for name in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"):
            path = Path(os.environ[variable]) / name
            if path.is_file():
                return str(path)
    return shutil.which("chromium") or shutil.which("google-chrome")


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

    def detect_for_video(self, image, timestamp_ms):
        import cv2
        import numpy as np

        rgba = cv2.cvtColor(image.numpy_view(), cv2.COLOR_RGB2RGBA)
        height, width = rgba.shape[:2]
        header = struct.pack("<4I", self.task, width, height, timestamp_ms)
        self.connection.send(header + rgba.tobytes())
        result = receive(self.connection, 15)

        def points(values):
            return [SimpleNamespace(x=x, y=y) for x, y in values]

        if self.task == 1:
            return SimpleNamespace(pose_landmarks=[points(p) for p in result["poses"]])
        matrix = result.get("matrix")
        return SimpleNamespace(
            face_landmarks=[points(result["points"])] if result.get("points") else [],
            # MediaPipe Web serializes the transformation in column-major order.
            facial_transformation_matrixes=[np.array(matrix).reshape(4, 4).T] if matrix else [],
        )

    def detect(self, image):
        return self.detect_for_video(image, 0)


@contextmanager
def web_models(model_path):
    from websockets.sync.server import serve

    browser = browser_path()
    if not browser:
        raise RuntimeError("Edge or Chrome unavailable")
    files = assets(model_path)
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
        command = [browser, "--headless=new", "--enable-gpu", "--no-first-run",
                   "--disable-background-networking", "--disable-extensions",
                   "--user-data-dir=" + profile, origin + prefix]
        with subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
            try:
                connection = connected.get(timeout=12)
                renderer = receive(connection, 30)["renderer"]
                yield (WebTask(connection, 0), WebTask(connection, 1), WebTask(connection, 2), renderer)
            finally:
                done.set()
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
