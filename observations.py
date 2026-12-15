"""Serializable measurements. A missing measurement always stays None."""
from dataclasses import dataclass


@dataclass(frozen=True)
class EyeSample:
    status: str
    width_px: float | None = None
    opening: float | None = None
    horizontal: float | None = None
    vertical: float | None = None
    iris_y: float | None = None
    iris_diameter: float | None = None
    center_error: float | None = None
    lid_error: float | None = None


@dataclass(frozen=True)
class EyeObservation:
    horizontal_offset: float
    vertical_offset: float
    eyes_used: int


@dataclass(frozen=True)
class HeadObservation:
    yaw_deg: float
    pitch_deg: float
    source: str
    roll_deg: float | None = None


@dataclass(frozen=True)
class BodyObservation:
    center_x: float
    center_y: float
    shoulder_span_px: float
    min_visibility: float | None
    nose_shift: float | None
    torso_px: float | None = None
    torso_roll_deg: float | None = None
    crop_basis: str = "shoulders"


@dataclass(frozen=True)
class FrameObservation:
    timestamp_ms: int
    eyes: EyeObservation | None = None
    head: HeadObservation | None = None
    right: EyeSample | None = None
    left: EyeSample | None = None
    body: BodyObservation | None = None
    reason: str = "no_face"
