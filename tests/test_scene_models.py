"""Synthetic tests for the optional model pass. No weights or recording needed."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

import numpy as np

from app import Analysis, file_identity
from research_worker import command
from scene_models import FULL, decode_angle, gaze_target, region
from scene_pass import configuration, measure


class ModelTests(unittest.TestCase):
    def test_requires_two_distinct_role_areas(self):
        self.assertEqual(configuration("camera", None, None, "pyafar"), (FULL, None))
        for box in (
            None,
            [0, 0, 1],
            [0, 0, 0, 1],
            [-1, 0, 1, 1],
            [0, 0, np.nan, 1],
            [False, 0, 1, 1],
            [0, 0, "--backend", 1],
        ):
            with self.assertRaises(ValueError):
                region(box)
        with self.assertRaisesRegex(ValueError, "separate"):
            configuration("visible", [0, 0.2, 0.55, 0.8], [0.5, 0, 1, 1], "pyafar")
        with self.assertRaises(ValueError):
            command(Path("video.mp4"), {"mode": "camera", "backend": "untrusted.onnx"})

    def test_no_caregiver_can_never_be_an_in_frame_target(self):
        search, actions, gaze, extra = Mock(), Mock(), Mock(), Mock()
        face = {"face": (0.6, 0.2, 0.8, 0.4)}
        search.find.side_effect = [face, None, face, face]
        extra.predict.return_value = (None, None)
        actions.predict.return_value = {"au12": 0.8, "au6": 0.9}

        def row():
            return measure(
                120,
                np.zeros((64, 128, 3)),
                (0.5, 0, 1, 1),
                (0, 0, 0.5, 1),
                search,
                actions,
                gaze,
                None,
                extra,
            )

        alone = row()
        self.assertIsNone(alone["target"])
        self.assertEqual(alone["actions"]["au12"], 0.8)
        duplicate = row()
        self.assertIsNone(duplicate["infant"])
        self.assertIsNone(duplicate["caregiver"])
        gaze.predict.assert_not_called()
        extra.predict.assert_called_with(unittest.mock.ANY, None)

    def test_gaze_output_uses_cell_center_and_keeps_in_frame_separate(self):
        heat = np.array([[0.2, 0.7], [0.3, 0.1]])
        self.assertEqual(
            gaze_target(heat, 0.03), {"inFrame": 0.03, "x": 0.75, "y": 0.25, "peak": 0.7}
        )
        self.assertIsNone(gaze_target(np.zeros((2, 2)), 0.5))
        self.assertIsNone(gaze_target(heat, np.nan))
        a = np.zeros((1, 90))
        a[0, 55] = 1000
        self.assertEqual(decode_angle(a), 40)
        with self.assertRaises(ValueError):
            decode_angle(a[0])

    def test_unavailable_infant_weights_are_no_longer_an_option(self):
        with self.assertRaises(ValueError):
            configuration("camera", None, None, "infant-onnx")
        with self.assertRaises(ValueError):
            command(Path("video"), {"mode":"camera", "backend":"infant-onnx"})

    @patch("research_worker.run")
    def test_worker_checks_recording_and_retains_original_track(self, run):
        projects = Mock()
        projects.track.return_value = b"original"
        analysis = Analysis(projects, None)
        summary = {"processed": 2}
        with TemporaryDirectory() as d:
            path = Path(d) / "clip"
            path.write_bytes(b"fixture")
            identity = file_identity(path)
            for frames in [1, 2]:
                run.return_value = {"frames": frames, "samples": []}
                analysis.scene_active = "p"
                analysis.run_scene("p", path, identity, [], {"phase":"ready", "summary":summary})
                self.assertIsNone(analysis.scene_active)
                if frames == 1:
                    self.assertEqual(analysis.scene_status("p")["phase"], "error")
                    projects.save_track.assert_not_called()
            projects.save_track.assert_called_once_with(
                "p", dict(summary, sceneRun=run.return_value), b"original"
            )
            self.assertNotIn("sceneRun", summary)
            self.assertEqual(analysis.scene_status("p")["phase"], "ready")
            path.write_bytes(b"changed source")
            analysis.run_scene("p", path, identity, [], {"phase":"ready", "summary":summary})
            self.assertEqual(analysis.scene_status("p")["phase"], "error")
            self.assertEqual(projects.save_track.call_count, 1)
