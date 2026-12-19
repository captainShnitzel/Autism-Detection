import json
import struct
from unittest import TestCase, mock
import numpy as np
from gpu_backend import WebTask


class PoseTransport(TestCase):
    def setUp(self):
        self.conn = mock.Mock()
        self.face, self.pose = WebTask(self.conn, 0), WebTask(self.conn, 1)
        self.face.pose_on_miss = self.pose
        self.image = np.zeros((4, 6, 4), np.uint8)
        self.conn.recv.return_value = json.dumps(dict(count=0, points=[], ms=5, time=123,
            pose=dict(world=[], poses=[[[1,2,.75]]], ms=2)))

    def test_miss_one_round_trip(self):
        self.assertFalse(self.face.detect_for_video(self.image, 123).face_landmarks)
        reply = self.pose.detect_for_video(self.image, 123)
        self.assertEqual(reply.pose_landmarks[0][0].visibility, .75)
        self.assertEqual(struct.unpack("<4I", self.conn.send.call_args.args[0][0]), (11,6,4,123))
        self.assertEqual((self.conn.send.call_count, self.conn.recv.call_count), (1,1))
        self.assertEqual((self.pose.calls, self.pose.exchanges, self.pose.web_ms), (1,0,2))

    def test_reject_stale_pose(self):
        with self.assertRaises(RuntimeError):
            self.face.detect_for_video(self.image, 122)
        self.face.detect_for_video(self.image, 123)
        with self.assertRaises(RuntimeError):
            self.pose.detect_for_video(self.image, 124)
