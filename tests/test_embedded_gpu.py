import contextlib
import io
import json
import os
import threading
import unittest
from urllib.parse import urlsplit
from urllib.request import urlopen
from unittest.mock import Mock, patch
from pathlib import Path
from tempfile import TemporaryDirectory

from websockets.sync.client import connect

import face_analysis
import gpu_backend as gpu


class TestEmbeddedGpu(unittest.TestCase):
    def test_private_worker_handshake_without_browser_process(self):
        events, errors = [], []
        parent_origin = "http://127.0.0.1:34567"
        client = None

        def notify(url):
            nonlocal client
            events.append(url)
            if url is None:
                return
            def fake_browser():
                try:
                    with urlopen(url, timeout=3) as response:
                        self.assertEqual(response.read(), b"local worker")
                        self.assertIn(f"frame-ancestors {parent_origin}",
                                      response.headers["Content-Security-Policy"])
                    with urlopen(url + "worker.mjs", timeout=3) as response:
                        self.assertEqual(response.read(), b"// simulated")
                    origin = "http://" + urlsplit(url).netloc
                    with connect(url.replace("http:", "ws:") + "frames",
                                 origin=origin, open_timeout=3) as socket:
                        socket.send(json.dumps({"renderer": "simulated test GPU"}))
                except BaseException as error:
                    errors.append(error)
            client = threading.Thread(target=fake_browser, daemon=True)
            client.start()

        with patch.object(gpu.subprocess, "Popen", side_effect=AssertionError("browser must not launch")):
            with gpu.browser_session({"": b"local worker", "worker.mjs": b"// simulated"},
                                     None, notify=notify, review_origin=parent_origin) as models:
                self.assertEqual(models[-1], "simulated test GPU")
        client.join(timeout=3)
        self.assertFalse(client.is_alive())
        self.assertFalse(errors)
        self.assertEqual(len(events), 2)
        self.assertIsNone(events[-1])

    def test_embedded_ignores_browser_override_and_publishes_url(self):
        @contextlib.contextmanager
        def session(files, browser, notify=None, review_origin=None, **kwargs):
            self.assertIsNone(browser)
            self.assertEqual(review_origin, "http://127.0.0.1:42")
            notify("http://127.0.0.1:43/token/")
            try:
                yield "GPU"
            finally:
                notify(None)

        with (
            patch.dict(os.environ, GAZE_GPU_MODE="embedded", GAZE_REVIEW_ORIGIN="http://127.0.0.1:42"),
            patch.object(gpu, "assets", return_value={}),
            patch.object(gpu, "browser_paths", side_effect=AssertionError("must not discover browser")),
            patch.object(gpu, "browser_session", session),
            contextlib.redirect_stdout(io.StringIO()) as out
        ):
            with gpu.web_models(None) as value:
                self.assertEqual(value, "GPU")
        self.assertEqual([json.loads(x) for x in out.getvalue().splitlines()],
                         [{"gpuWorker": "http://127.0.0.1:43/token/"}, {"gpuWorker": None}])

    def test_rejects_nonlocal_review_origin(self):
        with patch.dict(os.environ, GAZE_GPU_MODE="embedded", GAZE_REVIEW_ORIGIN="https://example.com"), patch.object(
            gpu, "assets", return_value={}
        ):
            with self.assertRaisesRegex(RuntimeError, "local review server"):
                with gpu.web_models(None):
                    self.fail("Unexpected initialization")

    def test_worker_events_reach_app_without_becoming_video_progress(self):
        progress, gpu_worker = Mock(), Mock()
        def fake_popen(command, **kwargs):
            self.assertEqual(kwargs["env"]["GAZE_GPU_MODE"], "embedded")
            self.assertEqual(kwargs["env"]["GAZE_REVIEW_ORIGIN"], "http://127.0.0.1:42")
            Path(command[-1]).write_bytes(b"track")
            process = Mock()
            process.__enter__ = Mock(return_value=process)
            process.__exit__ = Mock(return_value=None)
            process.wait.return_value = 0
            process.stdout = iter([json.dumps(r) for r in [
                {"gpuWorker": "http://127.0.0.1:43/token/"},
                {"positionMs": 1, "percent": 2},
                {"gpuWorker": None},
                {"summary": {"backend": "GPU"}},
            ]])
            return process
        with patch.dict(os.environ, GAZE_GPU_MODE="auto"), patch.object(
            face_analysis.subprocess, "Popen", fake_popen
        ):
            summary, data = face_analysis.run_attempt("clip", "model", progress, "--gpu",
                                                      gpu_worker=gpu_worker, review_origin="http://127.0.0.1:42")
        self.assertEqual(summary, {"backend": "GPU"})
        self.assertEqual(data, b"track")
        progress.assert_called_once_with(1, 2)
        self.assertEqual([c.args for c in gpu_worker.call_args_list],
                         [("http://127.0.0.1:43/token/",), (None,)])


if __name__ == "__main__":
    unittest.main()
