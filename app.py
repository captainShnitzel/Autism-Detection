import argparse
import base64
from io import BytesIO
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from face_analysis import GAZE_TRACK_VERSION, MODEL_PATH, requested_passes, run_face_worker, setup_available
from limb_review import OVERLAY_VERSION, arm_regions
from expression_profile import PROFILE_VERSION
from projects import ProjectError, Projects, VIDEO_TYPES, file_identity
from clinician.batch import BatchSources, queue_status
from video_export import VideoExports
import research_worker
import scheduler
from load_monitor import LoadMonitor
from frame_store import FramePool, current_stats
import arm_worker


WEB = Path(__file__).resolve().parent / "web"
ASSETS = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
          "/export.mjs": ("export.mjs", "text/javascript"),
          "/batch.mjs": ("batch.mjs", "text/javascript"),
          "/annotations.mjs": ("annotations.mjs", "text/javascript"),
          "/comparison.mjs": ("comparison.mjs", "text/javascript"),
          "/stabilize.mjs": ("stabilize.mjs", "text/javascript"),
          "/review.mjs": ("review.mjs", "text/javascript"),
          "/smiles.mjs": ("smiles.mjs", "text/javascript"),
          "/smile-worker.mjs": ("smile-worker.mjs", "text/javascript"),
          "/parallel.mjs": ("parallel.mjs", "text/javascript"),
          "/gaze-summary.mjs": ("gaze-summary.mjs", "text/javascript"),
          "/overlay.mjs": ("overlay.mjs", "text/javascript"),
          "/scene-review.mjs": ("scene-review.mjs", "text/javascript"),
          "/scene-panel.mjs": ("scene-panel.mjs", "text/javascript"),
          "/clinical.mjs": ("clinical.mjs", "text/javascript"),
          "/clinical-panel.mjs": ("clinical-panel.mjs", "text/javascript"),
          "/regions.mjs": ("regions.mjs", "text/javascript"),
          "/movement.mjs": ("movement.mjs", "text/javascript"),
          "/arm-panel.mjs": ("arm-panel.mjs", "text/javascript"),
          "/turns.mjs": ("turns.mjs", "text/javascript"),
          "/intervals.mjs": ("intervals.mjs", "text/javascript"),
          "/framescore.mjs": ("framescore.mjs", "text/javascript"),
          "/eyelids.mjs": ("eyelids.mjs", "text/javascript"),
          "/directions.mjs": ("directions.mjs", "text/javascript"),
          "/fusion.mjs": ("fusion.mjs", "text/javascript"),
          "/motion.mjs": ("motion.mjs", "text/javascript"),
          "/engagement.mjs": ("engagement.mjs", "text/javascript"),
          "/validation.mjs": ("validation.mjs", "text/javascript"),
          "/diagnostics.mjs": ("diagnostics.mjs", "text/javascript"),
          "/app.mjs": ("app.mjs", "text/javascript"), "/metrics.mjs": ("metrics.mjs", "text/javascript"),
          "/charts.mjs": ("charts.mjs", "text/javascript"), "/gaze.mjs": ("gaze.mjs", "text/javascript")}
PICKER = """
import sys
import tkinter as tk
from pathlib import Path
from tkinter import filedialog
root = tk.Tk()
root.withdraw()
root.attributes('-topmost', True)
if len(sys.argv) == 2 and sys.argv[1] == "--folder":
    print(filedialog.askdirectory(title="Folder with original recordings", mustexist=True))
elif len(sys.argv) > 1:
    source = Path(sys.argv[1])
    filename = ('review-' + sys.argv[2] + '.mp4' if len(sys.argv) > 2
                else source.stem + '-overlay.mp4')
    print(filedialog.asksaveasfilename(parent=root, title='Save video with overlay',
          initialdir=str(source.parent), initialfile=filename,
          filetypes=[('MP4 video', '*.mp4')], defaultextension='.mp4', confirmoverwrite=True))
else:
    print(filedialog.askopenfilename(title='Open local recording',
          filetypes=[('Video', ('*.mp4', '*.m4v', '*.mov', '*.webm')), ('All files', '*')]))
root.destroy()
"""


class Analysis:
    def __init__(self, projects, model, origin=None):
        self.frames = FramePool()
        self.scheduler = scheduler.Scheduler()
        self.projects = projects
        self.model = model
        self.origin = origin
        self.lock = threading.Lock()
        self.active = None
        self.states = {}
        self.scene_states = {}
        self.scene_active = None
        self.movements = {}
        self.motion_active = None
        self.profile_trials = {}
        self.trial_active = None
        self.finished = threading.Condition(self.lock)

    def status(self, project_id):
        project = self.projects.read(project_id)
        with self.lock:
            status = self.states.get(project_id, {"phase": "idle"}).copy()
        summary = project["analysis"] or {}
        preference = os.environ.get("GAZE_DEVICE", "auto").lower()
        if (status["phase"] == "idle"
                and summary.get("gazeTrackVersion") == GAZE_TRACK_VERSION
                and summary.get("passes", 2) == requested_passes()
                and summary.get("devicePreference") == preference):
            status = {"phase": "ready", "summary": summary}
        return status

    def start(self, project_id, force=False):
        status = self.status(project_id)
        if status["phase"] == "running" or (not force and status["phase"] == "ready"):
            return status
        if not setup_available(self.model):
            raise ProjectError("Run Setup-Face-Analysis.cmd, then restart Gaze Review.")
        path, _, identity = self.projects.video(project_id)
        with self.lock:
            if self.active == project_id:
                return self.states.get(project_id, status).copy()
            if not force and self.states.get(project_id, {}).get("phase") == "ready":
                return self.states[project_id].copy()
            if self.active is not None or self.motion_active or self.scene_active or self.trial_active:
                return {"phase": "waiting"}
            self.active = project_id
            self.scene_states.pop(project_id, None)
            self.states[project_id] = {"phase": "running", "passes": requested_passes(), "positionMs": 0, "percent": 0}
        self.scheduler.submit("face", project_id, self.run, project_id, path, identity)
        return self.status(project_id)

    def start_scene(self, project_id, options):
        """Start one model pass per clip. A saved visible-caregiver setup keeps its roles."""
        path, _, identity = self.projects.video(project_id)
        current = self.status(project_id)
        automatic = options.get("automatic") is True
        previous = current.get("summary") or self.projects.read(project_id)["analysis"] or {}
        saved = previous.get("sceneRun") or {}
        upgrade = None
        with self.lock:
            current = self.states.get(project_id, current)
            if self.scene_active == project_id:
                return self.scene_states[project_id].copy()
            if (self.trial_active or self.scene_active or self.active not in (None, project_id)
                    or self.motion_active not in (None, project_id)
                    or current["phase"] not in (("running", "ready") if automatic else ("ready",))):
                raise ProjectError("Start this clip first and wait for other clips to finish.", 409)
            if automatic:
                saved = current.get("summary", {}).get("sceneRun") or saved
                if current["phase"] == "ready" and research_worker.reusable(saved, current["summary"]):
                    if "actionSources" in saved:
                        status = {"phase": "ready", "result": saved, "cached": True}
                        self.scene_states[project_id] = status
                        return status
                    # Earlier mesh runs lack box fallback. Refresh only expressions
                    # if we can verify the old gaze outputs against the new detections.
                    upgrade = saved
                options = {"mode": "camera", "backend": "pyafar"}
                if saved.get("cameraTarget"):
                    options["cameraTarget"] = True
                elif saved.get("mode") == "visible" and not saved.get("autoFocus"):
                    options.update(mode="visible", infant=saved.get("infantRegion"),
                                   caregiver=saved.get("caregiverRegion"))
            elif options.get("mode") == "camera":
                options = {**options, "cameraTarget": True}
            try:
                args = research_worker.command(path, options)
            except (ImportError, ValueError) as exc:
                if automatic:
                    status = ({"phase": "ready", "result": upgrade, "cached": True}
                              if upgrade else {"phase": "unavailable", "message": str(exc)})
                    self.scene_states[project_id] = status
                    return status
                raise ProjectError(str(exc)) from exc
            self.scene_active = project_id
            status = {"phase":"running", "percent":0}
            self.scene_states[project_id] = status
        self.scheduler.submit("research", project_id, self.run_scene, project_id, path, identity, args, current, upgrade)
        return status

    def _attach(self, project_id, path, identity, current, key, result):
        # Both workers can finish before the face pass or race each other. Merge
        # under the same lock so neither can write an old copy of the summary.
        with self.finished:
            self.finished.wait_for(lambda: self.states.get(project_id, current)["phase"] != "running")
            latest = self.states.get(project_id, current)
            if latest["phase"] != "ready":
                raise ValueError("Face tracking failed. Retry clip analysis.")
            summary = latest["summary"]
            if file_identity(path) != identity or result["frames"] != summary["processed"]:
                raise ValueError("The measurements do not match this recording. Reopen the video.")
            updated = {**summary, key: result}
            scheduler.checkpoint()
            self.projects.save_track(project_id, updated, self.projects.track(project_id))
            self.states[project_id] = {"phase":"ready", "summary":updated}

    def scene_status(self, project_id):
        with self.lock:
            return self.scene_states.get(project_id, {"phase":"idle"})

    def run_scene(self, project_id, path, identity, args, current, upgrade=None):
        def report(ms, duration):
            with self.lock:
                self.scene_states[project_id] = {
                    "phase":"running", "percent":min(99,round(100*ms/duration)) if duration else None}
        status = {"phase":"error", "message":"Model evidence could not be saved."}
        try:
            started = time.monotonic()
            with self.frames.use(path):
                result = research_worker.analyze(args, report, upgrade)
                result["frameCache"] = current_stats()
                result["scheduler"] = scheduler.metrics()
                result["elapsedSeconds"] = round(time.monotonic()-started, 3)
            report(99, 100)
            self._attach(project_id, path, identity, current, "sceneRun", result)
            status = {"phase":"ready", "result":result}
        except Exception as exc:
            status = {"phase":"error", "message":str(exc) or "Model analysis failed."}
        finally:
            with self.lock:
                self.scene_states[project_id] = status
                self.scene_active = None

    def movement_status(self, project_id):
        with self.lock:
            return self.movements.get(project_id, {"phase": "idle"}).copy()

    def start_movement(self, project_id, options):
        """Run a separate worker while the face pass is decoding the same clip."""
        path, _, identity = self.projects.video(project_id)
        current = self.status(project_id)
        if current["phase"] not in ("ready", "running"):
            raise ProjectError("Start the clip analysis before tracking arms.", 409)
        previous = current.get("summary") or self.projects.read(project_id)["analysis"] or {}
        saved = previous.get("limbs") or {}
        automatic = options.get("automatic") is True
        refresh = None
        # On a new pass, rediscover an automatic area. Keep explicit selections.
        reuse = current["phase"] == "ready" and saved.get("overlayVersion") == OVERLAY_VERSION
        selection = saved if automatic else options
        if automatic and saved.get("selection") == "auto" and not reuse:
            selection = {}
        discover = automatic and saved.get("selection") != "full"
        try:
            body, head = arm_regions(selection.get("body"), selection.get("head"))
        except (ValueError, OverflowError) as exc:
            raise ProjectError(str(exc)) from exc
        with self.lock:
            if self.trial_active:
                raise ProjectError("The side-view GPU comparison is running.", 409)
            if self.motion_active == project_id:
                return self.movements[project_id].copy()
            if self.scene_active not in (None, project_id) or self.motion_active or (self.active and (self.active != project_id or
                                                       self.states.get(project_id, current)["phase"] != "running")):
                raise ProjectError("Another analysis is in progress.", 409)
            if (current["phase"] == "ready" and saved.get("overlayVersion") == OVERLAY_VERSION
                    and isinstance(saved.get("joints"), dict) and not options.get("force")
                    and (not saved.get("profileMs") or "profileReview" in saved)
                    and (saved.get("body"), saved.get("head")) == (body, head)):
                profile = saved.get("profileReview")
                if (automatic and body and head and profile and saved.get("durationMs") and
                        (profile.get("skipped") or profile.get("error") or
                         profile.get("version") != PROFILE_VERSION)):
                    refresh = saved
                else:
                    self.movements[project_id] = {"phase": "ready", "result": saved, "cached": True}
                    return self.movements[project_id].copy()
            self.motion_active = project_id
            self.movements[project_id] = {"phase": "running", "positionMs": 0, "percent": 0}
        self.scheduler.submit("arms", project_id, self.run_movement, project_id, path, identity, body, head, current, discover, refresh)
        return self.movement_status(project_id)

    def trial_status(self, project_id):
        with self.lock:
            return self.profile_trials.get(project_id, {"phase":"idle"}).copy()

    def start_trial(self, project_id):
        """Compare the same recording and regions. Never attach trial results."""
        path, _, identity = self.projects.video(project_id)
        current = self.status(project_id)
        saved = current.get("summary", {}).get("limbs") or {}
        review = saved.get("profileReview")
        if (current["phase"] != "ready" or not saved.get("head") or not saved.get("body")
                or not review or "candidates" not in review or review.get("skipped") or review.get("error")):
            raise ProjectError("Finish a full side-view analysis first.", 409)
        with self.lock:
            if self.active or self.motion_active or self.scene_active or self.trial_active:
                raise ProjectError("Wait until the current analysis is complete.", 409)
            self.trial_active = project_id
            self.profile_trials[project_id] = {"phase":"running", "positionMs":0,
                                               "percent":96, "durationMs":saved["durationMs"]}
        self.scheduler.submit("arms",project_id,self.run_trial,project_id,path,identity,saved)
        return self.trial_status(project_id)

    def run_trial(self, project_id, path, identity, saved):
        def report(packet):
            with self.lock:
                self.profile_trials[project_id].update(packet)

        try:
            model = self.model.with_name("pose_landmarker_lite.task")
            with self.frames.use(path):
                trial = arm_worker.compare_profile(path, model, saved, self.origin, report)
            scheduler.checkpoint()
            if file_identity(path) != identity:
                raise ValueError("Recording changed. Reopen the original.")
            final = {"phase":"ready", "comparison":trial}
        except Exception as error:
            final = {"phase":"error", "message":str(error) or "GPU comparison unavailable."}
        with self.lock:
            self.profile_trials[project_id] = final
            self.trial_active = None

    def run_movement(self, project_id, path, identity, body, head, current, discover, refresh=None):
        def report(packet):
            with self.lock:
                self.movements[project_id].update(packet)

        try:
            started = time.monotonic()
            with self.frames.use(path):
                model = self.model.with_name("pose_landmarker_lite.task")
                limbs = refresh or arm_worker.run(path, model, body, head, self.origin, report, discover)
                if refresh or limbs.pop("profilePending", False):
                    limbs = arm_worker.refresh_profile(path, model, limbs, report)
            limbs["scheduler"] = scheduler.metrics()
            limbs["elapsedSeconds"] = round(time.monotonic()-started, 2)
            report({"percent": 99, "gpuWorker": None})
            self._attach(project_id, path, identity, current, "limbs", limbs)
            final = {"phase": "ready", "result": limbs}
        except Exception as exc:
            final = {"phase": "error", "message": str(exc) or "Arm analysis failed."}
        with self.lock:
            self.movements[project_id] = final
            self.motion_active = None

    def run(self, project_id, path, identity):
        def progress(position, percent):
            with self.lock:
                self.states[project_id].update(positionMs=position, percent=percent)

        def gpu_worker(url):
            with self.lock:
                self.states[project_id]["gpuWorker"] = url

        try:
            started = time.monotonic()
            with self.frames.use(path), LoadMonitor() as monitor:
                summary, track = run_face_worker(path, self.model, progress,
                                                 gpu_worker=gpu_worker, review_origin=self.origin)
                summary["frameCache"] = current_stats()
            summary["scheduler"] = scheduler.metrics()
            summary["systemLoad"] = monitor.report()
            summary["elapsedSeconds"] = round(time.monotonic() - started, 2)
            if file_identity(path) != identity:
                raise ValueError("The video changed during analysis. Open the source video again.")
            scheduler.checkpoint()
            self.projects.save_track(project_id, summary, track)
            status = {"phase": "ready", "summary": summary}
        except Exception as error:
            status = {"phase": "error", "message": f"Gaze analysis failed. {error}"}
        finally:
            with self.finished:
                self.states[project_id] = status
                self.active = None
                self.finished.notify_all()


def select_video(save_for=None, comparison_id=None, *, folder=False):
    command = [sys.executable, "-c", PICKER]
    if folder:
        command.append("--folder")
    elif save_for is not None:
        command.append(str(save_for))
        if comparison_id:
            command.append(comparison_id)
    result = subprocess.run(command, capture_output=True,
                            encoding="utf-8", env={**os.environ, "PYTHONUTF8": "1"})
    if result.returncode:
        if folder:
            raise ProjectError("The folder picker could not open. Check that Python has Tk installed.")
        if save_for is not None:
            raise ProjectError("Could not open Save As. Check that Python has Tk installed.")
        raise ProjectError("The file picker could not open. Use the video path field instead.")
    return result.stdout.rstrip("\r\n")


class ReviewServer(ThreadingHTTPServer):
    def server_close(self):
        super().server_close()
        if hasattr(self, "analysis"):
            self.analysis.scheduler.close()
            self.analysis.frames.close()

    def __init__(self, projects, model, port):
        super().__init__(("127.0.0.1", port), Handler)
        self.projects = projects
        self.origin = f"http://127.0.0.1:{self.server_port}"
        self.analysis = Analysis(projects, model, self.origin)
        self.batch = BatchSources(projects)
        self.exports = VideoExports(self.analysis, select_video)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def check_origin(self):
        expected_host = self.server.origin.removeprefix("http://")
        if self.headers.get("Host") != expected_host:
            raise ProjectError("Open Gaze Review using the local address printed by the launcher.", 403)
        origin = self.headers.get("Origin")
        if origin and origin != self.server.origin:
            raise ProjectError("Use this app from its local review page.", 403)

    def headers_for(self, status, content_type, length, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-src http://127.0.0.1:*; frame-ancestors 'none'; object-src 'none'")
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()

    def send_data(self, data, content_type, status=200, extra=None):
        self.headers_for(status, content_type, len(data), extra)
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_json(self, payload, status=200):
        self.send_data(json.dumps(payload).encode(), "application/json", status)

    def body(self):
        if self.headers.get_content_type() != "application/json":
            raise ProjectError("Expected a JSON request.", 415)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4_000_000:
                raise ProjectError("The request was empty or too large.", 413)
            data = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeError) as error:
            raise ProjectError("Invalid JSON request.") from error
        if not isinstance(data, dict):
            raise ProjectError("Expected an object.")
        return data

    def do_GET(self):
        self.handle_request()

    def do_HEAD(self):
        self.handle_request()

    def do_POST(self):
        self.handle_request()

    def handle_request(self):
        try:
            self.check_origin()
            address = urlsplit(self.path)
            project_id = parse_qs(address.query).get("id", [""])[0]
            if self.command == "POST":
                self.write_route(address.path, project_id, self.body())
            else:
                self.read_route(address.path, project_id)
        except ProjectError as error:
            self.send_json({"error": str(error)}, error.status)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except (OSError, sqlite3.Error) as error:
            print(f"Gaze Review: {error}", file=sys.stderr)
            self.send_json({"error": "Could not access the local project or video."}, 500)

    def write_route(self, route, project_id, data):
        projects = self.server.projects
        if route == "/api/open":
            path = data.get("path", "")
            if isinstance(path, str):
                path = path.strip().removeprefix('"').removesuffix('"')
            self.send_json(projects.open(path))
        elif route == "/api/cancel":
            self.send_json({"cancelled": self.server.analysis.scheduler.cancel(project_id)})
        elif route == "/api/scene":
            self.send_json(self.server.analysis.start_scene(project_id, data))
        elif route == "/api/movement":
            self.send_json(self.server.analysis.start_movement(project_id, data))
        elif route == "/api/profile-trial":
            self.send_json(self.server.analysis.start_trial(project_id))
        elif route == "/api/annotations":
            # Only the workbook chosen in the tab is read. Never accept a path.
            try:
                from clinician_reference import read_workbook
                data_bytes = base64.b64decode(data["workbook"], validate=True)
                records = read_workbook(BytesIO(data_bytes))
            except ValueError as exc:
                raise ProjectError(str(exc)) from exc
            except Exception as exc:
                raise ProjectError("Choose a valid .xlsx clinician workbook.") from exc
            self.send_json({"rows": list(records.items())})
        elif route == "/api/select":
            path = select_video()
            self.send_json(projects.open(path) if path else None)
        elif route == "/api/export":
            self.send_json(self.server.exports.handle(project_id, data))
        elif route in ("/api/batch/find", "/api/batch/link"):
            if self.headers.get("Origin") != self.server.origin:
                raise ProjectError("Use the local analysis window.", 403)
            if route == "/api/batch/find":
                choose = (lambda: select_video(folder=True)) if data.get("browse") is True else None
                self.send_json(self.server.batch.find(data.get("ids"), choose))
            else:
                self.send_json(self.server.batch.link(project_id))
        elif route == "/api/clinician":
            # Only this loopback, host-checked API may assign or withdraw a video.
            from clinician.media import local_action
            self.send_json(local_action(projects, project_id, data))
        elif route == "/api/response-sheet":
            from response_sheet import response_sheet
            projects.read(project_id)
            self.send_data(response_sheet(project_id, data),
                           "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        elif route == "/api/review":
            self.send_json(projects.save_review(project_id, data.get("revision"), data.get("review")))
        elif route == "/api/analysis":
            self.send_json(self.server.analysis.start(project_id, force=data.get("force") is True))
        else:
            raise ProjectError("Page not found.", 404)

    def read_route(self, route, project_id):
        projects = self.server.projects
        if route in ASSETS:
            filename, content_type = ASSETS[route]
            self.send_data((WEB / filename).read_bytes(), f"{content_type}; charset=utf-8")
        elif route == "/api/batch/inventory":
            self.send_json(self.server.batch.inventory())
        elif route == "/api/batch/queue":
            self.send_json(queue_status(self.server.batch.root))
        elif route == "/api/projects":
            self.send_json({"projects": projects.recent(), "faceReady": setup_available(self.server.analysis.model)})
        elif route == "/api/project":
            self.send_json(projects.read(project_id))
        elif route == "/api/analysis":
            self.send_json(self.server.analysis.status(project_id))
        elif route == "/api/scene":
            self.send_json(self.server.analysis.scene_status(project_id))
        elif route == "/api/movement":
            self.send_json(self.server.analysis.movement_status(project_id))
        elif route == "/api/profile-trial":
            self.send_json(self.server.analysis.trial_status(project_id))
        elif route == "/api/track":
            self.send_data(projects.track(project_id), "application/json", extra={"Content-Encoding": "gzip"})
        elif route == "/video":
            self.serve_video(project_id)
        else:
            raise ProjectError("Page not found.", 404)

    def serve_video(self, project_id):
        video_path, size, _ = self.server.projects.video(project_id)
        if "playback=1" in self.path:
            from clinician.media import playback
            video_path = playback(self.server.projects.directory.parent/"clinician",project_id)
            size = video_path.stat().st_size
        content_type = VIDEO_TYPES[video_path.suffix.lower()]
        first, last = 0, size - 1
        status = 200
        extra = {"Accept-Ranges": "bytes"}
        request_range = self.headers.get("Range")
        if request_range:
            supplied_range = re.fullmatch(r"bytes=(\d{0,20})-(\d{0,20})", request_range)
            if supplied_range:
                start, end = supplied_range.groups()
                if start:
                    first = int(start)
                    last = min(last, int(end)) if end else last
                elif end:
                    first = max(0, size - int(end))
                else:
                    supplied_range = None
            if not supplied_range or first > last:
                self.send_data(b"", content_type, 416, {**extra, "Content-Range": f"bytes */{size}"})
                return
            status = 206
            extra["Content-Range"] = f"bytes {first}-{last}/{size}"

        with video_path.open("rb") as source:
            remaining = last - first + 1
            self.headers_for(status, content_type, remaining, extra)
            if self.command == "HEAD":
                return
            source.seek(first)
            while remaining:
                data = source.read(min(remaining, 256 * 1024))
                if not data:
                    break
                self.wfile.write(data)
                remaining -= len(data)


def main():
    app_data = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / ".local" / "share"))
    parser = argparse.ArgumentParser(description="Local gaze video review and metrics")
    parser.add_argument("--video", type=Path, help="Open this recording at startup")
    parser.add_argument("--data-dir", type=Path, default=app_data / "Gaze Review")
    parser.add_argument("--model", type=Path, default=MODEL_PATH)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    projects = Projects(args.data_dir / "projects")
    try:
        initial = projects.open(str(args.video)) if args.video else None
    except ProjectError as error:
        parser.error(str(error))
    with ReviewServer(projects, args.model, args.port) as server:
        url = server.origin + (f"/?project={initial['id']}" if initial else "/")
        print(f"Gaze Review is available at {url}", flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
