from types import SimpleNamespace
from unittest import TestCase, mock
from frame_pipeline import cadence, decoded, thread_budget


class Scheduling(TestCase):
    def test_sampling_keeps_count_and_grace_and_never_converts_skipped_pixels(self):
        stamps = [0, 38, 198, 199, 200, 399, 600, 1130, 1199]
        source = SimpleNamespace(decode=lambda video: (SimpleNamespace(time=i/1000) for i in stamps))
        with mock.patch("frame_pipeline.oriented_pixels", return_value=1) as pixels:
            rows = list(decoded(source, 0, False, cadence(200, grace=1)))
        self.assertEqual([t for t,_ in rows], stamps)
        self.assertEqual([t for t,p in rows if p], [0,199,399,600,1130,1199])
        self.assertEqual(pixels.call_count, 6)

    def test_relative_and_fixed_clocks(self):
        times = [0, 398, 432, 799, 801, 840, 1200]
        self.assertEqual(list(filter(cadence(400, relative=True), times)), [0,432,840])
        self.assertEqual(list(filter(cadence(400), times)), [0,432,801,1200])

    def test_decoder_thread_cap(self):
        with mock.patch.dict("os.environ", GAZE_THREADS="2"):
            self.assertEqual(thread_budget(4), 2)
            self.assertEqual(thread_budget(1), 1)
