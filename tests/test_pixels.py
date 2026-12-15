import unittest

import numpy as np

from pixel_tracking import ObjectTrack, dark_center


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
