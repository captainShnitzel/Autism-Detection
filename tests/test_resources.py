import subprocess
import unittest
from unittest.mock import patch
import load_monitor


class ResourceTests(unittest.TestCase):
    def test_encoder_counter_and_absent_values(self):
        result = subprocess.CompletedProcess([], 0, "0, Board, N/A, 23, 974, 8192, 15\n")
        with patch("load_monitor.subprocess.run", return_value=result):
            gpu = load_monitor.sample_nvidia("test")[0]
        self.assertEqual(gpu["encoderPct"], 15)
        self.assertNotIn("gpuPct", gpu)

    def test_optional_sampling(self):
        with patch.object(load_monitor, "psutil", None):
            counters = load_monitor.ProcessCounters()
            counters.sample()
            self.assertFalse(counters.metrics)

    def test_bounded_admission(self):
        import scheduler
        from unittest.mock import patch
        s = scheduler.Scheduler()
        with patch("scheduler.free_mib", return_value=4096), patch.dict("os.environ",GAZE_DEVICE="auto"):
            a,b = scheduler.Job("face","a"),scheduler.Job("research","a")
            self.assertGreater(s.admit(a),0)
            self.assertEqual(s.admit(b),0)
            self.assertEqual(b.options["GAZE_DEVICE"],"cpu")

    def test_cancel_worker(self):
        import scheduler
        import threading
        import sys
        import os
        s = scheduler.Scheduler()
        ready = threading.Event()
        stopped = threading.Event()
        def worker():
            try:
                with scheduler.launch([sys.executable,"-c","import time; time.sleep(15)"],env=os.environ.copy()) as p:
                    ready.set()
                    p.wait()
            except ValueError:
                stopped.set()
        with patch.dict(os.environ,GAZE_DEVICE="cpu"):
            s.submit("face","id",worker)
            self.assertTrue(ready.wait(4))
            self.assertEqual(s.cancel("id"),1)
            self.assertTrue(stopped.wait(4))
            s.close()
        self.assertFalse(s.jobs)
