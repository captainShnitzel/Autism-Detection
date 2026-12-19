from contextlib import closing
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import av
import numpy as np
from frame_pipeline import converted
from frame_store import FramePool, Session, child_env, descriptor, cached_frames
from second_pass import reverse_frames


def clip(path, count=31):
    with av.open(str(path), "w") as writer:
        stream = writer.add_stream("libx264", rate=25)
        stream.cctx.width, stream.cctx.height = 96, 64
        stream.cctx.pix_fmt = "yuv420p"
        stream.set_display_rotation(-90)
        for i in range(count):
            f = av.VideoFrame.from_ndarray(np.full((64,96,3),i*5,np.uint8), format="rgb24")
            f.pts = i
            writer.mux(stream.encode(f))
        writer.mux(stream.encode())


def read(path, gpu=False):
    with av.open(str(path)) as c:
        return list(converted(c, (c.start_time or 0)/av.time_base,gpu))


class FrameTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)/"rotated.mp4"
        clip(self.path)
        self.pool = FramePool()
        self.addCleanup(self.pool.close)

    def test_live_readers_and_reverse(self):
        expected = read(self.path)
        rgba = read(self.path, True)
        with self.pool.use(self.path) as s, self.pool.use(self.path) as other:
            self.assertIs(s,other)
            result = read(self.path)
            self.assertEqual(s.stats["passes"],1)
            self.assertEqual(s.stats["cached"],31)
            self.assertEqual([t for t,_ in result],[t for t,_ in expected])
            self.assertFalse(result[0][1].flags.writeable)
            for (_,x),(_,y) in zip(result,expected):
                np.testing.assert_array_equal(x,y)
            for i,x in reverse_frames(self.path,expected,True):
                np.testing.assert_array_equal(x,rgba[i][1])
            code = ("from frame_store import cached_frames,descriptor; "
                    "rows=list(cached_frames(descriptor(),False,lambda:None)); "
                    "assert len(rows)==31 and rows[0][1].shape==(96,64,3)")
            subprocess.run([sys.executable,"-c",code],env={**os.environ,**child_env()},check=True)
            self.assertNotIn(self.path.name,descriptor().read_text())
            del result
        self.assertFalse(child_env())
        self.pool.close()
        self.assertFalse(s.index.exists())

    def test_fallback_after_partial(self):
        expected = read(self.path)
        with closing(Session(self.path,limit=96*64*3*24)) as s:
            rows = list(cached_frames(s.index,False,lambda:iter(expected)))
            self.assertEqual([t for t,_ in expected],[t for t,_ in rows])
            self.assertEqual(s.stats["cached"],24)
            self.assertEqual(s.stats["state"],"fallback")

    def test_disabled(self):
        with patch.dict(os.environ,GAZE_FRAME_CACHE="0"), self.pool.use(self.path) as s:
            self.assertIsNone(s)
            self.assertEqual(len(read(self.path)),31)

    def test_disk_eviction_and_no_space(self):
        with patch.dict(os.environ, GAZE_RAM_MIB="0", GAZE_DISK_MIB="2"):
            with self.pool.use(self.path) as session:
                self.assertEqual(len(read(self.path)),31)
                self.assertGreater(session.stats["diskBytes"],0)
                self.assertEqual(session.stats["ramBytes"],0)
                self.pool._expire(session)
                self.assertTrue(session.index.exists())
            self.pool._expire(session)
            self.assertFalse(session.index.exists())
        with patch.dict(os.environ, GAZE_RAM_MIB="0", GAZE_DISK_MIB="0"):
            with self.pool.use(self.path) as session:
                self.assertEqual(len(read(self.path)),31)
                self.assertEqual(session.stats["state"],"fallback")
                self.assertEqual(session.stats["decoded"],0)
