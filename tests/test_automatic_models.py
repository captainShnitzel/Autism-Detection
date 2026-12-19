"""Automatic analysis using fake workers and generated frames."""

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from app import Analysis
import research_worker
from scene_pass import FULL, mesh_evidence


def saved_pass():
    return dict(mode="camera", backend="pyafar", actionSources={"mesh": 2, "box": 0}, frames=12, stepMs=200, durationMs=400,
                samples=[{"time": 0}, {"time": 200}])


class AutomaticModels(unittest.TestCase):
    def setUp(self):
        self.projects = Mock()
        self.projects.read.return_value = {"analysis": None}
        self.projects.video.return_value = (Path("fixture.mp4"), 8, (8, 1))
        self.projects.track.return_value = b"original"
        self.app = Analysis(self.projects, Path("model.task"))
        self.app.scheduler = Mock()
        self.app.states["p"] = {"phase": "ready", "summary": {"processed": 12}}

    def start(self):
        return self.app.start_scene("p", {"automatic": True})

    @patch("research_worker.command", return_value=["worker"])
    def test_same_clip_can_start_all_three_workers_only_once(self, command):
        self.app.active = self.app.motion_active = "p"
        self.app.states["p"] = {"phase": "running"}
        self.assertEqual(self.start()["phase"], "running")
        self.assertEqual(self.start()["phase"], "running")
        command.assert_called_once_with(Path("fixture.mp4"), {"mode": "camera", "backend": "pyafar"})
        self.app.scheduler.submit.assert_called_once()

    @patch("research_worker.command", side_effect=ValueError("Setup required"))
    def test_incomplete_install_leaves_review_usable(self, command):
        self.assertEqual(self.start(), {"phase": "unavailable", "message": "Setup required"})
        self.assertEqual(self.app.status("p")["phase"], "ready")
        self.assertIsNone(self.app.scene_active)
        self.app.scheduler.submit.assert_not_called()

    @patch("research_worker.command", return_value=["worker"])
    def test_cache_and_caregiver_regions_survive_open(self, command):
        saved = dict(saved_pass(), mode="visible", infantRegion=[0, 0, .4, 1],
                     caregiverRegion=[.6, 0, 1, 1])
        self.app.states["p"]["summary"]["sceneRun"] = saved
        self.assertTrue(self.start()["cached"])
        self.app.scheduler.submit.assert_not_called()
        saved["frames"] += 1
        self.assertEqual(self.start()["phase"], "running")
        self.assertEqual(command.call_args.args[1]["caregiver"], saved["caregiverRegion"])

    @patch("app.file_identity", return_value=(8, 1))
    def test_two_workers_with_old_snapshots_preserve_both_results_in_either_order(self, identity):
        for order in (("limbs", "sceneRun"), ("sceneRun", "limbs")):
            old = {"phase": "ready", "summary": {"processed": 12}}
            self.app.states["p"] = old
            for key in order:
                self.app._attach("p", Path("fixture.mp4"), (8, 1), old, key, {"frames": 12})
            summary, track = self.projects.save_track.call_args.args[1:]
            self.assertEqual(track, b"original")
            self.assertEqual(set(summary), {"processed", "limbs", "sceneRun"})
            self.assertEqual(old["summary"], {"processed": 12})

    def test_cache_rejects_invalid_times_and_upgrades_partial_results(self):
        summary = {"processed": 12}
        for t in (-1, 0, 400, None):
            run = saved_pass()
            run["samples"][1]["time"] = t
            self.assertFalse(research_worker.reusable(run, summary))
        partial = dict(saved_pass(), expressionsOnly=True)
        for full in (True, False):
            with patch("research_worker.full_models", return_value=full):
                self.assertEqual(research_worker.reusable(partial, summary), not full)

    @patch("research_worker.run")
    def test_refresh_legacy_measurements_reuses_only_identical_faces(self, worker):
        previous, fresh = saved_pass(), saved_pass()
        previous.pop("actionSources")
        previous["samples"][0]["target"] = {"inFrame": .2}
        fresh["samples"][0].update(actions={"au6": .8}, source="box")
        worker.return_value = fresh
        result = research_worker.analyze(["worker"], None, previous)
        worker.assert_called_once_with(["worker", "--expressions-only"], None)
        self.assertTrue(result["reusedGaze"])
        self.assertEqual(result["samples"][0]["source"], "box")
        self.assertEqual(result["samples"][0]["target"], {"inFrame": .2})
        self.assertNotIn("actions", previous["samples"][0])
        for name, value in (("infant", [0, 0, .1, .1]), ("time", 1), ("caregiver", [.5, 0, 1, 1])):
            changed = saved_pass()
            changed["samples"][0][name] = value
            self.assertIsNone(research_worker.merge_actions(previous, changed))

    @patch("research_worker.run")
    def test_model_failure_retries_only_expressions_and_respects_cancellation(self, worker):
        worker.side_effect = [research_worker.ModelFailure(), {"expressionsOnly": True}]
        result = research_worker.analyze(["worker"], None)
        self.assertTrue(result["gazeFallback"])
        self.assertEqual(worker.call_args.args[0], ["worker", "--expressions-only"])
        worker.reset_mock()
        worker.side_effect = research_worker.ModelFailure()
        with patch("scheduler.checkpoint", side_effect=ValueError("cancelled")):
            with self.assertRaisesRegex(ValueError, "cancelled"):
                research_worker.analyze(["worker"], None)
        self.assertEqual(worker.call_count, 1)
        with self.assertRaises(research_worker.ModelFailure):
            research_worker.analyze(["worker", "--expressions-only"], None)
        self.assertEqual(worker.call_count, 2)

    def test_earlier_profile_only_refreshes_crop_and_new_profiles_are_reused(self):
        from limb_review import OVERLAY_VERSION
        from expression_profile import PROFILE_VERSION
        saved = dict(overlayVersion=OVERLAY_VERSION, joints={}, frames=12, durationMs=400,
                     head=[.65, .1, .9, .4], body=[.3, .2, .95, .8],
                     profileMs=100, profileReview={"validMs": 100, "candidates": []})
        self.app.states["p"]["summary"]["limbs"] = saved
        self.app.start_movement("p", {"automatic": True})
        self.assertIs(self.app.scheduler.submit.call_args.args[-1], saved)
        self.app.motion_active = None
        saved["profileReview"]["version"] = PROFILE_VERSION
        self.assertTrue(self.app.start_movement("p", {"automatic": True})["cached"])
        self.app.scheduler.submit.assert_called_once()

    @patch.dict(sys.modules, {"mediapipe": Mock()})
    def test_prefer_mesh_and_withhold_on_conflicting_identity(self):
        actions, mesh = Mock(), Mock()
        infant = {"face": [.2, .2, .6, .6]}
        face = [None, SimpleNamespace(x=.4, y=.4)]

        def read(faces):
            mesh.detect_for_video.return_value.face_landmarks = faces
            return mesh_evidence(0, np.zeros((30, 30, 3)), FULL, mesh, actions, infant)

        self.assertEqual(read([face]), (actions.mesh_actions.return_value, "mesh"))
        self.assertEqual(read([face, face]), (None, None))
        self.assertEqual(read([[None, SimpleNamespace(x=.9, y=.9)]]), (None, None))
        actions.predict.assert_not_called()
        self.assertEqual(read([]), (actions.predict.return_value, "box"))
        actions.mesh_actions.return_value = None
        self.assertEqual(read([face]), (actions.predict.return_value, "box"))
