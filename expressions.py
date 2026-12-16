"""Keep facial blendshape estimates independent of eye-direction availability."""
from math import isfinite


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
