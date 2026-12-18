"""Optional offline model pass. No annotation files, camera labels or network requests."""

from __future__ import annotations

import math
import sys
from pathlib import Path

import numpy as np

ASSETS = Path(__file__).resolve().parent / "models" / "research"
FULL = (0.0, 0.0, 1.0, 1.0)


def region(box):
    if (
        not isinstance(box, (list, tuple))
        or len(box) != 4
        or any(type(x) not in (int, float) or not math.isfinite(x) for x in box)
    ):
        raise ValueError("Use four normalized image coordinates.")
    x, y, right, bottom = box
    if not (
        0 <= x < right <= 1 and 0 <= y < bottom <= 1 and right - x >= 0.04 and bottom - y >= 0.04
    ):
        raise ValueError("Check the size and order of the search region.")
    return tuple(box)


def overlap(a, b):
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))


def clip(box):
    return tuple(max(0.0, min(1.0, float(v))) for v in box)


def expand(box, dx=0.16, top=0.30, bottom=0.08):
    x, y, r, b = box
    return clip((x - dx * (r - x), y - top * (b - y), r + dx * (r - x), b + bottom * (b - y)))


class FaceSearch:
    """Search each role separately. Ambiguous identities are left unscored."""

    def __init__(self, root=ASSETS):
        import cv2

        self.detector = cv2.FaceDetectorYN.create(
            str(root / "face_detection_yunet_2023mar.onnx"), "", (320, 320), 0.70
        )

    def find(self, rgb, box=FULL, rotations=()):
        import cv2

        h, w = rgb.shape[:2]
        x, y, r, b = (np.array(region(box)) * [w, h, w, h]).round().astype(int)
        if min(b - y, r - x) < 12:
            return None
        scale = min(3.0, 640 / max(r - x, b - y))
        img = cv2.resize(rgb[y:b, x:r, ::-1], None, fx=scale, fy=scale)
        ih, iw = img.shape[:2]
        self.detector.setInputSize((iw, ih))
        for angle in (0, *rotations):
            matrix = cv2.getRotationMatrix2D((iw / 2, ih / 2), angle, 1.0)
            pixels = cv2.warpAffine(img, matrix, (iw, ih)) if angle else img
            _, faces = self.detector.detect(pixels)
            if faces is None:
                continue
            if len(faces) != 1:
                return None
            row = faces[0]
            left, upper, width, height = row[:4]
            if min(width, height) < 16:
                continue
            # Five points in original display pixels, including eye centers.
            points = row[4:14].reshape(5, 2)
            corners = [
                [left, upper],
                [left + width, upper],
                [left, upper + height],
                [left + width, upper + height],
            ]
            mapped = cv2.transform(
                np.array([*corners, *points], np.float32)[None], cv2.invertAffineTransform(matrix)
            )[0] / scale + [x, y]
            lo, hi = mapped[:4].min(0), mapped[:4].max(0)
            face = clip((*(lo / [w, h]), *(hi / [w, h])))
            if min((face[2] - face[0]) * w, (face[3] - face[1]) * h) < 12:
                continue
            return {
                "face": face,
                "points": mapped[4:].round(3).tolist(),
                "angle": angle,
                "confidence": round(float(row[-1]), 4),
            }
        return None


class SceneGaze:
    """Load the official ViT-B/14 in/out release without torch.hub network access."""

    def __init__(self, device="auto", root=ASSETS):
        import torch

        sys.path.insert(0, str(root))
        try:
            from dinov2.hub.backbones import dinov2_vitb14
            from gazelle.model import DinoV2Backbone, GazeLLE
        finally:
            sys.path.remove(str(root))

        def weights(name):
            return torch.load(root / name, weights_only=True, map_location="cpu")

        class LocalBackbone(DinoV2Backbone):
            def __init__(self):
                torch.nn.Module.__init__(self)
                self.model = dinov2_vitb14(pretrained=False)
                self.model.load_state_dict(weights("dinov2_vitb14_pretrain.pth"))

        self.device = (
            ("cuda" if torch.cuda.is_available() else "cpu") if device == "auto" else device
        )
        net = GazeLLE(LocalBackbone(), inout=True)
        head = weights("gazelle_dinov2_vitb14_inout.pt")
        expected = {name for name in net.state_dict() if not name.startswith("backbone.")}
        if set(head) != expected:
            raise ValueError("Gaze-LLE checkpoint does not match the in/out decoder.")
        net.load_gazelle_state_dict(head)
        self.net = net.eval().to(self.device)
        self.transform = net.backbone.get_transform(net.in_size)

    def predict(self, rgb, head):
        import torch

        with torch.inference_mode():
            images = self.transform(rgb).unsqueeze(0).to(self.device)
            result = self.net({"images": images, "bboxes": [[head]]})
            heat = result["heatmap"][0][0].cpu().numpy()
            inside = float(result["inout"][0][0])
        return gaze_target(heat, inside)


def gaze_target(heat, inside):
    if not np.isfinite(heat).all() or not 0 <= inside <= 1 or heat.max() <= 0:
        return None
    y, x = np.unravel_index(np.argmax(heat), heat.shape)
    return {
        "inFrame": round(inside, 5),
        "x": float((x + 0.5) / heat.shape[1]),
        "y": float((y + 0.5) / heat.shape[0]),
        "peak": round(float(heat[y, x]), 6),
    }


def alignment(rgb, detection):
    """Unroll the detected face. Reject foreshortened or unresolved eye pairs."""
    import cv2

    if detection is None:
        return None
    h, w = rgb.shape[:2]
    x, y, r, b = detection["face"]
    eyes = np.asarray(detection["points"][:2])
    vector = eyes[1] - eyes[0]
    iod = float(np.linalg.norm(vector))
    if iod < 10 or iod < 0.18 * (r - x) * w:
        return None
    side = math.ceil(max((r - x) * w, (b - y) * h))
    center = ((x + r) * w / 2, (y + b) * h / 2)
    angle = math.degrees(math.atan2(vector[1], vector[0]))
    matrix = cv2.getRotationMatrix2D(center, angle, 1.0)
    matrix[:, 2] += np.array([side, side]) - center
    view = cv2.warpAffine(rgb, matrix, (side * 2, side * 2))
    return view, side


class InfantActions:
    """The published PyAFAR infant classifiers, with a separate local ONNX option."""

    def __init__(self, backend="pyafar", root=ASSETS):
        import dlib

        if backend not in ("pyafar", "infant-onnx"):
            raise ValueError("Unknown infant model.")
        self.backend = backend
        self.dlib = dlib
        self.landmarks = dlib.shape_predictor(str(root / "shape_predictor_5_face_landmarks.dat"))
        if backend == "pyafar":
            from lightgbm import Booster

            self.models = {
                key: Booster(model_file=str(root / f"{key}.txt")) for key in ("au_6", "au_12")
            }
            if any(model.num_feature() != 6084 for model in self.models.values()):
                raise ValueError("Unexpected PyAFAR feature size.")
        else:
            import onnxruntime as ort

            options = ort.SessionOptions()
            options.intra_op_num_threads = 2
            self.models = {
                key: ort.InferenceSession(
                    str(root / f"infantAFAR_AU{key[3:]}.onnx"),
                    sess_options=options,
                    providers=["CPUExecutionProvider"],
                )
                for key in ("au_6", "au_12")
            }

    def mesh_actions(self, crop, landmarks):
        """Use the mesh extent as the dlib registration box, as in PyAFAR."""
        import cv2

        h, w = crop.shape[:2]
        points = np.array([[int(p.x * w), int(p.y * h)] for p in landmarks])
        lo, hi = points.min(axis=0), points.max(axis=0)
        if (lo < 0).any() or (hi >= [w, h]).any():
            return None
        rect = self.dlib.rectangle(*lo, *hi)
        view = cv2.cvtColor(crop, cv2.COLOR_RGB2BGR)
        return self._hog(view, self.landmarks(view, rect), cv2.COLOR_BGR2GRAY)

    def _hog(self, view, points, color):
        import cv2
        from skimage.feature import hog
        from skimage.transform import resize

        chip = self.dlib.get_face_chip(view, points, size=250)
        gray = cv2.cvtColor(cv2.resize(chip, (224, 224)), color)
        x = hog(
            resize(gray, (112, 112), anti_aliasing=True),
            orientations=9,
            pixels_per_cell=(8, 8),
            cells_per_block=(2, 2),
        )
        result = {k: float(m.predict(x[None], num_threads=1)[0]) for k, m in self.models.items()}
        return self._scores(result)

    def predict(self, rgb, detection):
        import cv2

        aligned = alignment(rgb, detection)
        if aligned is None:
            return None
        view, side = aligned
        dlib = self.dlib
        rect = dlib.rectangle(side // 2, side // 2, 3 * side // 2, 3 * side // 2)
        points = self.landmarks(view, rect)
        if self.backend == "pyafar":
            return self._hog(view, points, cv2.COLOR_RGB2GRAY)
        # Five-point registration approximates the original ZFace/FETA alignment.
        p = np.array([[pt.x, pt.y] for pt in points.parts()], dtype=np.float32)
        left, right = p[2:4].mean(0), p[:2].mean(0)
        tensor = infant_tensor(view, left, right)
        if tensor is None:
            return None
        return self._scores({k: onnx_probability(m, tensor) for k, m in self.models.items()})

    @staticmethod
    def _scores(result):
        if not all(0 <= p <= 1 for p in result.values()):
            raise ValueError("Invalid infant action probabilities.")
        return {"au6": round(result["au_6"], 6), "au12": round(result["au_12"], 6)}


def infant_tensor(rgb, left, right):
    import cv2

    dx, dy = right - left
    iod = math.hypot(dx, dy)
    if dx <= 0 or iod < 10:
        return None
    anchor = (left + right) / 2
    matrix = cv2.getRotationMatrix2D(
        tuple(map(float, anchor)), math.degrees(math.atan2(dy, dx)), 80 / iod
    )
    matrix[:, 2] += np.array([112, 80]) - anchor
    chip = cv2.warpAffine(rgb, matrix, (224, 224))
    x = chip.astype(np.float32) / 255 - np.array([0.485, 0.456, 0.406], np.float32)
    x /= np.array([0.229, 0.224, 0.225], np.float32)
    return np.ascontiguousarray(x.transpose(2, 0, 1)[None])


def onnx_probability(model, tensor):
    (inp,) = model.get_inputs()
    if tuple(inp.shape[1:]) == (224, 224, 3):
        tensor = tensor.transpose(0, 2, 3, 1)
    elif tuple(inp.shape[1:]) != (3, 224, 224):
        raise ValueError("Expected a single 224 × 224 RGB image.")
    (value,) = model.run(None, {inp.name: tensor})
    if value.size != 1 or not np.isfinite(value).all():
        raise ValueError("Expected a single finite infant AU logit.")
    return 1 / (1 + math.exp(-max(-80.0, min(80.0, float(value.item())))))


def image_tensor(rgb):
    x = rgb.astype(np.float32) / 255 - np.array([0.485, 0.456, 0.406], np.float32)
    x /= np.array([0.229, 0.224, 0.225], np.float32)
    return np.ascontiguousarray(x.transpose(2, 0, 1)[None])


def action_crop(rgb, detection):
    """Align an RGB face with the eyes and mouth corners from the face detector."""
    import cv2

    p = np.array(detection["points"], np.float32)
    eyes = p[:2].mean(0)
    across = p[1] - p[0]
    down = p[3:5].mean(0) - eyes
    iod, height = np.linalg.norm(across), np.linalg.norm(down)
    if (
        iod < 10
        or height < 8
        or iod < 0.18 * (detection["face"][2] - detection["face"][0]) * rgb.shape[1]
    ):
        return None
    axis = across + np.array([down[1], -down[0]])
    if np.linalg.norm(axis) < 1:
        return None
    axis *= max(2.0 * iod, 1.8 * height) / np.linalg.norm(axis)
    vertical = np.array([-axis[1], axis[0]])
    center = eyes + 0.1 * down
    src = np.float32([center - axis - vertical, center + axis - vertical, center - axis + vertical])
    matrix = cv2.getAffineTransform(src, np.float32([[0, 0], [224, 0], [0, 224]]))
    return cv2.warpAffine(rgb, matrix, (224, 224), borderMode=cv2.BORDER_REFLECT_101)


def decode_angle(logits):
    if logits.shape != (1, 90) or not np.isfinite(logits).all():
        raise ValueError("Invalid MobileGaze angle output.")
    probs = np.exp(logits[0] - logits.max())
    return round(float(probs @ np.arange(90) / probs.sum() * 4 - 180), 3)


class IndependentModels:
    """One additional gaze model and one additional AU model. No shared AU votes."""

    def __init__(self, root=ASSETS):
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = 1

        def load(name):
            return ort.InferenceSession(
                str(root / name), sess_options=options, providers=["CPUExecutionProvider"]
            )

        self.direction = load("mobileone_s0_gaze.onnx")
        self.encoder = load("LibreFace_AU_Encoder.onnx")
        self.presence = load("LibreFace_AU_Presence.onnx")

    def predict(self, rgb, infant):
        import cv2

        if not infant:
            return None, None
        h, w = rgb.shape[:2]
        x, y, r, b = (np.array(infant["face"]) * [w, h, w, h]).astype(int)
        face = rgb[y:b, x:r]
        if min(face.shape[:2]) < 12:
            return None, None
        crop = image_tensor(cv2.resize(face, (448, 448)))
        yaw, pitch = self.direction.run(["yaw", "pitch"], {"input": crop})
        mobile = {"yaw": decode_angle(yaw), "pitch": decode_angle(pitch)}
        aligned = action_crop(rgb, infant)
        if aligned is None:
            return mobile, None
        (features,) = self.encoder.run(["feature"], {"image": image_tensor(aligned)})
        (aus,) = self.presence.run(["au_presence"], {"feature": features.reshape(1, 512)})
        if aus.shape != (1, 12) or not np.isfinite(aus).all():
            raise ValueError("Invalid LibreFace presence output.")
        # Output order: 1, 2, 4, 6, 7, 10, 12, 14, 15, 17, 23, 24.
        return mobile, {"au6": round(float(aus[0, 3]), 6), "au12": round(float(aus[0, 6]), 6)}
