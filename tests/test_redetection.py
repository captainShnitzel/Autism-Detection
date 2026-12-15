from contextlib import nullcontext
import gzip
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import struct
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from face_analysis import analyze_face
from gpu_backend import WebTask
from tracking import describe_tracking, redetect


class FullFrameRecovery(unittest.TestCase):
    def setUp(self):
        self.subject = np.array([50, 50]), 40
        self.image = np.zeros((100, 100, 4), dtype=np.uint8)
        self.detector = Mock()
        self.points = [SimpleNamespace(x=.5, y=.5) for _ in range(478)]
        self.points[10].y, self.points[152].y = .3, .7
        self.matrix = np.eye(4)
        self.matrix[2, 3] = -50
        self.result = SimpleNamespace(face_landmarks=[self.points],
                                      facial_transformation_matrixes=[self.matrix])
        self.detector.detect.return_value = self.result

    def attempt(self):
        return redetect(self.detector, self.image, 125, self.subject, 100, 100, False)

    def test_fresh_detector_requires_a_recent_consistent_subject(self):
        self.assertEqual(self.attempt(), (self.result, "accepted"))
        self.detector.detect.assert_called_once_with(self.image)
        self.points[1].x = .8
        self.assertEqual(self.attempt(), (None, "subject_rejected"))
        self.points[1].x = .5
        self.points[10].y = .02
        self.assertEqual(self.attempt(), (None, "subject_rejected"))
        self.subject = None
        self.detector.reset_mock()
        self.assertEqual(self.attempt(), (None, "no_anchor"))
        self.detector.detect.assert_not_called()

    def test_invalid_transform_and_missing_face_are_distinct(self):
        self.matrix[0, 0] = np.nan
        self.assertEqual(self.attempt(), (None, "invalid_transform"))
        self.result.facial_transformation_matrixes = []
        self.assertEqual(self.attempt(), (None, "invalid_transform"))
        self.result.face_landmarks = []
        self.assertEqual(self.attempt(), (None, "no_face"))

    def test_gpu_request_reuses_primary_pixels_at_exact_timestamp(self):
        conn = Mock()
        conn.recv.return_value = json.dumps({"ms":2,"count":478,"points":[
            [i,point.x,point.y,0.] for i,point in enumerate(self.points)],
            "matrix":self.matrix.T.flatten().tolist()})
        task = WebTask(conn, 3)
        result, status = redetect(task, self.image, 125, self.subject, 100, 100, True)
        self.assertEqual(status, "accepted")
        self.assertEqual(len(result.face_landmarks[0]), 478)
        conn.send.assert_called_once_with(struct.pack("<4I", 3, 100, 100, 125))
        self.assertEqual(task.pixel_bytes, 0)

    def test_head_quality_and_eye_availability_are_independent(self):
        record = {"tracking":{"full_frame":"accepted"}, "head":{"source":"face_mesh"},
                  "right":{"status":"geometry"}, "left":{"status":"narrow"}}
        describe_tracking(record, [101])
        self.assertEqual(record["tracking"], {"full_frame":"accepted", "head":"redetected",
            "gaze":"unavailable", "right":"geometry", "left":"narrow"})
        record["tracking"]["reverse_used"] = True
        record.update(eyes={"eyes_used":1}, left={"status":"ok"})
        describe_tracking(record, [101, 20, 40])
        self.assertEqual(record["tracking"]["head"], "reverse")
        self.assertEqual(record["tracking"]["gaze"], "monocular")
        record["passes"] = "conflict"
        describe_tracking(record, [101])
        self.assertEqual(record["tracking"]["gaze"], "conflict")

    def test_successful_retry_preserves_pose_tracker_cadence_without_making_up_gaze(self):
        primary, body, crop = Mock(), Mock(), Mock()
        miss = SimpleNamespace(face_landmarks=[], facial_transformation_matrixes=[])
        primary.detect_for_video.side_effect = [self.result, miss, miss]
        self.detector.detect.side_effect = [self.result, miss]
        body.detect_for_video.return_value = SimpleNamespace(pose_landmarks=[])
        frames = [Mock(time=t, rotation=0) for t in (0., .04, .08)]
        for frame in frames:
            frame.to_ndarray.return_value = np.zeros((100,100,3), dtype=np.uint8)
        source = Mock(start_time=0, duration=120000)
        source.streams.video = [Mock()]
        source.decode.return_value = frames
        with (
            TemporaryDirectory() as directory,
            patch("av.open", return_value=nullcontext(source)),
            patch("face_analysis.requested_passes", return_value=1),
            patch("face_analysis.analysis_models", return_value=nullcontext((primary,body,crop,"CPU"))),
            patch("tracking.full_frame_model", return_value=nullcontext(self.detector)),
            patch("pixel_tracking.augment", return_value={}),
        ):
            model = Path(directory) / "face_landmarker.task"
            model.touch()
            model.with_name("pose_landmarker_lite.task").touch()
            info, payload = analyze_face(None, model, Mock())
        self.assertEqual([call.args[1] for call in body.detect_for_video.call_args_list], [40,80])
        self.assertEqual(info["fullFrameChecks"], 2)
        self.assertEqual(info["fullFrameRecovered"], 1)
        track = json.loads(gzip.decompress(payload))
        self.assertEqual(track["gaze"], [[0],[40],[80]])
        self.assertEqual(track["observations"][1]["tracking"]["head"], "redetected")
        self.assertEqual(track["observations"][2]["tracking"]["full_frame"], "no_face")
        self.assertIsNone(track["observations"][2]["head"])
