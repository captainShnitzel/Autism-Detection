from unittest import TestCase, mock
import numpy as np
from video_export import composite
from projects import ProjectError
from test_video_export import square


class OverlayCache(TestCase):
    def test_reuse_with_new_position_and_independent_lifetimes(self):
        cache = {}
        img = np.full((100,130,3),77,np.uint8)
        x,y,png = square(128)
        composite(img, [x,y,png,0], cache)
        ref = img.copy()
        composite(ref, [41,35,png])
        with mock.patch("cv2.imdecode", side_effect=AssertionError("decoded twice")):
            composite(img, [41,35,0], cache)
        np.testing.assert_array_equal(img,ref)
        for bad in ([0,0,1], [0,0,png,0], [1000,0,0], [0,0,png,-1]):
            with self.assertRaises(ProjectError):
                composite(img, bad, cache)
        with self.assertRaises(ProjectError):
            composite(img, [0,0,0], {})
