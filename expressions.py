"""Keep facial blendshape estimates independent of eye-direction availability."""
from math import isfinite


# MediaPipe FACE_LANDMARKS_LIPS, walking the outside and then the inside.
# Keep the contour independent of the eye/nose sample used by gaze tracking.
LIP_INDICES = (
    61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185,
    78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191,
)


def lip_points(landmarks, center=(.5, .5), size=(1., 1.)):
    """Retain measured lip positions in normalized, display-oriented video space."""
    points = []
    for index in LIP_INDICES:
        point = landmarks[index] if index < len(landmarks) else None
        if (point is None or point.x is None or point.y is None
                or not (0 <= point.x <= 1 and 0 <= point.y <= 1)):
            points.append(None)
            continue
        x = center[0] + (point.x - .5) * size[0]
        y = center[1] + (point.y - .5) * size[1]
        points.append((round(x, 6), round(y, 6)) if 0 <= x <= 1 and 0 <= y <= 1 else None)
    return points if any(points) else None


CHANNELS = {
    "mouthSmileLeft": "smileLeft", "mouthSmileRight": "smileRight",
    "cheekSquintLeft": "cheekLeft", "cheekSquintRight": "cheekRight",
    "eyeBlinkLeft": "blinkLeft", "eyeBlinkRight": "blinkRight",
}


def expression_scores(result, source):
    """Read named MediaPipe channels. Missing measurements never become zeros."""
    shapes = getattr(result, "face_blendshapes", None)
    if not shapes:
        return None
    scores = {}
    for category in shapes[0]:
        name = CHANNELS.get(category.category_name)
        if name is None:
            continue
        value = category.score
        if isinstance(value, (int, float)) and isfinite(value) and 0 <= value <= 1:
            scores[name] = round(float(value), 6)
    # Keep complete bilateral pairs independently. In particular a missing
    # mouth score cannot erase cheek activity or invalidate the lid fallback.
    for prefix in ("smile", "cheek", "blink"):
        left, right = prefix + "Left", prefix + "Right"
        if left not in scores or right not in scores:
            scores.pop(left, None)
            scores.pop(right, None)
    return {**scores, "source": source} if scores else None


def combine_expressions(record, forward, reverse):
    """Reconcile only after subject and head-pose checks in the reverse pass."""
    if forward is not None and reverse is not None:
        paired = {}
        for key in CHANNELS.values():
            values = [view[key] for view in (forward, reverse) if key in view]
            if values:
                paired[key] = round(sum(values) / len(values), 6)
        record["expression"] = {**paired, "source": "both"}
        record["expression_passes"] = {"forward": forward, "reverse": reverse}
    else:
        record["expression"] = forward or reverse
