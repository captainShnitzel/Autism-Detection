"""Stabilize a local head view without altering scene geometry or inventing pixels."""

from math import exp
from statistics import median


def contrast_filter():
    import cv2

    equalize = cv2.createCLAHE(clipLimit=1.5, tileGridSize=(4, 4))

    def adjust(rgb):
        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB)
        lab[:, :, 0] = equalize.apply(lab[:, :, 0])
        return cv2.cvtColor(lab, cv2.COLOR_LAB2RGB)

    return adjust


def companion(body, head):
    """The scout requires the larger person to be on the same side in multiple frames."""
    x = (head[0] + head[2]) / 2
    if x > (body[0] + body[2]) / 2:
        return (0.0, 0.0, head[0], 1.0) if head[0] >= 0.04 else None
    return (head[2], 0.0, 1.0, 1.0) if head[2] <= 0.96 else None


class HeadWindow:
    """Track scale and translation inside an assigned head area, resetting after loss."""

    def __init__(self, area):
        self.area = area
        self.last = self.position = None

    def update(self, ms, size, faces):
        w, h = size
        left, top, right, bottom = self.area
        x, y = (left + right) * w / 2, (top + bottom) * h / 2
        span = max((right - left) * w, (bottom - top) * h)
        valid = [
            (u, v, s)
            for u, v, s in faces
            if abs(u - x) < 0.33 * span
            and abs(v - y) < 0.33 * span
            and 0.25 * span < s < 0.85 * span
            and left * w <= u <= right * w
            and top * h <= v <= bottom * h
        ]
        if self.last is not None and (ms <= self.last or ms - self.last > 500):
            self.last = self.position = None
        if valid:
            u, v, s = map(median, zip(*valid))
            new = (u, v, min(span, max(0.60 * span, 1.6 * s)))
            if self.last is not None:
                weight = 1 - exp(-(ms - self.last) / 230)
                new = tuple(a + (b - a) * weight for a, b in zip(self.position, new))
            self.position, self.last = new, ms
        # A stale position may guide a search, never supply a missing observation.
        return self.position
