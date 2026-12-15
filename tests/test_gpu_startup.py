import contextlib
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import gpu_backend as gpu


class TestGpuStartup(unittest.TestCase):
    def test_override_and_discovery(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            chrome = root / "Chromium/Application/chrome.exe"
            chrome.parent.mkdir(parents=True)
            chrome.touch()
            with patch.dict(os.environ, {"LOCALAPPDATA": directory, "GAZE_GPU_BROWSER": ""}), patch.object(
                gpu.shutil, "which", return_value=None
            ):
                self.assertIn(str(chrome), gpu.browser_paths())
            with patch.dict(os.environ, {"GAZE_GPU_BROWSER": str(chrome)}):
                self.assertEqual(gpu.browser_paths(), [str(chrome.resolve())])
            with patch.dict(os.environ, {"GAZE_GPU_BROWSER": str(root / "missing.exe")}), patch.object(
                gpu.shutil, "which", return_value=None
            ):
                with self.assertRaisesRegex(RuntimeError, "GAZE_GPU_BROWSER"):
                    gpu.browser_paths()

    def exercise_modes(self, mode, failures, expected, succeeds):
        calls = []
        failures = iter(failures)

        @contextlib.contextmanager
        def session(files, browser, window=False):
            calls.append((browser, window))
            error = next(failures)
            if error:
                raise error
            yield "hardware"

        with (
            patch.dict(os.environ, GAZE_GPU_MODE=mode),
            patch.object(gpu.sys, "platform", "win32"),
            patch.object(gpu, "browser_paths", return_value=["edge.exe", "chrome.exe"]),
            patch.object(gpu, "assets", return_value={}),
            patch.object(gpu, "browser_session", session),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            if succeeds:
                with gpu.web_models(None) as value:
                    self.assertEqual(value, "hardware")
            else:
                with self.assertRaises(RuntimeError):
                    with gpu.web_models(None):
                        self.fail("unexpected initialization")
        self.assertEqual(calls, expected)

    def test_auto_tries_other_headless_browsers_then_window(self):
        self.exercise_modes("auto", [gpu.BrowserStartupError("exit 0"), RuntimeError("WebGL unavailable"), None],
                            [("edge.exe", False), ("chrome.exe", False), ("edge.exe", True)], True)

    def test_explicit_modes(self):
        self.exercise_modes("headless", [gpu.BrowserStartupError("exit 0"), None],
                            [("edge.exe", False), ("chrome.exe", False)], True)
        self.exercise_modes("window", [None], [("edge.exe", True)], True)

    def test_software_rejection_does_not_trigger_window_retry(self):
        self.exercise_modes("auto", [RuntimeError("software"), RuntimeError("software")],
                            [("edge.exe", False), ("chrome.exe", False)], False)

    def test_worker_launch_args(self):
        for window in (False, True):
            args = gpu.browser_command("edge.exe", "C:/Temp/profile", "http://127.0.0.1:1000/token/", window,
                                       "C:/Temp/profile/browser.log")
            self.assertEqual("--headless" in args, not window)
            self.assertEqual(any(v.startswith("--app=") for v in args), window)
            self.assertIn("--user-data-dir=C:/Temp/profile", args)
            self.assertIn("--enable-gpu", args)
            self.assertNotIn("--no-sandbox", args)

    def test_startup_details_include_stage_and_exit_but_redact_token(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "log"
            log.write_text("ERROR: " + directory + " /secret/ failed")
            process = Mock()
            process.poll.return_value = 0
            result = gpu.startup_details(process, {"", "worker.mjs"}, [log], directory, "/secret/")
            self.assertIn("exit 0, worker script served", result)
            self.assertIn("failed", result)
            self.assertNotIn(directory, result)
            self.assertNotIn("/secret/", result)


if __name__ == "__main__":
    unittest.main()
