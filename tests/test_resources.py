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
