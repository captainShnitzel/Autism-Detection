"""No recording or workbook needed."""
import unittest

import numpy as np

from tools.profile_review import analyze, detail, rank_windows, similarity


class ProfileReviewTests(unittest.TestCase):
    def test_matches_translations_like_direct_correlation(self):
        rng = np.random.default_rng(1001)
        images = rng.normal(128, 20, (3, 28, 26)).astype('f')
        templates = detail(images[:2])[:, 4:15, 8:18]
        scores = np.vstack(list(similarity(images, templates)))
        for j, frame in enumerate(detail(images)):
            tiles = np.lib.stride_tricks.sliding_window_view(frame, (11, 10))
            tiles = tiles - tiles.mean(axis=(-2, -1), keepdims=True)
            tiles /= np.linalg.norm(tiles, axis=(-2,-1), keepdims=True)
            for k, patch in enumerate(templates):
                unit = (patch - patch.mean()) / np.linalg.norm(patch - patch.mean())
                expected = (tiles * unit).sum(axis=(-2, -1)).max()
                self.assertAlmostEqual(expected, scores[j,k], places=5)

    def test_analysis_excludes_calibration_and_finds_moved_example(self):
        rng = np.random.default_rng(2026)
        t = np.arange(150)/30
        base = rng.normal(105, 20, (36, 40)).astype('f')
        pattern = rng.normal(130, 20, (36, 40)).astype('f')
        frames = np.tile(base, (len(t),1,1))
        frames[15:36] = pattern
        frames[90:113] = np.roll(pattern, (2, 3), axis=(0, 1))
        result = analyze(t, frames, (11, 10, 16, 14), (0,2), (.5,1.2), 2.5)
        self.assertEqual(len(result), 1)
        self.assertEqual((result[0]["start_s"],result[0]["end_s"]), (3,3.767))

    def test_gaps_split_candidates_and_noise_is_ignored(self):
        t = np.r_[np.arange(15)/30, .75+np.arange(15)/30]
        result = rank_windows(t, np.full(len(t),.75), np.zeros_like(t), 0)
        self.assertEqual(len(result), 2)
        self.assertLessEqual(result[0]["end_s"], result[1]["start_s"])
        positive = np.zeros_like(t)
        positive[7:10] = .99
        self.assertEqual(rank_windows(t, positive, np.zeros_like(t), 0), [])

    def test_invalid_calibration_and_missing_contrast_fail(self):
        t = np.arange(150)/30
        frames = np.zeros((len(t), 36,40),dtype='f')
        for example in ((2,3), (0,2), (.01,.02), (.3,1)):
            with self.subTest(example=example), self.assertRaises(ValueError):
                analyze(t, frames, (11, 10, 16, 14), (0,2), example, 2.5)


if __name__=="__main__":
    unittest.main()
