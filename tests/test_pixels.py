import gzip
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from pixel_tracking import ObjectTrack, PixelTracker, dark_center
from tools.eye_ablation import replay, run


class PixelTests(unittest.TestCase):
    def test_shift_and_low_contrast(self):
        rgb = np.full((100, 100, 3), 185, dtype=np.uint8)
        eye = np.array([[30, 50], [70, 50], [50, 42], [50, 58]])
        self.assertIsNone(dark_center(rgb, eye))
        rgb[49:56, 51:60] = 20
        center = dark_center(rgb, eye)
        self.assertGreater(center["x"], 0.08)
        self.assertGreater(center["y"], 0.03)
        self.assertIsNone(dark_center(rgb, eye[[0, 1, 2, 2]]))

    def test_preprocessing_is_local_and_opt_in(self):
        rgb = np.full((100, 100, 3), 185, dtype=np.uint8)
        eye = np.array([[30, 50], [70, 50], [50, 42], [50, 58]])
        rgb[49:56, 51:60] = 20
        original = rgb.copy()

        def flatten(patch):
            self.assertEqual(patch.shape, (48, 48))
            patch.fill(0)
            return patch

        self.assertIsNone(dark_center(rgb, eye, preprocess=flatten))
        np.testing.assert_array_equal(original, rgb)
        self.assertIsNotNone(dark_center(rgb, eye))

    def test_object_requires_continuity(self):
        tracker = ObjectTrack()
        rgb = np.zeros((240, 240, 3), dtype=np.uint8)
        rgb[160:190, 100:130, 1] = 255
        def detect(t):
            return tracker.observe(rgb, np.array([120, 80]), 35, t)
        self.assertIsNone(detect(0))
        self.assertIsNone(detect(100))
        self.assertGreater(detect(200)[1], 0.6)
        self.assertIsNone(detect(500))


class EyeAblationTests(unittest.TestCase):
    def setUp(self):
        self.rgb = np.full((128, 256, 3), 190, dtype=np.uint8)
        indices = [33, 133, 159, 145, 362, 263, 386, 374]
        sample = [33]
        for x in (64, 192):
            self.rgb[61:68, x+2:x+9] = 20
            sample.extend([(x-16)/256, .5, (x+16)/256, .5, x/256, 58/128, x/256, 70/128])
        pixels = PixelTracker(indices).measure(self.rgb, sample)
        self.assertIsNotNone(pixels["left"])
        self.track = dict(samples=[[0], sample], indices=indices, gaze=[[0], [33, 0, 0]],
                          observations=[dict(timestamp_ms=0, pixels={}),
                                        dict(timestamp_ms=33, pixels=pixels)])
        mock = patch("tools.eye_ablation.av.open")
        self.addCleanup(mock.stop)
        self.stream = mock.start().return_value.__enter__.return_value
        self.stream.start_time = 0
        self.frames(0, 33)

    def frames(self, *times):
        self.stream.decode.return_value = [
            SimpleNamespace(time=t/1000, rotation=0, to_ndarray=lambda **_: self.rgb)
            for t in times
        ]

    def test_track_rows_must_be_aligned_and_strictly_increasing(self):
        for field in ("gaze", "samples", "observations"):
            with self.subTest(field=field):
                track = {**self.track, field: list(reversed(self.track[field]))}
                with self.assertRaisesRegex(ValueError, "misaligned"):
                    replay("clip", track)
        duplicate = {key: [v[0], v[0]] if key != "indices" else v for key, v in self.track.items()}
        with self.assertRaisesRegex(ValueError, "misaligned"):
            replay("clip", duplicate)

    def test_truncated_shifted_and_extra_video_frames_are_rejected(self):
        for times in [(0,), (0, 34), (0, 33, 66)]:
            with self.subTest(times=times):
                self.frames(*times)
                with self.assertRaises(ValueError):
                    replay("clip", self.track)

    def test_mismatched_pixels_fail_before_creating_output(self):
        self.rgb.fill(190)
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp)/"track.gz", Path(tmp)/"private"
            with gzip.open(source, "xt") as f:
                json.dump(self.track, f)
            with self.assertRaisesRegex(ValueError, "Baseline mismatch"):
                run("clip", source, output)
            self.assertFalse(output.exists())

    def test_variants_preserve_missing_frames_and_do_not_overwrite(self):
        self.frames(0, 0, 33)
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp)/"track.gz", Path(tmp)/"private"
            with gzip.open(source, "xt") as f:
                json.dump(self.track, f)
            original = source.read_bytes()
            run("clip", source, output)
            self.assertEqual(source.read_bytes(), original)
            for name in ("bilateral", "clahe", "both"):
                with gzip.open(output / (name + ".json.gz")) as f:
                    derived = json.load(f)
                self.assertIsNotNone(derived["observations"][1]["pixels"]["right"])
                derived["observations"][1]["pixels"] = self.track["observations"][1]["pixels"]
                self.assertEqual(derived, self.track)
            with self.assertRaises(FileExistsError):
                run("clip", source, output)
