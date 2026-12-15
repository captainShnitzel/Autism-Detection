from copy import deepcopy
import json
import unittest

import numpy as np

from angular_filter import axes
from temporal_pose import recover_temporal


def track(times=(0, 25, 66, 100), profile=False):
    observations = []
    samples = []
    for i, t in enumerate(times):
        o = dict(timestamp_ms=t, reason="no_profile_consensus", head=None, eyes=None,
                 passes="missing", body=dict(center_x=.55, center_y=.42,
                                             shoulder_span_px=140, min_visibility=.95))
        sample = [t]
        if i in (0, len(times)-1):
            yaw = 30 if i == 0 else 42
            o["head"] = dict(source="profile_retry" if profile else "face_mesh",
                             yaw_deg=yaw, pitch_deg=0, roll_deg=0)
            if profile:
                o["reason"] = "profile_consensus"
            else:
                o["reason"] = "eyes_unusable"
                o["mesh"] = {"rotation": axes(np.deg2rad(yaw), 0).round(5).tolist()}
                sample.extend([.52, .45])
        samples.append(sample)
        observations.append(o)
    return observations, samples


class TemporalPose(unittest.TestCase):
    def test_interpolates_at_presentation_times_and_preserves_missing_evidence(self):
        obs, samples = track()
        old, old_samples = deepcopy((obs, samples))
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 2)
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)
        self.assertEqual(samples, old_samples)
        self.assertEqual([obs[0], obs[-1]], [old[0], old[-1]])
        for i, yaw in ((1, 33.), (2, 37.92)):
            self.assertEqual(obs[i]["head"]["source"], "temporal_3d")
            self.assertAlmostEqual(obs[i]["head"]["yaw_deg"], yaw, places=2)
            self.assertEqual(obs[i]["temporal"]["anchor_source"], "mesh")
            self.assertEqual(obs[i]["temporal"]["before_ms"], 0)
            self.assertEqual(obs[i]["temporal"]["after_ms"], 100)
            restored = {**obs[i], "head": None}
            restored.pop("temporal")
            self.assertEqual(old[i], restored)
        json.dumps(obs, allow_nan=False)

    def test_uses_short_arc_across_roll_wrap_and_prefers_consistent_fit(self):
        obs, samples = track(times=(0, 50, 100))
        for row, angle in [(obs[0], 177), (obs[-1], -177)]:
            c, s = np.cos(np.deg2rad(angle)), np.sin(np.deg2rad(angle))
            row["fitted"] = dict(rotation=[[c,-s,0],[s,c,0],[0,0,1]])
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 1)
        self.assertEqual(obs[1]["temporal"]["anchor_source"], "fitted")
        self.assertAlmostEqual(abs(obs[1]["head"]["roll_deg"]), 180)
        self.assertAlmostEqual(obs[1]["temporal"]["angle_deg"], 6)

    def test_consistent_profile_anchors_across_modest_turn(self):
        obs, samples = track(profile=True)
        obs[1]["tracking"] = dict(full_frame="no_anchor",
                                  crop=dict(reason="single_view", yaws=[32], pitches=[2]))
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 2)
        self.assertEqual(obs[1]["temporal"]["anchor_source"], "profile_retry")
        self.assertEqual(obs[1]["head"]["yaw_deg"], 33)

    def test_no_extrapolation_long_gap_bad_timestamps_or_fast_motion(self):
        for times in ((0, 33, 151), (0, 20, 40), (0, 0, 80), (0, 35, 30, 100)):
            obs, samples = track(times)
            self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)
        obs, samples = track()
        self.assertEqual(recover_temporal(obs[1:], samples[1:], 576, 1024), 0)
        self.assertEqual(recover_temporal(obs[:-1], samples[:-1], 576, 1024), 0)
        samples[1][0] += 1
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)

    def test_conflict_anywhere_blocks_entire_gap(self):
        for problem in (dict(passes="conflict"), dict(reason="subject_rejected"),
                        dict(tracking=dict(full_frame="subject_rejected")),
                        dict(tracking=dict(full_frame="no_anchor")),
                        dict(tracking=dict(crop=dict(reason="pitch_spread"))),
                        dict(tracking=dict(crop=dict(reason="single_view", off_center=1))),
                        dict(tracking=dict(crop=dict(reason="single_view", yaws=[-45]))),
                        dict(body=None)):
            obs, samples = track()
            obs[2].update(problem)
            old = deepcopy(obs)
            self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)
            self.assertEqual(obs, old)
        obs, samples = track()
        obs[0]["passes"] = "head_conflict"
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)

    def test_reject_unreliable_or_incompatible_anchors(self):
        for bad in ("temporal_3d", "pose_profile", "face_mesh"):
            obs, samples = track(profile=True)
            obs[0]["head"]["source"] = bad
            self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)
        for bad in (np.diag([-1,1,1]), np.full((3,3), np.nan), axes(-.9, 0)):
            obs, samples = track()
            obs[0]["mesh"]["rotation"] = bad.tolist()
            self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)
        obs, samples = track(profile=True)
        obs[0]["head"]["roll_deg"] = None
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)

    def test_reject_position_scale_and_visibility_discontinuities(self):
        for bad in (dict(center_x=.01), dict(shoulder_span_px=280), dict(min_visibility=.1)):
            for profile in (False, True):
                obs, samples = track(profile=profile)
                obs[2]["body"].update(bad)
                self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)
        obs, samples = track()
        samples[0][-1] = .9
        self.assertEqual(recover_temporal(obs, samples, 576, 1024), 0)
