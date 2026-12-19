from unittest import TestCase, mock
from pathlib import Path
from tempfile import TemporaryDirectory
import os
import av
from video_export import encode_video, display_size
from frame_store import FramePool, descriptor, completed_blocks
from export_codec import choose_codec
from test_video_export import recording, packets, square, TIMES


class ExportCodec(TestCase):
    def test_nvenc_needs_real_probe(self):
        with mock.patch.dict(os.environ, GAZE_NVENC="1", GAZE_DEVICE="auto"):
            with mock.patch("export_codec.probe",side_effect=OSError("driver")):
                stats = {}
                self.assertEqual(choose_codec(None,None,stats),"libx264")
                self.assertEqual(stats,dict(nvencFallback="OSError"))
            with mock.patch("export_codec.probe"):
                self.assertEqual(choose_codec(None,None,{}),"h264_nvenc")

    @mock.patch.dict(os.environ,GAZE_DEVICE="cpu")
    def test_reuse_rgb_aac_and_vfr(self):
        with TemporaryDirectory() as tmp:
            src = Path(tmp)/"input.mp4"
            dst = Path(tmp)/"output.mp4"
            recording(src, audio="aac", rotation=-90)
            size = display_size(src)
            pool = FramePool()
            report = {}
            try:
                with pool.use(src), pool.use(src, existing_only=True):
                    self.assertTrue(completed_blocks(descriptor()))
                    with mock.patch("video_export.oriented_pixels", side_effect=AssertionError("redecoded")):
                        overlays = iter([[ms,square()+[0] if i==0 else [12,16,0]]
                                         for i,ms in enumerate(TIMES)])
                        encode_video(src,dst,size,overlays,report)
            finally:
                pool.close()
            self.assertEqual(report,{"encoder":"libx264","reusedFrames":True})
            self.assertEqual(packets(src), packets(dst))
            with av.open(str(dst)) as video:
                frames = list(video.decode(video=0))
            self.assertEqual([round(f.time*1000) for f in frames],TIMES)
            self.assertTrue(all(f.width==64 and f.height==96 for f in frames))
