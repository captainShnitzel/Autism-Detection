import os
from unittest import TestCase, mock
import arm_worker
import face_analysis


@mock.patch.dict(os.environ, GAZE_NATIVE_GPU="1", GAZE_DEVICE="auto")
class NativeRoute(TestCase):
    def test_unsupported_delegate_restarts_on_webgl(self):
        with mock.patch.object(face_analysis, "run_attempt",
                               side_effect=[RuntimeError("no delegate"), ({},b"ok")]) as run:
            summary, _ = face_analysis.run_face_worker("file","model",mock.Mock())
        self.assertEqual([args.args[3] for args in run.call_args_list], ["--native","--gpu"])
        self.assertEqual(summary["nativeFallback"],"no delegate")

    def test_arm_restart_discards_both_failures(self):
        with mock.patch.object(arm_worker, "_attempt",
                               side_effect=[RuntimeError("native"),RuntimeError("web"),{}]) as run:
            summary = arm_worker.run("file","model",None,None,None,mock.Mock())
        self.assertEqual([args.args[4] for args in run.call_args_list], ["native",True,False])
        self.assertEqual(summary, dict(nativeFallback="native",gpuFallback="web"))

    def test_explicit_cpu_has_priority(self):
        with mock.patch.dict(os.environ, GAZE_DEVICE="cpu"), mock.patch.object(face_analysis,"run_attempt") as run:
            face_analysis.run_face_worker("file","model",mock.Mock())
            self.assertEqual(run.call_args.args[3],"--track")
