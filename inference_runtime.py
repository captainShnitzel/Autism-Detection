"""Choose CPU or CUDA at model load. Always retain an explicit CPU route."""
import os
from time import perf_counter
from frame_store import setting


def cuda_enabled():
    return os.getenv("GAZE_DEVICE", "auto").lower() != "cpu" and os.getenv("GAZE_ORT_CUDA", "1") != "0"


class OnnxModel:
    def __init__(self, path, threads=1, runtime=None):
        if runtime is None:
            import onnxruntime as runtime
        self.runtime = runtime
        self.path = str(path)
        self.options = runtime.SessionOptions()
        self.options.intra_op_num_threads = threads
        self.calls = 0
        self.seconds = 0
        self.fallback = None
        available = runtime.get_available_providers()
        if cuda_enabled() and "CUDAExecutionProvider" in available:
            try:
                if hasattr(runtime, "preload_dlls") and os.name == "nt":
                    runtime.preload_dlls()
                # Per-model arena ceiling. Account for five independent sessions.
                limit = max(128, (1024 + setting("GAZE_BUFFER_MIB", 256)) // 5)
                cuda = ("CUDAExecutionProvider", {"device_id": 0, "use_tf32": "0",
                        "gpu_mem_limit": limit << 20, "arena_extend_strategy": "kSameAsRequested"})
                self.load([cuda, "CPUExecutionProvider"])
                if self.provider != "CUDAExecutionProvider":
                    self.fallback = "CUDA not initialized"
                return
            except Exception as exc:
                self.fallback = type(exc).__name__
        self.load(["CPUExecutionProvider"])

    def load(self, providers):
        self.session = self.runtime.InferenceSession(self.path, sess_options=self.options, providers=providers)
        self.provider = self.session.get_providers()[0]

    def get_inputs(self):
        return self.session.get_inputs()

    def run(self, outputs, feeds):
        start = perf_counter()
        try:
            try:
                return self.session.run(outputs, feeds)
            except Exception as exc:
                if self.provider != "CUDAExecutionProvider":
                    raise
                self.fallback = type(exc).__name__
                self.load(["CPUExecutionProvider"])
                return self.session.run(outputs, feeds)
        finally:
            self.calls += 1
            self.seconds += perf_counter()-start
            self.provider = self.session.get_providers()[0]

    def report(self):
        return dict(provider=self.provider, fallback=self.fallback, calls=self.calls,
                    seconds=round(self.seconds, 5))


def yunet_targets():
    import cv2
    try:
        return list(map(int, cv2.dnn.getAvailableTargets(cv2.dnn.DNN_BACKEND_CUDA)))
    except (AttributeError, cv2.error):
        return []
