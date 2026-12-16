import os
import struct
import subprocess
import threading
import unittest
from unittest.mock import Mock, patch

import numpy as np

from expressions import expression_scores
from frame_pipeline import prepared
from gpu_backend import WebTask, unpack_face
from load_monitor import sample_nvidia, summary


def packet(task=4, stamp=0, count=478):
    header = struct.pack("<4s5Id", b"GRF1", task, stamp, count, 16, 6, 1.5)
    return header + np.asarray([.5, .25, -.125] * count + list(range(16)) +
                               [.4, .1, .3, .6, 0, .5], dtype="<f4").tobytes()


class DecodeAndExchange(unittest.TestCase):
    def test_decode_order_and_failure_propagation(self):
        for option in ("0", "1"):
            seen = []
            def source():
                for i in (11, 4, 1):
                    seen.append(threading.get_ident())
                    yield i
                raise ValueError("bad frame")
            with patch.dict(os.environ, GAZE_PREFETCH=option), prepared(source()) as frames:
                self.assertEqual([next(frames) for _ in range(3)], [11, 4, 1])
                with self.assertRaisesRegex(ValueError, "bad frame"):
                    next(frames)
            self.assertEqual(len(set(seen)), 1)
            self.assertEqual(seen[0] == threading.get_ident(), option == "0")

    def test_early_exit_closes_the_decoder(self):
        state = []
        def source():
            try:
                for i in range(100):
                    state.append(i)
                    yield i
            finally:
                state.append("closed")
        with patch.dict(os.environ, GAZE_PREFETCH="1"), prepared(source()) as frames:
            self.assertEqual(next(frames), 0)
        self.assertEqual(state, [0, 1, "closed"])

    def test_two_detections_share_one_upload(self):
        conn = Mock()
        data = packet()
        conn.recv.side_effect = [data, data]
        task = WebTask(conn, 2)
        image = np.zeros((256, 256, 4), dtype=np.uint8)
        pair = task.detect_pair(image)
        self.assertEqual(conn.send.call_count, 1)
        self.assertEqual((task.exchanges, task.calls, task.web_ms), (1, 2, 3))
        self.assertEqual((task.result_bytes, task.pixel_bytes), (2*5856, image.nbytes))
        self.assertEqual(conn.send.call_args.args[0][0], struct.pack("<4I", 4, 256, 256, 0))
        self.assertEqual(len(pair), 2)
        for face in pair:
            self.assertEqual(len(face.face_landmarks[0]), 478)
            self.assertEqual(face.face_landmarks[0][477].z, -.125)
            self.assertEqual(face.facial_transformation_matrixes[0][1, 0], 1)
            self.assertEqual(expression_scores(face, "test"), {
                "source": "test", "smileLeft": .4, "smileRight": .1, "cheekLeft": .3,
                "cheekRight": .6, "blinkLeft": 0, "blinkRight": .5})

    def test_reject_mismatched_or_corrupt_packets(self):
        data = packet()
        for invalid in (b"", data[:-1], data + b"x", packet(task=1), packet(stamp=1),
                        packet(count=477), data[:-4] + struct.pack("<f", float("nan"))):
            with self.assertRaises(RuntimeError):
                unpack_face(invalid, 4, 0)

    def test_monitor_skips_unsupported_counters(self):
        result = subprocess.CompletedProcess([], 0, "0, Test GPU, 71, [N/A], 321, 1024\n")
        with patch("load_monitor.subprocess.run", return_value=result):
            self.assertEqual(sample_nvidia("test"), [
                dict(index="0", name="Test GPU", gpuPct=71, usedMiB=321, totalMiB=1024)])
        self.assertIsNone(summary([]))
        self.assertEqual(summary([25, 75]), {"samples": 2, "mean": 50, "peak": 75})


if __name__ == "__main__":
    unittest.main()
