"""Local MediaPipe WebGL delegate for Windows, with no remote page or CDN."""
import hashlib
import json
import os
import re
import webbrowser
import secrets
import shutil
import struct
import sys
import subprocess
import tarfile
import threading
from contextlib import ExitStack, contextmanager
from pathlib import Path
from queue import Empty, Queue
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from time import perf_counter
from math import isfinite

from expressions import CHANNELS

VERSION = "1.4.0"
BUNDLE = f"tasks-vision-{VERSION}.tgz"
URL = "https://registry.npmjs.org/@mediapipe/tasks-vision/-/" + BUNDLE
SHA256 = "90c7f13f997d961821da79409f9bfa4c943641e5786d2142da26970a74adfae1"


class BrowserStartupError(RuntimeError):
    """The browser never connected to the private worker page."""


def browser_paths():
    override = os.environ.get("GAZE_GPU_BROWSER")
    if override:
        path = Path(override)
        resolved = str(path.resolve()) if path.is_file() else shutil.which(override)
        if not resolved:
            raise RuntimeError("GAZE_GPU_BROWSER does not identify an installed browser.")
        return [resolved]
    found = []
    for variable in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        if variable not in os.environ:
            continue
        for name in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe",
                     "Chromium/Application/chrome.exe", "Chromium/Application/chromium.exe",
                     "BraveSoftware/Brave-Browser/Application/brave.exe"):
            path = Path(os.environ[variable]) / name
            if path.is_file():
                found.append(str(path))
    found.extend(shutil.which(name) for name in ("chromium", "google-chrome", "msedge", "chrome", "brave"))
    return list(dict.fromkeys(p for p in found if p))


def assets(model_path):
    archive = model_path.with_name(BUNDLE)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
        raise ValueError("Invalid GPU runtime. Run Setup-Face-Analysis.cmd again.")
    files = {
        "": b'<!doctype html><meta charset="utf-8"><title>Gaze Review GPU worker</title>'
            b'<p id="status">Initializing local GPU worker. Keep this page open during analysis.</p>'
            b'<script type="module" src="worker.mjs"></script>',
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
    return _json_reply(connection.recv(timeout=timeout))


def _json_reply(payload):
    result = json.loads(payload)
    if "error" in result:
        raise RuntimeError(result["error"])
    return result


_FACE_HEADER = struct.Struct("<4s5Id")


def unpack_face(payload, task, timestamp):
    """Validate a dense WebGL response before exposing any coordinates."""
    import numpy as np

    if len(payload) < _FACE_HEADER.size:
        raise RuntimeError("Incomplete face header")
    magic, sent_task, stamp, count, matrix_n, scores_n, elapsed = _FACE_HEADER.unpack_from(payload)
    if (magic != b"GRF1" or task not in (0, 2, 3, 4) or sent_task != task or stamp != timestamp
            or count != 478 or matrix_n not in (0, 16) or scores_n not in (0, len(CHANNELS))
            or len(payload) != _FACE_HEADER.size + 4 * (3 * count + matrix_n + scores_n)
            or not isfinite(elapsed) or elapsed < 0):
        raise RuntimeError("Invalid or out-of-order GPU face reply")
    values = np.frombuffer(payload, dtype="<f4", offset=_FACE_HEADER.size)
    if not np.isfinite(values).all():
        raise RuntimeError("Non-finite GPU face reply")
    points = values[:3*count].reshape(count, 3).tolist()
    matrix = values[3*count:3*count+matrix_n].tolist()
    scores = values[3*count+matrix_n:].tolist()
    return {"dense": points, "matrix": matrix, "ms": elapsed,
            "blendshapes": list(zip(CHANNELS, scores))}


class WebTask:
    def __init__(self, connection, task):
        self.connection = connection
        self.task = task
        self.fresh = True
        self.pose_on_miss = None
        self.pending_pose = None
        self.pixel_bytes = self.result_bytes = self.calls = self.exchanges = 0
        self.web_ms = self.exchange_ms = 0.0

    def detect_for_video(self, rgba, timestamp_ms):
        if self.pending_pose is not None:
            stamp, result = self.pending_pose
            self.pending_pose = None
            if timestamp_ms != stamp or self.task != 1:
                raise RuntimeError("Out-of-order bundled pose")
            self.calls += 1
            self.web_ms += result["ms"]
            return self._convert(result)
        return self._exchange(rgba, timestamp_ms, self.task)[0]

    def detect_pair(self, rgba):
        """One crop upload and two ordered detections, original then mirror."""
        if self.task != 2:
            raise ValueError("Only crop retries accept mirrored pairs.")
        return self._exchange(rgba, 0, 4)

    def _exchange(self, rgba, timestamp_ms, task):
        import numpy as np

        height, width, channels = rgba.shape
        if channels != 4 or rgba.dtype != np.uint8:
            raise ValueError("The GPU worker expects an RGBA frame.")
        start = perf_counter()
        # The first frame of a new arm track must discard any previous
        # temporal state in this slot. Tasks 5–7 carry independent pixels.
        wire_task = task + 3 if self.fresh and 5 <= task <= 7 else task
        if task == 0 and self.pose_on_miss is not None:
            if self.pose_on_miss.pending_pose is not None:
                raise RuntimeError("Previous bundled pose was not consumed")
            wire_task = 11
        self.fresh = False
        header = struct.pack("<4I", wire_task, width, height, timestamp_ms)
        if task in (1, 3):
            # Pose and fresh face detection reuse the current frame in the worker.
            self.connection.send(header)
        else:
            pixels = memoryview(np.ascontiguousarray(rgba)).cast("B")
            self.connection.send([header, pixels])
            self.pixel_bytes += len(pixels)
        results = []
        for _ in range(2 if task == 4 else 1):
            payload = self.connection.recv(timeout=30)
            self.result_bytes += len(payload)
            result = (unpack_face(payload, task, timestamp_ms) if isinstance(payload, bytes)
                      else _json_reply(payload))
            self.web_ms += result["ms"]
            results.append(self._convert(result))
            if wire_task == 11 and not results[-1].face_landmarks:
                if result.get("time") != timestamp_ms or "pose" not in result:
                    raise RuntimeError("Missing or stale bundled pose")
                self.pose_on_miss.pending_pose = (timestamp_ms, result["pose"])
        self.exchange_ms += (perf_counter() - start) * 1000
        self.exchanges += 1
        self.calls += len(results)
        return results

    def _convert(self, result):
        import numpy as np

        if self.task in (1, 5, 6, 7):
            return SimpleNamespace(pose_landmarks=[
                [SimpleNamespace(x=x, y=y, visibility=v, presence=rest[0] if rest else None)
                 for x, y, v, *rest in pose]
                for pose in result["poses"]
            ], pose_world_landmarks=[
                [SimpleNamespace(x=x, y=y, z=z) for x, y, z in pose]
                for pose in result["world"]
            ])

        if "dense" in result:
            points = [SimpleNamespace(x=x, y=y, z=z) for x, y, z in result["dense"]]
        else:
            points = [None] * result["count"]
            for index, x, y, z in result["points"]:
                points[index] = SimpleNamespace(x=x, y=y, z=z)
        matrix = result.get("matrix")
        return SimpleNamespace(
            face_landmarks=[points] if points else [],
            face_blendshapes=[[SimpleNamespace(category_name=name, score=value)
                               for name, value in result["blendshapes"]]]
            if points and result.get("blendshapes") else [],
            # MediaPipe Web serializes the transformation in column-major order.
            facial_transformation_matrixes=[np.array(matrix).reshape(4, 4).T] if matrix else [],
        )

    def detect(self, image):
        return self.detect_for_video(image, 0)


PROFILE_CHANNELS = ("mouthSmileLeft","mouthSmileRight","eyeSquintLeft","eyeSquintRight",
                    "eyeBlinkLeft","eyeBlinkRight","jawOpen")


class ProfileGPU:
    """Full two-face IMAGE task. Never use the single-face video task for profiles."""
    def __init__(self, connection):
        self.connection = connection
        self.calls = 0

    def detect_rgb(self, crop):
        import cv2
        import numpy as np

        if crop.shape != (256,256,3) or crop.dtype != np.uint8:
            raise ValueError("Invalid side-view input.")
        self.calls += 1
        rgba = cv2.cvtColor(crop, cv2.COLOR_RGB2RGBA)
        self.connection.send([struct.pack("<4sI", b"GSP1", self.calls), memoryview(rgba).cast("B")])
        data = self.connection.recv(timeout=30)
        if isinstance(data, str):
            _json_reply(data)
            raise RuntimeError("Missing side-view response.")
        if len(data) < 12:
            raise RuntimeError("Truncated side-view response.")
        tag, sequence, faces = struct.unpack_from("<4sII", data)
        stride = 478*2 + len(PROFILE_CHANNELS)
        if (tag != b"GSP1" or sequence != self.calls or faces > 2 or
                len(data) != 12 + 4*faces*stride):
            raise RuntimeError("Incorrect or out-of-order side-view response.")
        arrays = np.frombuffer(data, dtype="<f4", offset=12).reshape(faces,stride)
        if not np.isfinite(arrays).all():
            raise RuntimeError("Non-finite side-view response.")
        result = SimpleNamespace(face_landmarks=[], face_blendshapes=[])
        for row in arrays:
            result.face_landmarks.append([SimpleNamespace(x=x,y=y)
                for x,y in row[:956].reshape(478,2).tolist()])
            result.face_blendshapes.append([SimpleNamespace(category_name=k,score=v)
                for k,v in zip(PROFILE_CHANNELS, row[956:].tolist())])
        return result


@contextmanager
def web_models(model_path, *, arms=False, profile=False):
    mode = os.environ.get("GAZE_GPU_MODE", "auto").lower()
    if mode not in ("auto", "headless", "window", "embedded", "tab"):
        raise RuntimeError("GAZE_GPU_MODE must be auto, headless, window, embedded or tab.")
    files = assets(model_path)
    if profile:
        if arms:
            raise ValueError("Profile and pose workers must be separate.")
        files.pop("pose.task", None)
        files["worker.mjs"] = b"globalThis.profileWorker = true;\n" + files["worker.mjs"]
    if arms:
        files.pop("face.task", None)
        files["worker.mjs"] = b"globalThis.armWorker = true;\n" + files["worker.mjs"]
    if mode in ("embedded", "tab"):
        review_origin = os.environ.get("GAZE_REVIEW_ORIGIN") if mode == "embedded" else None
        if mode == "embedded" and not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", review_origin or ""):
            raise RuntimeError("Embedded GPU mode requires the local review server. Use tab mode from the terminal.")
        def notify(url):
            if mode == "embedded":
                print(json.dumps({"gpuWorker": url}), flush=True)
            elif url:
                print("Open this local GPU worker in your browser if it does not open automatically:", url, flush=True)
                try:
                    webbrowser.open(url, new=2)
                except (OSError, webbrowser.Error):
                    print("Automatic browser opening failed. Open the local URL manually.", flush=True)
        with browser_session(files, None, notify=notify, review_origin=review_origin) as models:
            yield models
        return
    browsers = browser_paths()
    if not browsers:
        raise RuntimeError("Edge or Chrome unavailable")
    failures = []
    candidates = [(b, mode == "window") for b in browsers]
    with ExitStack() as stack:
        for browser, window in candidates:
            label = f"{Path(browser).name} ({'window' if window else 'headless'})"
            try:
                models = stack.enter_context(browser_session(files, browser, window=window))
            except (OSError, RuntimeError, TimeoutError, EOFError) as exc:
                message = f"{label}: {str(exc) or type(exc).__name__}"
                failures.append(message)
                print(message, file=sys.stderr)
                # Only retry a startup failure. Changing window mode cannot
                # establish hardware support if WebGL already rejected it.
                if isinstance(exc, BrowserStartupError) and mode == "auto" and not window and sys.platform == "win32":
                    candidates.append((browser, True))
                continue
            yield models
            return
    raise RuntimeError(" | ".join(failures))


def browser_command(browser, profile, address, window, log):
    mode = ["--app=" + address] if window else ["--headless"]
    return [browser, *mode, "--enable-gpu", "--force_high_performance_gpu",
            "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
            "--disable-extensions", "--enable-logging", "--log-file=" + str(log),
            "--user-data-dir=" + str(profile), *([] if window else [address])]


def startup_details(process, seen, logs, profile, prefix):
    # Keep the diagnostic short and omit the temporary profile and worker URL.
    entries = []
    for log in logs:
        try:
            with log.open("rb") as stream:
                stream.seek(0, 2)
                stream.seek(max(0, stream.tell() - 8192))
                lines = stream.read().decode("utf-8", errors="replace").splitlines()
        except OSError:
            continue
        entries.extend(line.strip() for line in lines if "ERROR" in line or "FATAL" in line)
    last = entries[-1] if entries else ""
    last = last.replace(str(profile), "<profile>").replace(prefix, "/<worker>/")
    stage = "WebSocket requested" if "frames" in seen else (
        "worker script served" if "worker.mjs" in seen else "page served" if "" in seen else "no page request")
    return f"No local worker connection in 25 s (exit {process.poll()}, {stage})" + (
        f"; browser log: {last[-220:]}" if last else "")

@contextmanager
def browser_session(files, browser, window=False, notify=None, review_origin=None):
    from websockets.sync.server import serve
    from websockets.exceptions import WebSocketException

    ancestors = review_origin or "'none'"
    prefix = "/" + secrets.token_urlsafe(32) + "/"
    connected = Queue()
    done = threading.Event()
    seen = set()

    def handle(connection):
        connected.put(connection)
        done.wait()

    def resource(connection, request):
        if request.headers.get("Host") != host or not request.path.startswith(prefix):
            return connection.respond(404, "Unknown asset")
        name = request.path[len(prefix):]
        if name == "frames" and request.headers.get("Origin") == origin:
            seen.add(name)
            return None
        if name not in files:
            return connection.respond(404, "Unknown asset")
        seen.add(name)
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
            f"connect-src 'self' ws://{host}; worker-src 'self' blob:; "
            f"frame-ancestors {ancestors}"
        )
        return response

    with TemporaryDirectory(ignore_cleanup_errors=True) as profile, serve(
        handle, "127.0.0.1", 0, process_request=resource, compression=None, close_timeout=1
    ) as server:
        host = f"127.0.0.1:{server.socket.getsockname()[1]}"
        origin = "http://" + host
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        profile = Path(profile)
        browser_log = profile / "browser.log"
        stderr_log = profile / "stderr.log"
        url = origin + prefix
        try:
            if notify is not None:
                try:
                    notify(url)
                    try:
                        connection = connected.get(timeout=60)
                        renderer = receive(connection, 60)["renderer"]
                    except Empty as exc:
                        stage = "page requested" if "" in seen else "no page request"
                        raise BrowserStartupError(f"Local browser worker did not connect in 60 s ({stage}).") from exc
                    except WebSocketException as exc:
                        raise RuntimeError(f"Worker disconnected during initialization ({exc})") from exc
                    yield (WebTask(connection, 0), WebTask(connection, 1), WebTask(connection, 2), renderer)
                finally:
                    done.set()
                    notify(None)
                return
            command = browser_command(browser, profile, url, window, browser_log)
            with stderr_log.open("wb") as diagnostics, subprocess.Popen(
                command, stdout=subprocess.DEVNULL, stderr=diagnostics
            ) as process:
                try:
                    try:
                        connection = connected.get(timeout=25)
                        renderer = receive(connection, 60)["renderer"]
                    except Empty as exc:
                        raise BrowserStartupError(startup_details(
                            process, seen, (browser_log, stderr_log), profile, prefix
                        )) from exc
                    except WebSocketException as exc:
                        raise RuntimeError(f"Worker disconnected during initialization ({exc})") from exc
                    yield (WebTask(connection, 0), WebTask(connection, 1), WebTask(connection, 2), renderer)
                finally:
                    done.set()
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()
        finally:
            done.set()
            server.shutdown()
            thread.join(timeout=5)


if __name__ == "__main__":
    # A model initialization probe without a recording or MediaPipe Python.
    model = Path(__file__).resolve().parent / "models" / "face_landmarker.task"
    if os.environ.get("GAZE_GPU_MODE", "auto").lower() in ("auto", "embedded"):
        os.environ["GAZE_GPU_MODE"] = "tab"
    with web_models(model) as tasks:
        print("GPU initialized:", tasks[-1])
