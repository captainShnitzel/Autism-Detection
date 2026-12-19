import unittest
from expression_profile import PROFILE_VERSION, retry_views, review_samples

class ProfileEvidence(unittest.TestCase):
    def test_retry_only_when_views_are_insufficient_or_show_mouth_motion(self):
        quiet = [0, .04, .42, .1, .1]
        self.assertTrue(retry_views([]))
        self.assertTrue(retry_views([quiet, [45, .04, .42, .8, .1]]))
        self.assertFalse(retry_views([quiet, [45, .04, .42, .1, .1]]))
        self.assertTrue(retry_views([quiet, [45, .24, .42, .1, .1]]))
        self.assertEqual(review_samples([], 100)["version"], PROFILE_VERSION)

    def test_three_instants_and_two_angles(self):
        evidence = [[0,.35,.55,.1,.1]]
        rows = [(i*100,evidence) for i in range(4)]
        self.assertFalse(review_samples(rows,400)["candidates"])
        rows[1]=(100,[[45,.4,.55,.1,.1]])
        self.assertEqual(review_samples(rows,400)["candidates"][0]["endMs"],400)
        rows[2]=(200,[])
        self.assertFalse(review_samples(rows,400)["candidates"])
        self.assertEqual(review_samples(rows,400)["validMs"],300)
    def test_blink_or_open_jaw_cannot_supply_a_candidate(self):
        for blink,jaw in [(.8,.1),(.1,.8)]:
            rows=[(i*100,[[a,.6,.8,blink,jaw] for a in (0,45)]) for i in range(6)]
            self.assertEqual(review_samples(rows,600)["validMs"],0)
