import json
import os
import struct
import unittest
from pathlib import Path
from types import SimpleNamespace as Point
from unittest.mock import Mock, patch

import numpy as np

import face_analysis
from app import Analysis
from benchmark import agreement
from gaze_features import EYES, EYE_INDICES, CONTOURS, follow_subject, fuse_eyes, measure_frame, measure_head
from gpu_backend import VERSION, WebTask
from head_recovery import consensus, head_crop, locate_body, pose_profile
from observations import BodyObservation, EyeSample, HeadObservation


def frontal():
    points = [Point(x=0.5, y=0.5) for _ in range(478)]
    for x, group in zip((0.3, 0.7), EYES):
        for index, (dx, dy) in zip(group, ((-0.1, 0), (0.1, 0), (0, -0.03), (0, 0.03), (0, 0))):
            points[index] = Point(x=x + dx, y=0.5 + dy)
        center = group[-1]
        for sign, lid in zip((-1, 1), CONTOURS[center]):
            for i, u in zip(lid, np.linspace(-0.75, 0.75, 7)):
                points[i] = Point(x=x + 0.1*u, y=0.5 + sign*0.03*(1-u*u))
        for i, (dx, dy) in enumerate(((1,0), (0,-1), (-1,0), (0,1)), center+1):
            points[i] = Point(x=x+0.04*dx, y=0.5+0.04*dy)
    matrix = np.eye(4)
    matrix[2, 3] = -40
    return points, matrix


class Measurements(unittest.TestCase):
    def test_frontal_frame_and_unusable_eye(self):
        points, matrix = frontal()
        frame, direction = measure_frame(10, points, matrix, 100, 100)
        self.assertEqual(frame.eyes.eyes_used, 2)
        self.assertEqual(frame.right.width_px, 20)
        self.assertEqual(frame.left.iris_y, 0)
        self.assertEqual(frame.head.roll_deg, 0)
        self.assertEqual(direction, (0, 0))
        points[468].x = float("nan")
        frame, _ = measure_frame(20, points, matrix, 100, 100)
        self.assertEqual(frame.right.status, "off_frame")
        self.assertEqual(frame.eyes.eyes_used, 1)
        self.assertEqual(frame.reason, "monocular")

    def test_disagreement_and_closed_eyes(self):
        a = EyeSample("ok", 20, 0.3, 0.2, 0)
        b = EyeSample("ok", 20, 0.3, -0.2, 0)
        self.assertEqual(fuse_eyes(a, b), (None, "eyes_disagree"))
        points, matrix = frontal()
        for upper, lower in CONTOURS.values():
            for a, b in zip(upper, lower):
                points[a] = points[b]
        frame, direction = measure_frame(10, points, matrix, 100, 100)
        self.assertIsNotNone(frame.head)
        self.assertIsNone(direction)
        self.assertEqual(frame.reason, "eyes_unusable")

    def test_all_42_eye_points_are_sent_by_web_worker(self):
        # Exercise the received binary data instead of matching source text.
        self.assertEqual(len(EYE_INDICES), 42)
        sock = Mock()
        xyz = np.arange(478*3, dtype="<f4").reshape(478, 3)
        sock.recv.return_value = struct.pack("<4s5Id", b"GRF1", 0, 80, 478, 0, 0, 1) + xyz.tobytes()
        face = WebTask(sock, 0).detect_for_video(np.zeros((1, 1, 4), dtype=np.uint8), 80)
        for i in EYE_INDICES:
            point = face.face_landmarks[0][i]
            np.testing.assert_array_equal([point.x, point.y, point.z], xyz[i])

    def test_iris_consensus_and_single_lid_outlier(self):
        points, matrix = frontal()
        points[468].x += 0.01
        points[159].y += 0.025
        frame, direction = measure_frame(0, points, matrix, 100, 100)
        self.assertEqual(frame.right.status, "ok")
        self.assertAlmostEqual(frame.right.center_error, 0.05)
        self.assertAlmostEqual(frame.right.iris_diameter, 0.4)
        self.assertAlmostEqual(frame.right.opening, 0.3)
        self.assertEqual(direction, (0, 0))

    def test_missing_or_collapsed_rim_produces_no_eye_estimate(self):
        points, matrix = frontal()
        points[469] = None
        points[474] = points[476]
        frame, direction = measure_frame(0, points, matrix, 100, 100)
        self.assertEqual(frame.right.status, "missing")
        self.assertEqual(frame.left.status, "geometry")
        self.assertIsNone(direction)

    def test_roll_invariance_and_iris_shift(self):
        points, matrix = frontal()
        for i in range(468,478):
            points[i].x += 0.02
        a, _ = measure_frame(0, points, matrix, 100, 100)
        for point in points:
            point.x, point.y = 1-point.y, point.x
        b, _ = measure_frame(0, points, matrix, 100, 100)
        self.assertEqual(a.eyes,b.eyes)
        self.assertAlmostEqual(b.eyes.horizontal_offset,0.1)

    def test_missing_or_invalid_transform_does_not_create_direction(self):
        points, matrix = frontal()
        for invalid in [None, np.eye(3), np.eye(4), matrix * np.nan]:
            self.assertIsNone(measure_head(invalid))
            frame, direction = measure_frame(5, points, invalid, 100, 100)
            self.assertEqual(frame.reason, "invalid_transform")
            self.assertIsNone(direction)

    def test_jump_to_another_face_is_rejected(self):
        points, _ = frontal()
        points[10].y = 0.4
        points[152].y = 0.6
        previous = follow_subject(points, None, 100, 100)
        points[1].x = 0.95
        self.assertIsNone(follow_subject(points, previous, 100, 100))

    def test_profile_needs_two_consistent_views(self):
        a = HeadObservation(63, 2, "face_mesh", 4)
        self.assertIsNone(consensus([a]))
        self.assertIsNone(consensus([a, HeadObservation(-63, 2, "face_mesh")]))
        self.assertIsNone(consensus([a, HeadObservation(65, 35, "face_mesh")]))
        self.assertEqual(consensus([a, a]).source, "profile_retry")

    def test_torso_scale_maintains_a_crop_when_shoulders_overlap(self):
        points = [Point(x=0.5, y=0.25, visibility=0.99) for _ in range(33)]
        for i in (23, 24):
            points[i].y = 0.8
        body = locate_body([points], 200, 300)
        self.assertEqual(body.crop_basis, "torso")
        image = np.zeros((300, 200, 4), dtype=np.uint8)
        self.assertEqual(head_crop(image, body, None).shape, (256, 256, 4))
        self.assertIsNone(head_crop(image, body, (np.array([0, 0]), 5)))

    def test_pose_profile_requires_depth_direction_and_visibility(self):
        body = BodyObservation(0.5, 0.5, 20, 0.95, 0, 150, 20, "torso")
        points = [Point(x=0, y=0, z=0) for _ in range(33)]
        points[7].z, points[8].z = 0.06, -0.06
        points[0].x = 0.08
        self.assertEqual(pose_profile(body, [points]).source, "pose_profile")
        self.assertIsNone(pose_profile(BodyObservation(0.5, 0.5, 20, 0.3, 0, 150, 20, "torso"), [points]))
        points[0].x = -0.08
        self.assertIsNone(pose_profile(body, [points]))
        self.assertIsNone(pose_profile(body, []))


class Backend(unittest.TestCase):
    def test_web_bridge_uses_column_major_matrix_and_reuses_pixels_for_pose(self):
        socket = Mock()
        _, matrix = frontal()
        socket.recv.side_effect = [
            json.dumps(dict(points=[[1, 0.1, 0.2, -0.03]], count=478, matrix=matrix.T.flatten().tolist(), ms=1)),
            json.dumps(dict(poses=[[[0, 0, 0.8]]], world=[[[1, 2, 3]]], ms=2)),
        ]
        rgba = np.zeros((30, 40, 4), dtype=np.uint8)
        face, pose = WebTask(socket, 0), WebTask(socket, 1)
        result = face.detect_for_video(rgba, 80)
        self.assertEqual(result.face_landmarks[0][1].y, 0.2)
        self.assertEqual(result.face_landmarks[0][1].z, -0.03)
        np.testing.assert_equal(matrix, result.facial_transformation_matrixes[0])
        result = pose.detect_for_video(rgba, 80)
        self.assertEqual(result.pose_world_landmarks[0][0].z, 3)
        self.assertEqual(pose.pixel_bytes, 0)
        self.assertEqual(face.pixel_bytes, rgba.nbytes)
        socket.send.assert_called_with(struct.pack("<4I", 1, 40, 30, 80))

    def test_gpu_failure_restarts_cpu_from_zero(self):
        progress = Mock()
        with patch.dict(os.environ, GAZE_DEVICE="auto"), patch.object(
            face_analysis, "run_attempt", side_effect=[RuntimeError("lost"), ({}, b"complete")]
        ) as worker:
            summary, track = face_analysis.run_face_worker("clip", "model", progress)
        self.assertEqual([call.args[-1] for call in worker.call_args_list], ["--gpu", "--track"])
        progress.assert_called_once_with(0, 0)
        self.assertEqual(summary["gpuFallback"], "lost")
        self.assertEqual(track, b"complete")

    def test_cache_version_device_and_pending_job(self):
        projects = Mock()
        saved = {"gazeTrackVersion": face_analysis.GAZE_TRACK_VERSION, "devicePreference": "auto"}
        projects.read.return_value = {"analysis": saved}
        analysis = Analysis(projects, None)
        with patch.dict(os.environ, GAZE_DEVICE="cpu"):
            self.assertEqual(analysis.status("project")["phase"], "idle")
        with patch.dict(os.environ, GAZE_DEVICE="auto"):
            self.assertEqual(analysis.status("project")["phase"], "ready")
            saved["gazeTrackVersion"] -= 1
            self.assertEqual(analysis.status("project")["phase"], "idle")
            saved["gazeTrackVersion"] += 1
            analysis.states["project"] = {"phase": "running"}
            self.assertEqual(analysis.status("project")["phase"], "running")

    def test_benchmark_requires_aligned_timestamps_and_reports_missing_directions(self):
        result = agreement([[10, 0, 0], [20]], [[10, 3, 4], [20, 1, 1]])
        self.assertEqual(result, {"pairedDirections": 1, "onlyOneDirection": 1, "medianDifferenceDeg": 5.0})
        with self.assertRaises(ValueError):
            agreement([[10]], [[11]])

    def test_python_and_web_pins_match(self):
        root = Path(__file__).resolve().parents[1]
        self.assertIn("mediapipe==" + VERSION, (root / "requirements-face.txt").read_text().splitlines())


if __name__ == "__main__":
    unittest.main()
