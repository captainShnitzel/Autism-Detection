"""Gather only independent, eligible gaze targets. Tracking remains sequential."""
from time import perf_counter
from frame_store import setting


class Batches:
    def __init__(self, model):
        self.model = model
        self.pending = []
        budget = setting("GAZE_BUFFER_MIB", 256)
        self.size = (max(1, min(8, budget // 128, setting("GAZE_BATCH", 8)))
                     if model.device == "cuda" else 1)
        self.stats = dict(requested=self.size, batches=0, targets=0, maxBatch=0,
                          reductions=0, seconds=0.0)

    def add(self, row, rgb, head):
        # Store a small transformed CPU tensor, never retain full-resolution frames.
        self.pending.append((row, self.model.transform(rgb), head))
        if len(self.pending) >= self.size:
            self.flush()

    def flush(self):
        while self.pending:
            chunk = self.pending[:self.size]
            start = perf_counter()
            try:
                outputs = self.model.predict_many([(x, head) for _,x,head in chunk])
            except MemoryError:
                if len(chunk) == 1:
                    raise
                self.size = max(1, len(chunk)//2)
                self.stats["reductions"] += 1
                continue
            finally:
                self.stats["seconds"] += perf_counter() - start
            if len(outputs) != len(chunk):
                raise ValueError("Incomplete gaze batch")
            for (row,_,_), output in zip(chunk, outputs):
                row["target"] = output
            del self.pending[:len(chunk)]
            self.stats["batches"] += 1
            self.stats["targets"] += len(chunk)
            self.stats["maxBatch"] = max(self.stats["maxBatch"], len(chunk))
