"""Exercise the independent eye stream and control replay on the same observations."""
import unittest
from unittest.mock import patch

import numpy as np

from calibrated import run_model
from eye_fit import EYES, SIDES


def synthetic_frame(time, shift=0.):
    # Parallel optical axes for a neutral head, looking up with positive shift.
    xyz = np.zeros((478, 3))
    o = {"timestamp_ms": time, "passes": "both", "eyes": {"eyes_used": 2}}
    rec = dict(obs=o, time=time, xyz=xyz, view=np.eye(3), pose=np.eye(3),
               span=180., widths={}, error=.012)
    for k, (a, b, _, _, i), center in zip(SIDES, EYES, (-60., 60.)):
        xyz[a, 0], xyz[b, 0] = center - 30, center + 30
        xyz[i:i+5, :2] = [center, shift]
        rec["widths"][i] = 60.
        rec[k] = {"visible": .8}
        o[k] = {"status": "ok", "opening": .3, "center_error": .01}
    return rec


def estimate(frames, rows):
    template = np.zeros((478, 3))
    template[33, 0], template[263, 0] = -.5, .5
    params = np.tile([0., 0., -.46, .46, .24, 0., 0.], (2, 1))
    with patch("calibrated.records_for", return_value=frames), \
         patch("calibrated.fit_eyes", return_value=(params, 80)):
        return run_model([f["obs"] for f in frames], rows, {"template": template},
                         [None]*len(frames), (640, 480), perspective=False)


class CandidateTests(unittest.TestCase):
    def test_measures_when_legacy_direction_absent_without_changing_raw_track(self):
        f = synthetic_frame(0, -5.)
        o = f["obs"]
        o.update(passes="missing", eyes=None, reason="eyes_disagree")
        rows = [[0]]
        counts = estimate([f], rows)
        self.assertEqual(rows, [[0]])
        self.assertIsNone(o["eyes"])
        self.assertNotIn("gaze", o["fitted"])
        candidate = o["fitted"]["candidate"]
        self.assertAlmostEqual(candidate["gaze"][1], np.degrees(np.arcsin(-5/(.46*60))), places=3)
        self.assertAlmostEqual(candidate["spread"], 0)
        self.assertGreater(candidate["sigma"], 0)
        self.assertEqual(counts["calibratedPairs"], 0)
        self.assertEqual(counts["independentPairs"], 1)
        self.assertEqual(counts["independentOnly"], 1)
        self.assertEqual(counts["independentRecovered"], 1)

    def test_invalid_measurements_and_tracking_conflict_cannot_supply_a_direction(self):
        frames = [synthetic_frame(i * 33) for i in range(9)]
        frames[0]["obs"]["passes"] = "conflict"
        frames[1]["obs"]["passes"] = "head_conflict"
        frames[2]["obs"]["left"]["status"] = "narrow"
        frames[3]["obs"]["right"] = None
        frames[4]["left"]["visible"] = .1
        frames[5]["xyz"][468:473, 0] = np.nan
        frames[6]["xyz"][468:473, 1] = 12  # opposite-eye discrepancy
        frames[7]["obs"]["right"]["opening"] = .12
        frames[7]["right"]["visible"] = .25
        frames[8]["error"] = .08
        counts = estimate(frames, [[f["time"], 0, 0] for f in frames])
        self.assertEqual(counts["independentPairs"], 0)
        for f in frames:
            self.assertNotIn("candidate", f["obs"]["fitted"])

    def test_filters_reset_independently(self):
        frames = [synthetic_frame(i * 33, i) for i in range(4)]
        frames[0]["obs"]["eyes"] = None
        frames[2]["error"] = .08  # the candidate rejects this pose
        counts = estimate(frames, [[0], [33, 0, 0], [66, 0, 0], [99, 0, 0]])
        models = [f["obs"]["fitted"] for f in frames]
        self.assertEqual(counts["calibratedPairs"], 3)
        self.assertEqual(counts["independentPairs"], 3)
        self.assertIsNone(models[1]["leftSpeed"])
        self.assertIsNotNone(models[1]["candidate"]["leftSpeed"])
        self.assertIsNotNone(models[3]["leftSpeed"])
        self.assertIsNone(models[3]["candidate"]["leftSpeed"])
