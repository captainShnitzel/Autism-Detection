"""Synthetic checks for automatic role assignment, retry isolation and local motion."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

import arm_selection as roles
from expression_profile import choose_view, review_samples, separated
from infant_focus import HeadWindow, companion, contrast_filter
from profile_sweep import confirmed, proposal
from research_worker import reusable
from scene_pass import focused_actions


class InfantFocusTests(unittest.TestCase):
    head = [0.5, 0.5, 0.9, 0.9]
    body = [0.1, 0.45, 0.95, 0.95]
    quiet = [0, 0.05, 0.04, 0.01, 0.03]

    def test_shared_assignment_including_no_selection(self):
        for answer in (None, (self.body, self.head)):
            with (
                tempfile.TemporaryDirectory() as tmp,
                patch(
                    "frame_store.descriptor", return_value=Path(tmp) / "frames.jsonl"
                ),
                patch.object(roles, "scout", return_value=answer) as find,
            ):
                for i in range(3):
                    area = roles.automatic_regions("clip", "pose")
                    self.assertEqual(list(area or []), list(answer or []))
                find.assert_called_once()
                self.assertFalse((Path(tmp) / "subject.pending").exists())

    def test_role_boxes_and_pixel_mask_are_in_original_coordinates(self):
        self.assertEqual(companion(self.body, self.head), (0.0, 0.0, 0.5, 1.0))
        self.assertEqual(
            companion(self.body, [0.1, 0.5, 0.3, 0.7]), (0.3, 0.0, 1.0, 1.0)
        )
        rgb = np.full((10, 10, 4), 32, np.uint8)
        self.assertIs(roles.isolate(rgb, None), rgb)
        view = roles.isolate(rgb, self.head)
        self.assertEqual(view.shape, rgb.shape)
        self.assertTrue(np.all(view[:5, :, :3] == 0))
        self.assertTrue(np.all(view[5:9, 5:9] == 32))
        self.assertTrue(np.all(rgb == 32))

    def test_contrast_filter_does_not_edit_shared_frame(self):
        raw = np.full((48, 64, 3), 102, np.uint8)
        result = contrast_filter()(raw[:, :40])
        self.assertEqual(result.shape, (48, 40, 3))
        self.assertTrue(np.all(raw == 102))

    def test_window_decays_rejects_jump_and_forgets_loss(self):
        track = HeadWindow(self.head)

        def update(t, faces):
            return track.update(t, (100, 100), faces)

        self.assertIsNone(update(0, [(12, 20, 24)]))
        self.assertEqual(update(100, [(70, 70, 20)]), (70, 70, 32))
        x, y, span = update(200, [(75, 70, 20), (11, 22, 21)])
        self.assertTrue(70 < x < 75 and y == 70 and span == 32)
        self.assertIsNotNone(update(600, []))
        self.assertIsNone(update(701, []))

    def test_stop_on_reading_or_conflict(self):
        for value in ([self.quiet], None):
            observe = Mock(return_value=(value, []))
            result, _ = choose_view(
                0, (100, 100), self.head, HeadWindow(self.head), observe
            )
            self.assertEqual(result, value or [])
            observe.assert_called_once()

    def test_retries_do_not_inflate_coverage(self):
        observe = Mock(side_effect=[([], []), ([], []), ([self.quiet], [])])
        data, stage = choose_view(
            0, (100, 100), self.head, HeadWindow(self.head), observe
        )
        self.assertEqual(stage, "originalContrast")
        review = review_samples([(0, data, stage), (400, [])], 500)
        self.assertEqual(review["validMs"], 135)
        self.assertEqual(review["byViewMs"], {stage: 135})
        self.assertEqual(review["candidates"], [])

    def test_overlapping_mesh_fits_are_skipped_but_a_second_subject_vetoes_frame(self):
        from types import SimpleNamespace as Point

        def face(x):
            return [Point(x=x, y=0.1), Point(x=x + 0.2, y=0.3)]

        self.assertFalse(separated([face(0.1), face(0.12)]))
        self.assertTrue(separated([face(0.1), face(0.6)]))

    def test_enhanced_retry_never_overwrites_first_or_changes_subject(self):
        image = np.zeros((100, 100, 3), np.uint8)
        face = {"face": [0.55, 0.55, 0.7, 0.7]}
        for second, first_score, ok, enhanced in (
            (None, {"au12": 0.1}, True, False),
            (face, None, True, True),
            ({"face": [0.75, 0.75, 0.85, 0.85]}, None, False, False),
            ({"face": [0.1, 0.1, 0.3, 0.3]}, None, False, False),
        ):
            finder = Mock(ambiguous=False)
            finder.find.side_effect = [face, second]
            actions = Mock()
            actions.predict.side_effect = [first_score, {"au12": 0.8}]
            result = focused_actions(
                0, image, self.head, finder, actions, None, (lambda x: x + 1, None)
            )
            self.assertEqual(result[3], enhanced)
            self.assertEqual(bool(result[1]), ok)
            if first_score:
                self.assertEqual(finder.find.call_count, 1)
                self.assertEqual(result[1], first_score)
            self.assertFalse(image.any())

    def test_reject_stale_or_uncropped_actions(self):
        summary = {"processed": 2, "infantFocus": {"head": self.head}}
        saved = dict(
            backend="pyafar",
            frames=2,
            stepMs=200,
            durationMs=300,
            mode="camera",
            samples=[{"time": 0}],
        )
        self.assertFalse(reusable(saved, summary))
        saved.update(autoFocus=True, infantRegion=self.head)
        self.assertTrue(reusable(saved, summary))
        self.assertFalse(reusable(saved, {"processed": 2}))

    def test_no_direction_no_proposal(self):
        times = list(range(0, 400, 40))
        ends = {t: t + 40 for t in times}
        cues = {t: (19.0, 60, 55, None) for t in times}
        args = times, ends, (0, [100, 80], 45, -1), cues
        self.assertIsNone(proposal(*args, lambda t: None))
        self.assertIsNone(proposal(*args, lambda t: (160, 10)))
        self.assertIsNotNone(proposal(*args, lambda t: (10, 10)))

    def test_sweep_requires_two_strokes_and_continuous_images(self):
        import cv2

        rng = np.random.default_rng(548)
        texture = rng.integers(0, 255, (180, 200), dtype=np.uint8)

        def run(lift, retreat, gap=False, side=-1, pan=False):
            frames = {}
            for i in range(-8, 9):
                if gap and 0 < i < 5:
                    continue
                warp = np.float32(
                    [[1, 0, -side * max(i, 0) * retreat], [0, 1, -min(i, 0) * lift]]
                )
                frames[400 + 40 * i] = cv2.warpAffine(texture, warp, (200, 180))
                if not pan:
                    bg = frames[400 + 40 * i]
                    bg[:48] = texture[:48]
                    bg[-36:] = texture[-36:]
                    bg[:, :35] = texture[:, :35]
                    bg[:, -35:] = texture[:, -35:]
            return confirmed(
                frames,
                400,
                np.array([100, 115]),
                np.array([100 + 50 * side, 75]),
                60,
                side,
            )

        self.assertFalse(run(2, 3, pan=True))
        self.assertFalse(run(0, 0))
        self.assertFalse(run(2, 0))
        self.assertFalse(run(0, 3))
        self.assertFalse(run(2, 3, gap=True))
        self.assertTrue(run(2, 3))
        self.assertTrue(run(2, 3, side=1))
