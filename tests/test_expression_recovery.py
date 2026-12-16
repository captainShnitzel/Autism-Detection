"""Only validated mouth measurements may survive a failed crop gaze fit."""
from dataclasses import replace
from types import SimpleNamespace as NS
import unittest

from crop_evidence import apply_crop_evidence, paired_mouth
from observations import BodyObservation


def view(mirrored=False, scale=1., left=.8, right=.1):
    points = [NS(x=.5, y=.5) for _ in range(478)]
    for i, x in ((33, -.16), (263, .16), (61, -.08), (291, .08)):
        points[i].x += scale * x
    scores = dict(mouthSmileLeft=left, mouthSmileRight=right, eyeBlinkLeft=.2,
                  eyeBlinkRight=.3, cheekSquintLeft=.4, cheekSquintRight=.5)
    categories = [NS(category_name=k, score=v) for k, v in scores.items()]
    return scale, mirrored, NS(face_landmarks=[points], face_blendshapes=[categories])


class MouthRecovery(unittest.TestCase):
    body = BodyObservation(.5, .5, 80, .95, .01)

    def setUp(self):
        self.views = [view(), view(True, .75, left=.2, right=.9)]

    def test_asymmetric_mouth_uses_corresponding_corners_only(self):
        self.assertEqual(paired_mouth(self.views, self.body, 320, 240),
                         {"source": "crop_mouth", "smileLeft": .85, "smileRight": .15})

    def test_unverified_views_are_rejected(self):
        for views in [self.views[:1], [view(), view()], [view(), view(True)]]:
            self.assertIsNone(paired_mouth(views, self.body, 320, 240))
        for body in [replace(self.body, min_visibility=.4), replace(self.body, center_x=0),
                     replace(self.body, shoulder_span_px=34)]:
            self.assertIsNone(paired_mouth(self.views, body, 320, 240))
        self.views[0][2].face_landmarks[0][61] = None
        self.assertIsNone(paired_mouth(self.views, self.body, 320, 240))
        self.views[0] = view()
        for x in (.6, float("nan")):
            self.views[0][2].face_landmarks[0][1].x = x
            self.assertIsNone(paired_mouth(self.views, self.body, 320, 240))

    def test_commit_only_after_head_agreement_and_never_change_gaze(self):
        mouth = paired_mouth(self.views, self.body, 320, 240)
        for changes, expected in [({}, mouth), ({"passes": "head_conflict"}, None),
                                  ({"reason": "subject_rejected"}, None),
                                  ({"reverse_yaw": 25}, None),
                                  ({"expression": {"source": "reverse"}}, {"source": "reverse"})]:
            row = {"head": {"source": "profile_retry", "yaw_deg": 0}, "passes": "missing",
                   "reason": "profile_consensus", "tracking": {"crop": {"status": "accepted"}},
                   "_crop_mouth": mouth, **changes}
            gaze, samples = [[200]], [[200]]
            self.assertEqual(apply_crop_evidence([row], gaze, samples), 0)
            self.assertEqual(row.get("expression"), expected)
            self.assertNotIn("_crop_mouth", row)
            self.assertNotIn("paired_crop", row["tracking"])
            self.assertEqual((gaze, samples), ([[200]], [[200]]))
