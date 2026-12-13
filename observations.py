from dataclasses import dataclass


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


@dataclass(frozen=True)
class FrameObservation:
    timestamp_ms: int
    eyes: EyeObservation | None = None
    head: HeadObservation | None = None