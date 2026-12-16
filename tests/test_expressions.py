"""Synthetic landmarks and named scores, no model files or network required."""
import json
from types import SimpleNamespace as NS
import unittest
from unittest.mock import Mock, patch

import numpy as np

from expressions import LIP_INDICES, combine_expressions, expression_scores, lip_points
from gpu_backend import WebTask
from second_pass import refine


def face(smile=.8):
    scores = [("mouthSmileLeft", smile), ("cheekSquintRight", .4), ("eyeBlinkRight", .1),
              ("jawOpen", .9), ("eyeBlinkLeft", 0.), ("cheekSquintLeft", .3), ("mouthSmileRight", .7)]
    points = [NS(x=.5, y=.5, z=0.) for _ in range(478)]
    points[10].y, points[152].y = .3, .7
    matrix = np.eye(4)
    matrix[2, 3] = -50
    return NS(face_blendshapes=[[NS(category_name=name, score=value) for name, value in scores]],
              face_landmarks=[points], facial_transformation_matrixes=[matrix])


class ExpressionMeasurements(unittest.TestCase):
    def test_lip_dots_match_both_mediapipe_contours(self):
        from mediapipe.tasks.python.vision.face_landmarker import FaceLandmarksConnections

        edges = FaceLandmarksConnections.FACE_LANDMARKS_LIPS
        connections = {frozenset((edge.start, edge.end)) for edge in edges}
        self.assertEqual(len(set(LIP_INDICES)), 40)
        for ring in (LIP_INDICES[:20], LIP_INDICES[20:]):
            for a, b in zip(ring, ring[1:] + ring[:1]):
                self.assertIn(frozenset((a, b)), connections)
        self.assertTrue({61, 291}.issubset(LIP_INDICES[:20]))

    def test_lip_dots_preserve_indices_and_omit_unusable_points(self):
        landmarks = face().face_landmarks[0]
        landmarks[61] = NS(x=.31415926, y=.6)
        landmarks[291] = None
        landmarks[17].x = None
        landmarks[13].y = float("nan")
        landmarks[14].x = 1.2
        dots = dict(zip(LIP_INDICES, lip_points(landmarks)))
        self.assertEqual(dots[61], (.314159, .6))
        for i in (291, 13, 14, 17):
            self.assertIsNone(dots[i])
        self.assertEqual(dots[78], (.5, .5))
        self.assertIsNone(lip_points([]))
        self.assertIsNone(lip_points([None]*478))

    def test_named_values_and_real_zero_are_preserved(self):
        self.assertEqual(expression_scores(face(), "redetected"), {
            "source": "redetected", "smileLeft": .8, "smileRight": .7,
            "cheekLeft": .3, "cheekRight": .4, "blinkLeft": 0., "blinkRight": .1,
        })

    def test_unusable_channels_do_not_generate_scores(self):
        for value in (None, -1., 1.1, float("nan"), float("inf")):
            scores = expression_scores(face(value), "forward")
            self.assertNotIn("smileLeft", scores)
            self.assertNotIn("smileRight", scores)
            self.assertEqual(scores["cheekRight"], .4)
        missing = face()
        missing.face_blendshapes[0].pop()
        self.assertNotIn("smileLeft", expression_scores(missing, "forward"))
        self.assertIsNone(expression_scores(NS(), "forward"))

    def test_partial_passes_preserve_independent_regions(self):
        partial = face(.5)
        partial.face_blendshapes[0] = partial.face_blendshapes[0][:1] + partial.face_blendshapes[0][-1:]
        mouth = expression_scores(partial, "forward")
        cheeks = expression_scores(face(None), "reverse")
        record = {}
        combine_expressions(record, mouth, cheeks)
        self.assertEqual(record["expression"]["smileLeft"], .5)
        self.assertEqual(record["expression"]["cheekLeft"], .3)
        self.assertNotIn("cheekLeft", record["expression_passes"]["forward"])
        self.assertNotIn("smileRight", record["expression_passes"]["reverse"])

    def test_webgl_payload_same_contract_as_cpu(self):
        response = face()
        sock = Mock()
        sock.recv.return_value = json.dumps({
            "ms": 1, "count": 1, "points": [[0, .5, .5, 0]],
            "blendshapes": [[c.category_name, c.score] for c in response.face_blendshapes[0]],
        })
        for task in (0, 3):
            result = WebTask(sock, task).detect_for_video(np.zeros((2, 2, 4), dtype=np.uint8), 0)
            self.assertEqual(expression_scores(result, "forward"), expression_scores(response, "forward"))

    def test_single_view_scores_are_preserved(self):
        for a, b in ((face(), None), (None, face()), (None, None)):
            record = {}
            first = expression_scores(a, "forward")
            second = expression_scores(b, "reverse")
            combine_expressions(record, first, second)
            self.assertEqual(record, {"expression": first or second})

    def reverse(self, yaw):
        tracker = Mock()
        tracker.detect_for_video.return_value = face(.4)
        retry = Mock()
        retry.detect.return_value = NS(face_landmarks=[])
        rows = [{"head": {"yaw_deg": yaw}, "reason": "eyes_unusable", "_lips": [(.4, .6)],
                 "expression": expression_scores(face(), "forward")}]
        gaze = [[0]]
        pixels = np.zeros((100, 100, 4), dtype=np.uint8)
        with patch("second_pass.reverse_frames", return_value=[(0, pixels)]):
            refine(None, [[0, .5, .5]], gaze, rows, (1,), tracker, retry, True, Mock())
        self.assertEqual(gaze, [[0]])
        return rows[0]

    def test_paired_scores_survive_missing_eye_direction(self):
        record = self.reverse(0)
        self.assertEqual(record["_lips"], [(.4, .6)])
        self.assertEqual(record["expression"]["source"], "both")
        self.assertEqual(record["expression"]["smileLeft"], .6)
        self.assertEqual(record["expression_passes"]["forward"]["smileLeft"], .8)
        self.assertEqual(record["expression_passes"]["reverse"]["smileLeft"], .4)

    def test_head_conflict_discards_expression(self):
        record = self.reverse(40)
        self.assertEqual(record["passes"], "head_conflict")
        self.assertNotIn("_lips", record)
        self.assertIsNone(record["expression"])
        self.assertNotIn("expression_passes", record)
