import unittest
from pathlib import Path
from unittest.mock import patch

import setup_research_runtime as setup


ROOT = Path(setup.__file__).parent
GPU = ROOT / "requirements-research-gpu.txt"


class ResearchSetupTests(unittest.TestCase):
    def test_recover_after_missing_runtime(self):
        with patch.object(setup, "version", side_effect=[setup.PackageNotFoundError(), "1.22.0"]), \
             patch.object(setup, "pip") as pip:
            setup.install(GPU)
        pip.assert_called_once_with("install", "--only-binary=:all:", "-r", str(GPU))

    def test_missing_wheel_preserves_current_runtime(self):
        with patch.object(setup, "version", return_value="1.22.1"), \
             patch.object(setup, "pip", side_effect=[None, OSError]) as pip:
            with self.assertRaises(OSError):
                setup.install(GPU)
        self.assertEqual([c.args[0] for c in pip.call_args_list], ["install", "download"])
        self.assertIn("--dry-run", pip.call_args_list[0].args)
        self.assertEqual(pip.call_args_list[1].args[-1], "onnxruntime-gpu==1.22.0")

    def test_switches_both_directions_using_staged_wheel(self):
        for req, other, expected in [(GPU, "onnxruntime", "1.22.0"),
                                     (ROOT / "requirements-research.txt", "onnxruntime-gpu", "1.22.1")]:
            calls = []

            def fake(*args):
                calls.append(args)
                if args[0] == "download":
                    (Path(args[-2]) / "runtime.whl").touch()
                if "--no-index" in args:
                    self.assertTrue(Path(args[-1]).is_file())

            with patch.object(setup, "version", side_effect=["old", expected]), \
                 patch.object(setup, "pip", fake):
                setup.install(req)
            self.assertEqual(calls[2], ("uninstall", "-y", other))
            self.assertIn("--force-reinstall", calls[3])
