import os
import tempfile
from pathlib import Path
from unittest import TestCase, mock
from test_frame_store import clip, read
from frame_store import FramePool
from video_decode import wants_nvdec


class DecodeTests(TestCase):
    def test_cpu_override(self):
        with mock.patch.dict(os.environ, GAZE_NVDEC="1", GAZE_DEVICE="cpu"):
            self.assertFalse(wants_nvdec())

    def test_hardware_failure_restarts_in_software(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/"input.mp4"
            clip(path)
            pool = FramePool()
            try:
                with (mock.patch.dict(os.environ, GAZE_NVDEC="1", GAZE_DEVICE="auto"),
                      mock.patch("video_decode.candidate", side_effect=RuntimeError("driver")),
                      pool.use(path) as s):
                    self.assertEqual(len(read(path)),31)
                    self.assertEqual(s.stats["nvdecFallback"],"RuntimeError")
                    self.assertEqual(s.stats["decoder"],"software")
            finally:
                pool.close()
