from unittest import TestCase, mock
import os
from inference_runtime import OnnxModel


class Providers(TestCase):
    def setUp(self):
        self.rt = mock.Mock()
        self.rt.get_available_providers.return_value = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        self.cpu = mock.Mock()
        self.cpu.get_providers.return_value = ["CPUExecutionProvider"]
        self.cpu.run.return_value = [42]
        self.rt.InferenceSession.return_value = self.cpu

    @mock.patch.dict(os.environ, GAZE_DEVICE="cpu")
    def test_force_cpu(self):
        model = OnnxModel("sample", runtime=self.rt)
        self.assertEqual(self.rt.InferenceSession.call_args.kwargs["providers"], ["CPUExecutionProvider"])
        self.assertEqual(model.get_inputs(), self.cpu.get_inputs())

    @mock.patch.dict(os.environ, GAZE_DEVICE="auto", GAZE_ORT_CUDA="1")
    def test_cuda_errors_retry_the_same_input_once(self):
        gpu = mock.Mock()
        gpu.get_providers.return_value = ["CUDAExecutionProvider"]
        gpu.run.side_effect = RuntimeError("device")
        self.rt.InferenceSession.side_effect = [gpu,self.cpu]
        model = OnnxModel("sample", runtime=self.rt)
        self.assertEqual(model.run(None, {"x": 9}), [42])
        self.assertEqual(model.report()["provider"], "CPUExecutionProvider")
        self.assertEqual(model.report()["fallback"], "RuntimeError")
        self.assertEqual(gpu.run.call_args, self.cpu.run.call_args)
        self.assertEqual(model.calls, 1)
