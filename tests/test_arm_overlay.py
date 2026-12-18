"""Arm overlay tests use synthetic poses and a stub worker."""
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from app import Analysis, ProjectError
from limb_review import OVERLAY_VERSION, _frames, arm_frame, arm_regions, review_limbs


def pose():
    def point(x, y):
        return SimpleNamespace(x=x, y=y, z=0.0, presence=.95, visibility=.95)

    points = [point(.5, .2) for _ in range(17)]
    points[11:17] = [point(.6, .5), point(.4, .5), point(.65, .45), point(.35, .45),
                     point(.7, .4), point(.3, .4)]
    return SimpleNamespace(pose_landmarks=[points], pose_world_landmarks=[points])


class OverlayTests(unittest.TestCase):
    def test_normalized_crop_points_and_target_gate(self):
        data = pose()
        crop = (200, 100, 600, 300)
        measured, links = arm_frame(data, crop, 800, 400, [.4, .3, .6, .4])
        self.assertEqual(set(measured), {"left", "right"})
        self.assertEqual(links[0], [[.55, .5], [.575, .475], [.6, .45]])
        self.assertEqual(links[1], [[.45, .5], [.425, .475], [.4, .45]])
        self.assertEqual(arm_frame(data, crop, 800, 400, [0, 0, .3, .4]), ({}, None))
        data.pose_landmarks[0][0].presence = .1
        self.assertEqual(arm_frame(data, crop, 800, 400, [.4, .3, .6, .4]), ({}, None))

    def test_hidden_joint_breaks_links_without_discarding_other_arm(self):
        data = pose()
        points = data.pose_landmarks[0]
        points[15].x = -1
        points[14].visibility = .3
        measured, links = arm_frame(data, (0, 0, 600, 600), 600, 600)
        self.assertFalse(measured)
        self.assertEqual(links, [[[.6, .5], [.65, .45], None], None])
        points[13].presence = .1
        self.assertEqual(arm_frame(data, (0, 0, 600, 600), 600, 600), ({}, None))

    def test_drawable_is_not_proof_of_reach(self):
        data = pose()
        data.pose_world_landmarks = []
        data.pose_landmarks[0][15] = data.pose_landmarks[0][13]
        measured, links = arm_frame(data, (0, 0, 600, 600), 600, 600)
        self.assertFalse(measured)
        self.assertIsNone(links[0][2])
        self.assertEqual(links[1][2], [.3, .4])
        data.pose_landmarks *= 2
        self.assertEqual(arm_frame(data, (0, 0, 600, 600), 600, 600), ({}, None))

    def test_regions_require_both_and_never_accept_model_arguments(self):
        self.assertEqual(arm_regions(), (None, None))
        for head in (None, [0, 0, .4, .4], [0, 0, float("nan"), .8], [0, 0, "--model", .8]):
            with self.assertRaises(ValueError):
                arm_regions([.5, .3, 1, 1], head)

    @patch("limb_review.converted")
    def test_reacquire_after_drift_but_never_backfill(self, converted):
        wrong = pose()
        wrong.pose_landmarks[0][0].x = .1
        first, second = Mock(), Mock()
        first.detect_for_video.return_value = wrong
        second.detect_for_video.return_value = pose()
        new_detector = Mock(side_effect=[first, second])
        times = [0, 600, 680, 720]
        converted.return_value = [(t, np.zeros((300, 480, 3), np.uint8)) for t in times]
        joints = {}
        rows = list(_frames(SimpleNamespace(start_time=0), new_detector,
                            [0, 0, 1, 1], [.45, .1, .55, .3], joints))
        self.assertEqual([t for t, _ in rows], times)
        self.assertEqual(list(joints), ["720"])
        self.assertEqual(new_detector.call_count, 2)

    @patch("limb_review._track")
    def test_overlay_times_respect_irregular_pts_and_tracking_breaks(self, track):
        def samples(video, model, body, head, joints):
            joints.update({"0": [None, [[.55, .5], [.65, .45], None]],
                           "50": [None, [[.55, .5], [.65, .45], None]]})
            return [(0, {}), (30, {}), (50, {}), (400, {})], 470

        track.side_effect = samples
        result = review_limbs("fixture")
        self.assertEqual(result["overlayMs"], 130)
        self.assertEqual(result["trackedMs"], 0)
        self.assertFalse(result["reach"])
        self.assertFalse(result["gesture"])
        json.dumps(result, allow_nan=False)

    @patch("app.file_identity", return_value=(8, 1))
    @patch("app.subprocess.run")
    def test_old_cache_and_changed_region_refresh_only_arms(self, worker, identity):
        projects = Mock()
        projects.read.return_value = {"analysis": None}
        projects.video.return_value = (Path("private.mp4"), 8, (8, 1))
        projects.track.return_value = b"face track"
        analysis = Analysis(projects, Path("model.task"))
        summary = {"processed": 2, "sceneRun": {"saved": True}, "limbs": {"frames": 2}}
        analysis.states["clip"] = {"phase": "ready", "summary": summary}
        result = {"overlayVersion": OVERLAY_VERSION, "frames": 2, "joints": {}}
        worker.return_value = SimpleNamespace(returncode=0, stdout=json.dumps(result))
        self.assertEqual(analysis.add_movement("clip"), result)
        self.assertEqual(analysis.add_movement("clip"), result)
        self.assertEqual(worker.call_count, 1)
        projects.save_track.assert_called_once_with("clip", {**summary, "limbs": result}, b"face track")
        areas = {"body": [0, .1, .9, 1], "head": [.1, .2, .6, .55]}
        worker.return_value.stdout = json.dumps({**result, **areas})
        analysis.add_movement("clip", areas)
        self.assertEqual(worker.call_count, 2)
        self.assertIn("--head", worker.call_args.args[0])
        worker.return_value.stdout = json.dumps({**result, "frames": 1})
        with self.assertRaises(ProjectError):
            analysis.add_movement("clip")
        self.assertEqual(projects.save_track.call_count, 2)
        self.assertIsNone(analysis.active)
