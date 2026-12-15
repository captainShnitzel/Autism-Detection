import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import av
import numpy as np

from face_analysis import requested_passes
from second_pass import reconcile, reverse_frames


class ReverseTracking(unittest.TestCase):
    def test_agreement(self):
        self.assertEqual(reconcile((10, 8), (12, 6)), ((11, 7), "both"))
        self.assertEqual(reconcile(None, (10, 8)), ((10, 8), "reverse"))
        self.assertEqual(reconcile((2, 1), None), ((2, 1), "forward"))
        self.assertEqual(reconcile((45, 10), (-40, 10)), (None, "conflict"))

    def test_pass_preference(self):
        with patch.dict(os.environ, GAZE_PASSES="1"):
            self.assertEqual(requested_passes(), 1)
        with patch.dict(os.environ, GAZE_PASSES="2"):
            self.assertEqual(requested_passes(), 2)

    def test_reverse_frames_across_blocks(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "synthetic.mkv"
            with av.open(str(path), "w") as out:
                stream = out.add_stream("ffv1", rate=25)
                stream.cctx.width, stream.cctx.height, stream.cctx.pix_fmt = 48, 32, "yuv420p"
                for i in range(201):
                    pixels = np.full((32, 48, 3), i, dtype=np.uint8)
                    for packet in stream.encode(av.VideoFrame.from_ndarray(pixels, format="rgb24")):
                        out.mux(packet)
                for packet in stream.encode():
                    out.mux(packet)
            stamps = [[40*i] for i in range(201)]
            for gpu in (True, False):
                frames = list(reverse_frames(path, stamps, gpu))
                self.assertEqual([i for i, _ in frames], list(range(200, -1, -1)))
                for i, image in frames:
                    self.assertEqual(image.shape, (32, 48, 4 if gpu else 3))
                    self.assertLessEqual(abs(int(image[0, 0, 0]) - i), 3)
