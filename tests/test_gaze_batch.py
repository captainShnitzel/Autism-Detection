from unittest import TestCase, mock
import os

from gaze_batches import Batches


class Network:
    device = "cuda"
    def transform(self, image):
        return image*2

    def predict_many(self, rows):
        if len(rows)>2:
            raise MemoryError()
        return [x+h for x,h in rows]


class GazeBatchTests(TestCase):
    @mock.patch.dict(os.environ, GAZE_BATCH="4", GAZE_BUFFER_MIB="512")
    def test_shrink_and_flush_tail_in_order(self):
        b = Batches(Network())
        rows = [{"target":None} for _ in range(8)]
        for i,row in enumerate(rows):
            if i!=3:
                b.add(row, i, 1)
        b.flush()
        self.assertEqual([row["target"] for row in rows], [1,3,5,None,9,11,13,15])
        self.assertEqual((b.stats["batches"], b.stats["reductions"]), (4,1))

    def test_no_batching_on_cpu(self):
        model = Network()
        model.device = "cpu"
        b = Batches(model)
        row = {}
        b.add(row, 5, 1)
        self.assertEqual(row["target"],11)
