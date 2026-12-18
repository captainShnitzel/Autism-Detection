import json
import os
import struct
import unittest
from unittest.mock import Mock, patch

import numpy as np

import arm_motion as motion
import arm_selection
import arm_worker
from gpu_backend import WebTask


class MotionTests(unittest.TestCase):
    def test_no_gap_filling_or_phase_shift_at_an_interior_peak(self):
        times = list(range(0, 700, 20))

        def frame(t):
            return [[[0.2, 0.5], [0.35, 0.55], [0.5 + (0.1 if t == 300 else 0), 0.6]], None]

        joints = {str(t): frame(t) for t in times if t != 580}
        for t in times:
            if t > 580:
                joints[str(t)][0][2] = [0.9, 0.6]
        s = motion.smooth(times, joints, 3)
        self.assertNotIn("580", s)
        self.assertEqual(s["560"], motion.smooth(times[:29], joints, 3)["560"])
        self.assertEqual(s["600"][0][2], [0.9, 0.6])
        self.assertLess(s["300"][0][2][0], 0.6)
        self.assertEqual(joints["300"][0][2][0], 0.6)
        self.assertGreater(s["300"][0][2][0], s["280"][0][2][0])
        self.assertAlmostEqual(s["280"][0][2][0], s["320"][0][2][0], places=4)

    def test_one_arm_extension_and_direction(self):
        times = list(range(0, 800, 40))
        shoulder = [0.2, 0.5]

        def run(still, target):
            joints = {}
            for t in times:
                r = 0 if still else max(0, min(1, (t - 80) / 240))
                chain = [shoulder, [0.3, 0.59 - 0.09 * r], [0.33 + 0.12 * r, 0.5]]
                joints[str(t)] = [chain, None]
            output = {
                "head": [0, 0, 0.3, 0.3],
                "durationMs": 800,
                "reach": [],
                "joints": joints,
                "trackedMs": 0,
            }
            motion.refine(
                output,
                times,
                [False] * len(times),
                {"size": (800, 800), "alternate": {}, "targets": {str(t): target for t in times}},
            )
            return output

        self.assertEqual(run(True, [0.7, 0.5])["reach"], [])
        self.assertEqual(len(run(False, [0.7, 0.5])["caregiverReach"]), 1)
        self.assertEqual(run(False, [0, 0.5])["caregiverReach"], [])
        unknown = run(False, None)
        self.assertEqual(unknown["caregiverMs"], 0)
        self.assertIsNone(unknown["reach"][0]["towardCaregiver"])

    def test_target_cannot_jump_or_coast(self):
        for stop, second in [(400, None), (400, [0.92, 0.15]), (900, [0.2, 0.15])]:
            self.assertIsNone(
                motion.caregiver(140, {"0": [0.1, 0.15], str(stop): second}, [0, stop], (100, 100))
            )

    def test_appearance_alone_cannot_make_an_event(self):
        times = list(range(0, 1000, 40))
        cues = {t: (22 if t > 400 else 0, 50, 30, None) for t in times}
        result = {
            "head": [0, 0, 0.3, 0.3],
            "durationMs": 1000,
            "reach": [],
            "joints": {},
            "trackedMs": 0,
        }
        extra = {"size": (120, 120), "alternate": {}, "targets": {}}
        motion.refine(result, times, [False] * len(times), extra, (0, [80, 60], 40, -1), cues)
        self.assertFalse(result["reach"])
        self.assertEqual(result["overlayMs"], 0)

    def test_profile_flow_needs_motion_recent_pose_and_separate_target(self):
        times = list(range(0, 1200, 40))
        ends = {t: t + 40 for t in times}
        skeleton = {str(t): [[[0.60, 0.70], [0.48, 0.8], None], None] for t in times[:10]}

        def run(flow=(0, -2), target=(20, 20), visible=True):
            cues = {t: (0, 110, 135, None) for t in times}
            for i, t in enumerate(times[12:23]):
                cues[t] = (18 + min(i, 7), 68, 120 - min(i * 4, 30), flow)
            return list(
                motion._supported(
                    times,
                    [skeleton if visible else {}],
                    (200, 200),
                    (0, [120, 140], 60, -1),
                    cues,
                    lambda t: target,
                    ends,
                    3,
                )
            )

        self.assertEqual(run(flow=None), [])
        self.assertEqual(run(flow=(0, 2)), [])
        self.assertEqual(run(target=None), [])
        self.assertEqual(run(target=(190, 150)), [])
        self.assertEqual(run(visible=False), [])
        (event,) = run()
        self.assertTrue(event["towardCaregiver"])
        self.assertEqual(event["method"], "profile flow")
        self.assertNotIn(str(event["peakMs"]), skeleton)

    def test_sparse_flow_measures_translated_features_and_rejects_an_empty_mask(self):
        old = np.random.default_rng(6).integers(0, 256, (96, 96), dtype=np.uint8)
        image = np.roll(old, -2, axis=0)
        args = (image, old, (15, 22), np.array([72, 70]), 70)
        seen = np.ones_like(old, dtype=bool)
        np.testing.assert_allclose(motion._arm_flow(*args, seen), [0, -2], atol=0.25)
        self.assertIsNone(motion._arm_flow(*args, ~seen))

    def test_tip_motion_cannot_bridge_a_flow_gap(self):
        stamps = list(range(0, 200, 40))
        cues = {t: (22, 80, 80 - i * 6, (0, -2)) for i, t in enumerate(stamps)}
        self.assertTrue(motion._lifting(stamps, cues, 0, 160, 60))
        cues[80] = (22, 80, 68, None)
        self.assertFalse(motion._lifting(stamps, cues, 0, 160, 60))

    def test_scout_needs_repeated_unequal_separate_bodies(self):
        small = ((600, 380), (520, 370), 16)
        big = ((100, 200), (140, 390), 100)
        self.assertIsNone(arm_selection.suggest([[small, big]] * 2, (900, 450)))
        self.assertIsNone(arm_selection.suggest([[small, small]] * 10, (900, 450)))
        body, head = arm_selection.suggest([[small, big]] * 4, (900, 450))
        self.assertLess(body[0], head[0])
        self.assertLess(head[0], 600 / 900)
        self.assertGreater(head[2], 600 / 900)
        self.assertLessEqual(body[-1], 1)

    @patch.dict(os.environ, GAZE_DEVICE="auto")
    @patch("arm_worker._attempt")
    def test_context_loss_starts_new_pass_on_cpu(self, attempt):
        attempt.side_effect = [RuntimeError("lost"), {"frames": 1, "joints": {}}]
        log = []
        result = arm_worker.run("input", "task", None, None, None, log.append)
        self.assertEqual([call.args[4] for call in attempt.call_args_list], [True, False])
        self.assertEqual(result["gpuFallback"], "lost")
        self.assertIn({"gpuWorker": None}, log)
        self.assertEqual(log[-1]["percent"], 0)

    def test_three_pose_streams_transmit_pixels_and_reset_independently(self):
        conn = Mock()
        conn.recv.return_value = json.dumps(
            {"poses": [[[0.5, 0.3, 0.96, 0.72]]], "world": [[[1, 2, 3]]], "ms": 2}
        )
        for slot in (5, 6, 7):
            task = WebTask(conn, slot)
            for t in (0, 34):
                pose = task.detect_for_video(np.zeros((10, 20, 4), dtype="uint8"), t)
                self.assertEqual(pose.pose_landmarks[0][0].presence, 0.72)
                header, pixels = conn.send.call_args.args[0]
                self.assertEqual(struct.unpack("<4I", header), (slot + 3 if not t else slot, 20, 10, t))
                self.assertEqual(len(pixels), 800)
