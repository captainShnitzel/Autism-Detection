import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

import numpy as np

from crop_evidence import paired_view, apply_crop_evidence, crop_lip_points
from observations import EyeSample, EyeObservation, FrameObservation, BodyObservation


def observation(width):
    e = EyeSample("ok",width,.25,.04,.02,.04,.35,.015,.008)
    return FrameObservation(0, eyes=EyeObservation(.03,.03,2),left=e,right=e)


class CropEvidence(unittest.TestCase):
    body = BodyObservation(.4,.6,64,.95,.1)
    face = NS(face_landmarks=[[NS(x=.75,y=.25)]*478],facial_transformation_matrixes=[np.eye(4)])
    pair = [(1.,False,face),(1.,True,face)]

    def signal(self, width=20, other=-10):
        obs=observation(width)
        with patch("crop_evidence.measure_frame",side_effect=[(obs,(8,1)),(obs,(other,3))]):
            return paired_view(self.pair,self.body,320,320,[1])

    def test_inverse_map_width_and_mirrored_yaw(self):
        s=self.signal()
        self.assertEqual(s["direction"],[9,2])
        self.assertEqual(s["coordinates"],[.5,.5])
        self.assertEqual(s["left"]["width_px"],10)

    def test_lip_dots_invert_the_normal_crop_at_its_own_zoom(self):
        views = [(1., True, self.face), (2., False, self.face)]
        dots = crop_lip_points(views, self.body, 320, 160)
        self.assertEqual(dots, [(.45, .5)]*40)
        self.assertIsNone(crop_lip_points(views[:1], self.body, 320, 160))
        self.assertIsNone(crop_lip_points(views, self.body, 16, 16))

    def test_mouth_only_dots_follow_crop_acceptance_without_replacing_eye_samples(self):
        for reason in ("profile_consensus", "subject_rejected", "crop_rejected"):
            lips = [(.45, .5)]*40
            row = {"_crop_lips": lips, "_crop_mouth": {"source": "crop_mouth"},
                   "reason": reason, "head": {"source": "profile_retry", "yaw_deg": 0},
                   "tracking": {"crop": {"status": "accepted"}}}
            samples, gaze = [[42]], [[42]]
            apply_crop_evidence([row], gaze, samples)
            self.assertEqual(samples, [[42]])
            self.assertEqual(gaze, [[42]])
            self.assertNotIn("_crop_lips", row)
            self.assertEqual(row.get("_lips"), lips if reason == "profile_consensus" else None)

    def test_rejects_small_eyes_one_view_and_conflicting_angles(self):
        self.assertIsNone(self.signal(width=14))
        self.assertIsNone(self.signal(other=10))
        self.assertIsNone(paired_view(self.pair[:1],self.body,320,320,[1]))

    def test_never_overwrites_an_existing_or_conflicted_fit(self):
        for mode,angles,original in [("missing",[],False),("forward",[5,2],True),
                                     ("conflict",[],True),("head_conflict",[],True)]:
            with self.subTest(mode=mode):
                o={"_paired":self.signal(),"_crop_lips":[(.5,.5)],"head":{"source":"profile_retry","yaw_deg":0},
                   "reason":"profile_consensus","passes":mode,"tracking":{"crop":{"status":"accepted"}}}
                gaze=[[42,*angles]]
                count=apply_crop_evidence([o],gaze,[[42]])
                self.assertNotIn("_paired",o)
                self.assertNotIn("_crop_lips",o)
                self.assertEqual(o.get("_lips"),None if original else [(.5,.5)])
                self.assertEqual(count,0 if original else 1)
                self.assertEqual(gaze[0],[42,*angles] if original else [42,9,2])
