import unittest
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np

from head_recovery import consensus, recover_head
from observations import HeadObservation


def face(yaw, pitch=0, x=0.5):
    """A crop result with a known camera-relative head orientation."""
    y, p = np.deg2rad([yaw, pitch])
    cy, sy, cp, sp = np.cos(y), np.sin(y), np.cos(p), np.sin(p)
    matrix = np.array([[cy, -sy*sp, sy*cp, 0],
                       [0, cp, sp, 0],
                       [-sy, -cy*sp, cy*cp, -40],
                       [0, 0, 0, 1]])
    return SimpleNamespace(face_landmarks=[[None, SimpleNamespace(x=x, y=0.5)]],
                           facial_transformation_matrixes=[matrix])


class ProfileRecovery(unittest.TestCase):
    crop = np.zeros((256, 256, 4), dtype=np.uint8)
    miss = SimpleNamespace(face_landmarks=[], facial_transformation_matrixes=[])

    def run_views(self, *views):
        retry, detail = Mock(), {}
        retry.detect.side_effect = views
        head = recover_head(self.crop, retry, detail)
        self.assertEqual(retry.detect.call_count, detail["attempts"])
        self.assertEqual(detail["attempts"], sum(detail[key] for key in
                                                 ("usable", "no_face", "invalid_transform", "off_center")))
        self.assertEqual(detail["status"], "accepted" if head else "rejected")
        return head, detail

    def test_moderate_turn_recovers_orientation_with_mirror_correction(self):
        head, detail = self.run_views(face(-37.28, -26.19), face(38.10, -26.27))
        self.assertEqual(detail["reason"], "consistent")
        self.assertEqual(detail["yaws"], [-37.28, -38.10])
        self.assertEqual(detail["pitches"], [-26.19, -26.27])
        self.assertAlmostEqual(head.yaw_deg, -37.69)
        self.assertEqual(head.source, "profile_retry")

    def test_agreement_across_profile_boundary(self):
        pair = [HeadObservation(yaw, 20, "face_mesh") for yaw in (51.16, 58.47)]
        self.assertAlmostEqual(consensus(pair).yaw_deg, 54.815)
        self.assertIsNone(consensus([*pair, HeadObservation(-54, 19, "face_mesh")]))
        self.assertIsNone(consensus([*pair, HeadObservation(float("nan"), 19, "face_mesh")]))

    def test_bad_center_rejects_only_that_view_and_requires_two_valid_ones(self):
        head, detail = self.run_views(face(-40, x=0.95), face(41), face(-42), self.miss)
        self.assertEqual(head.yaw_deg, -41.5)
        self.assertEqual(detail["off_center"], 1)
        self.assertEqual(detail["attempts"], 4)
        self.assertEqual(detail["usable"], 2)

    def test_no_pair_is_selected_around_a_conflict(self):
        for views, reason in [
            ([face(32), face(35)], "yaw_spread"),
            ([face(-45), face(45, 21)], "pitch_spread"),
            ([face(-65), self.miss, face(-63), face(35)], "yaw_spread"),
        ]:
            with self.subTest(reason=reason):
                head, detail = self.run_views(*views)
                self.assertIsNone(head)
                self.assertEqual(detail["reason"], reason)

    def test_diagnostics_separate_missing_and_rejected_views(self):
        detail = {}
        self.assertIsNone(recover_head(None, None, detail))
        self.assertEqual((detail["attempts"], detail["reason"]), (0, "no_crop"))
        invalid = face(42)
        invalid.facial_transformation_matrixes = []
        for view, reason in [(self.miss, "no_face"), (invalid, "invalid_transform"),
                             (face(45, x=float("nan")), "off_center"), (face(45), "single_view")]:
            with self.subTest(reason=reason):
                head, detail = self.run_views(view, *[self.miss] * 5)
                self.assertIsNone(head)
                self.assertEqual(detail["reason"], reason)
                self.assertEqual(detail["attempts"], 6)


if __name__ == "__main__":
    unittest.main()
