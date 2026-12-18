import unittest
from expression_profile import review_samples

class ProfileEvidence(unittest.TestCase):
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
