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
        if not isinstance(value, (int, float)) or not isfinite(value) or not 0 <= value <= 1:
            return None
        scores[name] = round(float(value), 6)
    return {**scores, "source": source} if len(scores) == len(CHANNELS) else None


def combine_expressions(record, forward, reverse):
    """Reconcile only after subject and head-pose checks in the reverse pass."""
    if forward is not None and reverse is not None:
        paired = {key: round((forward[key] + reverse[key]) / 2, 6)
                  for key in CHANNELS.values()}
        record["expression"] = {**paired, "source": "both"}
        record["expression_passes"] = {"forward": forward, "reverse": reverse}
    else:
        record["expression"] = forward or reverse
