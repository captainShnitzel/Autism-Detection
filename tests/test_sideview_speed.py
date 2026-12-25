"""No subject media or external GPU is required by these tests."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import struct
import time
import unittest
from unittest.mock import Mock, patch

import numpy as np

from app import Analysis, ProjectError
import arm_worker
import gpu_backend
from expression_profile import _ordered_batch, choose_view, review_samples, worker_count, PROFILE_VERSION
from infant_focus import HeadWindow


class SideView(unittest.TestCase):
    def test_parallel_completion_order_cannot_change_tracking_or_retries(self):
        frames = [(ms, np.full((140,210,3),i,np.uint8)) for i,ms in
                  enumerate([0,99,218,301,406,514,1110,1208,1300,1401,1502])]
        head = [.3,.2,.7,.8]
        base = (105.,70.,84.)
        def observe(rgb, area, contrast):
            i=int(rgb[0,0,0])
            if np.allclose(area,base) and not contrast:
                if i%3==0:
                    time.sleep(.003)
                if i==3:
                    return None, []
                return [],[(106+i,69.,39.)] if i in (0,1,5,8,10) else []
            if area[0]==105 and not contrast:
                return [],[]
            return [[0,.42,.33,.1,.1, [list(area)]]], []
        tracker = HeadWindow(head)
        serial = []
        for ms,frame in frames:
            row = choose_view(ms,(210,140),head,tracker,
                              lambda box, contrast:observe(frame,box,contrast))
            serial.append([ms,*row])
        tracker=HeadWindow(head)
        with ThreadPoolExecutor(3) as pool:
            parallel = [row for i in (0,4,8)
                        for row in _ordered_batch(frames[i:i+4], head, tracker, observe, pool)]
        self.assertEqual(serial,parallel)
        self.assertEqual(review_samples(serial,1600),review_samples(parallel,1600))
        self.assertEqual(parallel[3][-1],"conflict")
        self.assertIn("tracked",[r[2] for r in serial])

    def test_thread_budget_and_serial_override(self):
        with patch.dict("os.environ",GAZE_THREADS="2",GAZE_PROFILE_WORKERS="12"),patch("os.cpu_count",return_value=16):
            self.assertEqual(worker_count(),2)
        with patch.dict("os.environ",GAZE_PROFILE_WORKERS="1"):
            self.assertEqual(worker_count(),1)

    def test_two_face_protocol_and_squint_channels(self):
        conn=Mock()
        task=gpu_backend.ProfileGPU(conn)
        def response(n,faces):
            data=np.asarray([.4,.7]*478+[.1,.2,.3,.4,.5,.6,.7],dtype="<f4")
            return struct.pack("<4sII",b"GSP1",n,faces)+data.tobytes()*faces
        crop=np.zeros((256,256,3),dtype=np.uint8)
        for n,faces in enumerate((2,0,1),1):
            conn.recv.return_value=response(n,faces)
            result=task.detect_rgb(crop)
            self.assertEqual(len(result.face_landmarks),faces)
            if faces:
                self.assertEqual(len(result.face_landmarks[0]),478)
                scores={v.category_name:v.score for v in result.face_blendshapes[0]}
                self.assertAlmostEqual(scores["eyeSquintRight"],.4)
                self.assertAlmostEqual(scores["jawOpen"],.7)
        for broken in (response(3,0),response(5,1)[:-4],response(6,3),b'',
                       response(8,1)[:-4]+struct.pack("<f",float("nan"))):
            conn.recv.return_value=broken
            with self.assertRaises(RuntimeError):
                task.detect_rgb(crop)

    @patch("arm_worker.scheduler.preference",return_value="auto")
    @patch("arm_worker._profile")
    def test_gpu_drift_is_reported_even_if_events_match(self, probe, pref):
        metrics=dict(samples=12,model="test",workers=3,seconds=2,digest="original")
        review=dict(candidates=[dict(startMs=100,endMs=540)],validMs=970,markers=[])
        saved=dict(profileReview=review,profileMetrics=metrics)
        def compare(digest,**changes):
            probe.return_value=dict(profileReview=review,
                profileMetrics={**metrics,"digest":digest,"renderer":"test","seconds":.6,**changes})
            return arm_worker.compare_profile("a","m",saved,None,Mock())
        self.assertTrue(compare("original")["identical"])
        result=compare("different")
        self.assertFalse(result["identical"])
        self.assertTrue(result["eventsMatch"])
        with self.assertRaises(RuntimeError):
            compare("original",model="other")
        self.assertEqual(saved["profileMetrics"],metrics)

    @patch("app.file_identity",return_value=(8,1))
    @patch("arm_worker.compare_profile")
    def test_trial_result_is_never_assigned_to_the_clip(self, compare, identity):
        projects=Mock()
        projects.video.return_value=(Path("fixture.mp4"),8,(8,1))
        projects.read.return_value={"analysis":None}
        app=Analysis(projects,Path("model.task"))
        app.scheduler=Mock()
        limbs=dict(overlayVersion=4,frames=6,head=[.55,.15,.8,.6],body=[.2,.1,.9,.8],
                   profileReview=dict(candidates=[],version=PROFILE_VERSION),durationMs=500)
        app.states["p"]={"phase":"ready","summary":{"limbs":limbs}}
        before=json.dumps(app.states)
        for value in ({"identical":False},RuntimeError("CPU only")):
            compare.side_effect=[value]
            self.assertEqual(app.start_trial("p")["phase"],"running")
            with self.assertRaises(ProjectError):
                app.start_trial("p")
            params=app.scheduler.submit.call_args.args
            params[2](*params[3:])
            self.assertEqual(app.trial_status("p")["phase"],"ready" if isinstance(value,dict) else "error")
            projects.save_track.assert_not_called()
            self.assertEqual(json.dumps(app.states),before)
            self.assertIsNone(app.trial_active)
        limbs["profileReview"]["skipped"]=True
        with self.assertRaises(ProjectError):
            app.start_trial("p")
