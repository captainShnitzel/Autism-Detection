"""Arm overlay tests use synthetic poses and a stub worker."""
import json
import time
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

import arm_worker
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
    @patch("arm_motion.refine")
    @patch("arm_motion.appearance", return_value={})
    @patch("arm_motion.calibration", return_value=(0, (15,23), 40, -1))
    @patch("limb_review._track", return_value=([(0,{}),(33,{})],66))
    def test_calibrated_arm_worker_can_finish_before_profile(self, track, calibration, appearance, refine):
        def samples(video, model, body, head, joints, extra, *_):
            extra["size"] = [640,480]
            return [(0,{}),(33,{})],66
        track.side_effect = samples
        log = Mock()
        result = review_limbs("fixture", body=[0,0,1,1], head=[.6,.2,.95,.7],
                              progress=log, defer_profile=True)
        self.assertTrue(result["profilePending"])
        self.assertIn("joints",result)
        log.assert_called_once_with(66,95)
        refine.assert_called_once()

    @patch("app.file_identity", return_value=(8,1))
    @patch("arm_worker._attempt")
    @patch("app.arm_worker.run")
    def test_retry_after_worker_failure_keeps_full_arm_and_profile_evidence(self, run, attempt, identity):
        projects = Mock()
        projects.read.return_value = {"analysis": None}
        projects.video.return_value = (Path("fixture.mp4"),8,(8,1))
        projects.track.return_value = b"saved face"
        analysis = Analysis(projects,Path("model.task"))
        self.addCleanup(analysis.scheduler.close)
        analysis.states["p"] = {"phase":"ready","summary":{"processed":2,"sceneRun":{"saved":True}}}
        run.return_value = dict(frames=2,live=False,durationMs=66,profilePending=True,
            joints={},reach=[{"startMs":0,"endMs":33}],head=[.6,.2,.95,.7],body=[0,0,1,1],
            overlayVersion=OVERLAY_VERSION, selection="auto")
        from expression_profile import PROFILE_VERSION
        profile={"version":PROFILE_VERSION,"validMs":66,"candidates":[]}
        attempt.side_effect=[RuntimeError("parallel failure"), {"profileReview":profile}]
        analysis.motion_active="p"
        analysis.movements["p"]={"phase":"running"}
        analysis.run_movement("p",Path("fixture.mp4"),(8,1),None,None,analysis.states["p"],True)
        self.assertEqual([item.kwargs['single'] for item in attempt.call_args_list],[False, True])
        summary=analysis.status("p")["summary"]
        self.assertTrue(summary["sceneRun"]["saved"])
        self.assertEqual(summary["limbs"]["profileReview"],profile)
        self.assertNotIn("profilePending",summary["limbs"])
        self.assertEqual(summary["limbs"]["reach"],[{"startMs":0,"endMs":33}])
        self.assertTrue(analysis.start_movement("p",{"automatic":True})["cached"])

    @patch("arm_worker._attempt")
    def test_double_profile_failure_marked_and_can_retry(self, attempt):
        saved={"head":[0,0,.3,.5],"body":[0,0,1,1],"durationMs":100,"frames":3}
        attempt.side_effect=[RuntimeError("parallel"), RuntimeError("serial"), {"profileReview":{"validMs":40}}]
        def refresh():
            return arm_worker.refresh_profile("input","model",saved,lambda data:None)
        self.assertEqual(refresh()["profileReview"]["error"],"RuntimeError")
        self.assertEqual(refresh()["profileReview"],{"validMs":40})
        self.assertNotIn("profileReview",saved)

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
        rows = list(_frames(SimpleNamespace(start_time=0, duration=800000), new_detector,
                            [0, 0, 1, 1], [.45, .1, .55, .3], joints))
        self.assertEqual([t for t, _ in rows], times)
        self.assertEqual(list(joints), ["720"])
        self.assertEqual(new_detector.call_count, 2)

    @patch("limb_review._track")
    def test_overlay_times_respect_irregular_pts_and_tracking_breaks(self, track):
        def samples(video, model, body, head, joints, *args):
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
    @patch("app.arm_worker.run")
    def test_old_cache_and_changed_region_refresh_only_arms(self, worker, identity):
        projects = Mock()
        projects.read.return_value = {"analysis": None}
        projects.video.return_value = (Path("private.mp4"), 8, (8, 1))
        projects.track.return_value = b"face track"
        analysis = Analysis(projects, Path("model.task"))
        summary = {"processed": 2, "sceneRun": {"saved": True}, "limbs": {"frames": 2}}
        analysis.states["clip"] = {"phase": "ready", "summary": summary}
        result = {"overlayVersion": OVERLAY_VERSION, "frames": 2, "joints": {}}
        worker.side_effect = [result.copy(), {**result, "body":[0,.1,.9,1], "head":[.1,.2,.6,.55]},
                              {**result, "frames": 1}]
        def run(args):
            analysis.start_movement("clip", args)
            for _ in range(100):
                state = analysis.movement_status("clip")
                if state["phase"] != "running":
                    return state
                time.sleep(.01)
            self.fail("Arm pass did not finish")

        first = run({})
        self.assertEqual(first["phase"], "ready")
        self.assertEqual(first["result"]["frames"], 2)
        self.assertTrue(run({})["cached"])
        self.assertEqual(worker.call_count, 1)
        projects.save_track.assert_called_once_with("clip", {**summary, "limbs": first["result"]}, b"face track")
        areas = {"body": [0, .1, .9, 1], "head": [.1, .2, .6, .55]}
        self.assertEqual(run(areas)["phase"], "ready")
        self.assertEqual(worker.call_count, 2)
        self.assertEqual(worker.call_args.args[2:4], (areas["body"], areas["head"]))
        self.assertTrue(run({"automatic": True})["cached"])
        self.assertEqual(run({})["phase"], "error")
        self.assertEqual(projects.save_track.call_count, 2)
        self.assertIsNone(analysis.motion_active)
        with self.assertRaises(ProjectError):
            analysis.start_movement("clip", {"body": areas["body"]})

    @patch("app.file_identity", return_value=(8, 1))
    @patch("app.arm_worker.run")
    def test_simultaneous_progress_and_arms_finish_before_face(self, worker, _):
        projects = Mock()
        projects.read.return_value = {"analysis": None}
        projects.video.return_value = (Path("fixture.mp4"), 8, (8, 1))
        projects.track.return_value = b"current"
        analysis = Analysis(projects, Path("model.task"))
        analysis.states["p"] = {"phase":"running", "percent":27}
        analysis.active = "p"
        called, release = threading.Event(), threading.Event()

        def track(path, model, body, head, origin, progress, discover):
            progress({"percent":53})
            called.set()
            release.wait(2)
            return {"frames": 15, "joints": {}}

        worker.side_effect = track
        analysis.start_movement("p", {"automatic":True})
        self.assertTrue(called.wait(2))
        self.assertEqual(analysis.start_movement("p", {})["percent"], 53)
        self.assertEqual(analysis.status("p")["percent"], 27)
        self.assertTrue(worker.call_args.args[-1])
        release.set()
        for _ in range(150):
            if analysis.movement_status("p")["percent"] == 99:
                break
            time.sleep(.01)
        self.assertEqual(analysis.movement_status("p")["percent"], 99)
        projects.save_track.assert_not_called()
        with analysis.finished:
            analysis.states["p"] = {"phase":"ready","summary":{"processed":15, "marker":1}}
            analysis.active = None
            analysis.finished.notify_all()
        for _ in range(100):
            if analysis.motion_active is None:
                break
            time.sleep(.01)
        self.assertEqual(analysis.movement_status("p")["phase"], "ready")
        self.assertEqual(analysis.status("p")["summary"]["marker"], 1)
        self.assertEqual(projects.save_track.call_count, 1)
        self.assertEqual(worker.call_count, 1)
