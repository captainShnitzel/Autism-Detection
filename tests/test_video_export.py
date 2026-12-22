"""Exercise local export with generated recordings and a simulated native destination."""
import base64
from fractions import Fraction
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import av
import cv2
import numpy as np

from app import select_video
from projects import ProjectError, file_identity
from video_export import VideoExports, composite


TIMES = [0, 40, 120, 160, 200]


def recording(path, audio=None, rotation=0):
    with av.open(str(path), "w") as out:
        video = out.add_stream("libx264", rate=25, options={"bf": "0"})
        video.cctx.width, video.cctx.height, video.cctx.pix_fmt = 96, 64, "yuv420p"
        video.cctx.time_base = Fraction(1, 1000)
        video.set_display_rotation(rotation)
        if audio:
            sound = out.add_stream(audio, rate=48000, layout="mono")
        for ms in TIMES:
            frame = av.VideoFrame.from_ndarray(np.zeros((64, 96, 3), np.uint8), format="bgr24")
            frame.pts, frame.time_base = ms, Fraction(1, 1000)
            out.mux(video.encode(frame))
        out.mux(video.encode())
        if audio:
            wave = np.sin(.04 * np.arange(11520)).astype("float32")[None, :]
            frame = av.AudioFrame.from_ndarray(wave, format="fltp", layout="mono")
            frame.sample_rate, frame.pts, frame.time_base = 48000, 0, Fraction(1, 48000)
            out.mux(sound.encode(frame))
            out.mux(sound.encode())


def square(alpha=255):
    rgba = np.full((20, 24, 4), (0, 0, 255, alpha), np.uint8)
    return [12, 16, base64.b64encode(cv2.imencode(".png", rgba)[1]).decode("ascii")]


def packets(path):
    with av.open(str(path)) as src:
        return [(p.pts, bytes(p)) for p in src.demux(audio=0) if p.size]


class ExportTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.source = Path(directory.name) / "example.mp4"
        self.target = Path(directory.name) / "סרטון overlay.mp4"
        self.picker = Mock(return_value=str(self.target))
        self.analysis = Mock()
        self.analysis.status.return_value = {"phase": "ready", "summary": {"processed": len(TIMES)}}
        self.analysis.projects.video.side_effect = lambda _: (
            self.source, self.source.stat().st_size, file_identity(self.source))
        self.exports = VideoExports(self.analysis, self.picker)

    def start(self):
        return self.exports.handle("test", {})

    def test_review_requires_same_recording_before_picker(self):
        with self.assertRaisesRegex(ProjectError, "different recording"):
            self.exports.handle("test", {"comparison": "wrong"})
        self.picker.assert_not_called()

    def test_review_keeps_audio_timestamps_upright_picture_and_last_panel(self):
        recording(self.source, audio="aac", rotation=-90)
        start = self.exports.handle("test", {"comparison": "test"})
        self.picker.assert_called_once_with(self.source, "test")
        self.assertEqual(start["layout"], dict(width=1920, height=1080, videoWidth=720, videoHeight=1080))
        self.assertEqual(start["patchCache"], 0)
        rows = [[ms] for ms in TIMES]
        rows[0].append([900, 20, square()[2]])
        self.exports.handle("test", {"token": start["token"], "frames": rows})
        self.assertEqual(packets(self.source), packets(self.target))
        with av.open(str(self.target)) as out:
            frames = list(out.decode(video=0))
            self.assertEqual([round(f.time * 1000) for f in frames], TIMES)
            for frame in frames:
                self.assertEqual((frame.width, frame.height, frame.rotation), (1920, 1080, 0))
                pixels = frame.to_ndarray(format="bgr24")
                self.assertGreater(pixels[28, 908, 2], 220)
                self.assertLess(pixels[28, 708, 2], 20)

    def test_oriented_vfr_overlay_and_original_aac_packets(self):
        recording(self.source, audio="aac", rotation=-90)
        identity = file_identity(self.source)
        start = self.start()
        self.assertEqual(start["size"], (64, 96))
        self.picker.assert_called_once_with(self.source)
        frames = [[ms, square()] for ms in TIMES]
        for group in (frames[:2], frames[2:]):
            response = self.exports.handle("test", {"token": start["token"], "frames": group})
        self.assertEqual(response, {"saved": self.target.name})
        self.assertEqual(file_identity(self.source), identity)
        self.assertEqual(packets(self.target), packets(self.source))
        with av.open(str(self.target)) as out:
            self.assertEqual(out.streams.video[0].cctx.name, "h264")
            frames = list(out.decode(video=0))
            self.assertEqual([round(f.time * 1000) for f in frames], TIMES)
            for frame in frames:
                self.assertEqual((frame.width, frame.height, frame.rotation), (64, 96, 0))
                pixels = frame.to_ndarray(format="bgr24")
                self.assertGreater(pixels[25, 21, 2], 220)
                self.assertLess(pixels[50, 21, 2], 20)

    def test_silent_and_pcm_sources(self):
        for audio in (None, "pcm_s16le"):
            self.source = self.source.with_suffix(".mov")
            recording(self.source, audio)
            start = self.start()
            self.exports.handle("test", {"token": start["token"], "frames": [[ms, square()] for ms in TIMES]})
            with av.open(str(self.target)) as out:
                self.assertEqual(len(out.streams.audio), int(bool(audio)))
                if audio:
                    self.assertEqual(out.streams.audio[0].cctx.name, "aac")
                    self.assertGreater(sum(f.samples for f in out.decode(audio=0)), 10000)

    def test_cancel_and_bad_time_preserve_previous_file(self):
        recording(self.source)
        self.target.write_bytes(b"previous export")
        token = self.start()["token"]
        with self.assertRaises(ProjectError):
            self.exports.handle("test", {"token": "invalid", "cancel": True})
        self.exports.handle("test", {"token": token, "frames": [[0, square()]]})
        self.exports.handle("test", {"token": token, "cancel": True})
        self.assertEqual(self.target.read_bytes(), b"previous export")
        token = self.start()["token"]
        with self.assertRaisesRegex(ProjectError, "timing"):
            self.exports.handle("test", {"token": token, "frames": [[ms + 1, square()] for ms in TIMES]})
        self.assertEqual(self.target.read_bytes(), b"previous export")
        self.assertEqual(set(self.target.parent.iterdir()), {self.source, self.target})

    def test_save_dialog_is_required_and_original_cannot_be_replaced(self):
        recording(self.source)
        with self.assertRaises(ProjectError):
            self.exports.handle("test", {"path": str(self.target)})
        self.picker.assert_not_called()
        self.picker.return_value = ""
        self.assertTrue(self.start()["cancelled"])
        for invalid in (self.source, self.target.with_suffix(".txt")):
            self.picker.return_value = str(invalid)
            with self.assertRaises(ProjectError):
                self.start()
        self.analysis.status.return_value = {"phase": "running"}
        with self.assertRaisesRegex(ProjectError, "analysis"):
            self.start()
        self.assertFalse(self.target.exists())

    def test_alpha_and_bounds(self):
        background = np.full((48, 48, 3), 255, np.uint8)
        composite(background, square(128))
        self.assertEqual(background[20, 20].tolist(), [127, 127, 255])
        with self.assertRaises(ProjectError):
            composite(background, [30, 30, square()[2]])

    @patch("app.subprocess.run")
    def test_picker_returns_unicode_and_handles_failure(self, run):
        run.return_value.returncode = 0
        run.return_value.stdout = str(self.target) + "\r\n"
        self.assertEqual(select_video(self.source), str(self.target))
        self.assertEqual(run.call_args.args[0][-1], str(self.source))
        run.return_value.returncode = 1
        with self.assertRaisesRegex(ProjectError, "Save As"):
            select_video(self.source)
