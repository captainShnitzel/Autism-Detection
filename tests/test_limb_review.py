import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from limb_review import Arm, measure_arms, review_limbs, summarize_arms


def frontal_pose():
    def point(x, y):
        return SimpleNamespace(x=x, y=y, z=0, visibility=.9, presence=.9)

    pts = [point(.5, .2) for _ in range(17)]
    pts[11:17] = [point(.6, .5), point(.4, .5), point(.65, .45), point(.35, .45),
                  point(.7, .4), point(.3, .4)]
    return SimpleNamespace(pose_landmarks=[pts], pose_world_landmarks=[pts])


def moving(i):
    return Arm(.15 + .08*i, .1, min(.95, .55 + i*.07), .3)


class ArmReview(unittest.TestCase):
    def test_shoulder_normalization_is_roll_and_scale_invariant(self):
        pose = frontal_pose()
        left = measure_arms(pose, 600, 600)["left"]
        for p in pose.pose_landmarks[0]:
            p.x, p.y = 1-p.y, p.x
        rotated = measure_arms(pose, 300, 300)["left"]
        for a in [left, rotated]:
            self.assertAlmostEqual(a.x, .5)
            self.assertAlmostEqual(a.up, .5)
            self.assertAlmostEqual(a.extension, 1)

    def test_visibility_is_per_arm_and_head_down_does_not_flip_up(self):
        pose = frontal_pose()
        pts = pose.pose_landmarks[0]
        pts[15].visibility = .2
        self.assertEqual(list(measure_arms(pose, 600, 600)), ["right"])
        pts[0].y = .7
        self.assertEqual(measure_arms(pose, 600, 600), {})

    def test_collapsed_shoulders_or_missing_world_fit(self):
        pose = frontal_pose()
        self.assertFalse(measure_arms(pose, 100, 100))
        pose.pose_world_landmarks.clear()
        self.assertFalse(measure_arms(pose, 600, 600))

    def test_missing_is_not_negative_and_static_pose_is_not_motion(self):
        a = Arm(.4, .3, .95, .5)
        for arms, expected in [({}, 0.), ({"left": a}, 1.)]:
            track = [(t, arms) for t in range(0, 500, 50)]
            result = summarize_arms(track, 500)
            self.assertEqual(result["coverage"], expected)
            self.assertEqual(result["sideCoverage"]["right"], 0.)
            self.assertTrue(result["reviewOnly"])
            self.assertEqual(result["gesture"], [])
            self.assertEqual(result["reach"], [])

    def test_irregular_pts_short_gap_keeps_only_observed_time(self):
        times = [0, 35, 80, 120, 170, 210, 260, 290, 337, 380]
        track = [(t, {"left": moving(i)} if i != 3 else {}) for i, t in enumerate(times)]
        with patch("limb_review._track", return_value=(track, 420)):
            result = review_limbs("synthetic")
        self.assertEqual(result["trackedMs"], 370)
        self.assertEqual(result["coverage"], 370/420)
        self.assertEqual(len(result["reach"]), 1)
        reach = result["reach"][0]
        self.assertEqual(reach["unobservedMs"], 50)
        self.assertEqual(reach["side"], "left")
        self.assertIn(reach["peakMs"], times)
        self.assertLess(reach["peakMs"], reach["endMs"])
        json.dumps(result, allow_nan=False)

    def test_long_gap_does_not_create_action(self):
        track = [(t, {"right": moving(0 if t < 500 else 8)})
                 for t in (0, 50, 100, 150, 500, 550, 600, 650)]
        result = summarize_arms(track, 700)
        self.assertEqual(result["trackedMs"], 450)
        self.assertEqual(result["gesture"], [])
        self.assertEqual(result["reach"], [])

    def test_waving_need_not_be_a_reach(self):
        xs = [.1, .25, .4, .55, .7, .65, .5, .35, .2, .1]
        samples = [(50*i, {"right": Arm(x, .2, .75, .3)}) for i, x in enumerate(xs)]
        result = summarize_arms(samples, 500)
        self.assertEqual(len(result["gesture"]), 1)
        self.assertEqual(result["gesture"][0]["side"], "right")
        self.assertEqual(result["reach"], [])

    def test_sustained_lift_uses_depth_and_measured_release(self):
        # The hand rises below shoulder level, moves forward, then lowers.
        low = Arm(.94, -1.15, .95, .10)
        middle = Arm(.76, -.74, .90, .30)
        held = Arm(.43, -.33, .75, .58)
        positions = [low]*6 + [middle]*4 + [held]*20 + [middle]*2 + [low]*5
        for side, sign in [("left", 1), ("right", -1)]:
            track = [(50*i, {side: Arm(sign*a.x, a.up, a.extension, a.forward)})
                     for i, a in enumerate(positions)]
            result = summarize_arms(track, 50*len(track))
            self.assertEqual(result["reach"], [])
            self.assertEqual(len(result["gesture"]), 1)
            event = result["gesture"][0]
            self.assertEqual(event["method"], "sustained hand lift")
            self.assertEqual(event["side"], side)
            self.assertEqual(event["unobservedMs"], 0)
            self.assertEqual((event["startMs"], event["endMs"]), (250, 1600))

    def test_no_lift_for_gaps_brief_motion_flat_depth_or_no_release(self):
        low = Arm(.94, -1.15, .95, .10)
        middle = Arm(.76, -.74, .90, .30)
        held = Arm(.43, -.33, .75, .58)
        flat = Arm(.43, -.33, .75, .10)
        onset, release = [low]*6 + [middle]*4, [middle]*2 + [low]*5
        for positions in [onset + [held]*8 + release, onset + [flat]*20 + release,
                          onset + [held]*20, onset + [held]*12 + [None] + [held]*10 + release,
                          [held]*20 + release, onset + [held]*85 + release]:
            track = [(50*i, {"left": a} if a else {}) for i, a in enumerate(positions)]
            result = summarize_arms(track, 50*len(track))
            self.assertEqual(result["gesture"], [])

    def test_reject_bad_timestamps(self):
        with self.assertRaises(ValueError):
            summarize_arms([(200, {}), (100, {})], 400)


if __name__ == "__main__":
    unittest.main()
