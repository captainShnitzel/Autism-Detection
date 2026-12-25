"""Image-plane reach candidates for the selected infant. No reference times enter detection."""

from bisect import bisect_left
from math import dist, exp, hypot, pi
from statistics import median

SIDES = ("left", "right")
DEFAULT_HZ = 3.0
MAX_GAP = 100


def lowpass(times, values, hz):
    """Two symmetric exponential passes using the actual time between samples."""
    if not hz or len(values) < 3:
        return list(values)
    out = list(values)
    for indices, step in ((range(1, len(out)), -1), (range(len(out) - 2, -1, -1), 1)):
        for i in indices:
            last = i + step
            weight = exp(-2 * pi * hz * abs(times[i] - times[last]) / 1000)
            out[i] += weight * (out[last] - out[i])
    return out


def smooth(times, joints, hz):
    """Filter each measured joint independently. Never create a missing landmark."""
    result = {t: [list(chain) if chain else None for chain in pair] for t, pair in joints.items()}
    for side in (0, 1):
        for joint in (0, 1, 2):
            stamps, data = [], []
            for t in [*times, None]:
                pair = result.get(str(t))
                pt = pair[side][joint] if pair and pair[side] else None
                if stamps and (not pt or t - stamps[-1] > MAX_GAP):
                    xs, ys = (lowpass(stamps, list(col), hz) for col in zip(*data))
                    for at, x, y in zip(stamps, xs, ys):
                        result[str(at)][side][joint] = [round(x, 5), round(y, 5)]
                    stamps, data = [], []
                if pt:
                    stamps.append(t)
                    data.append(pt)
    return result


def pixel(p, size):
    return p[0] * size[0], p[1] * size[1]


def sub(a, b):
    return a[0] - b[0], a[1] - b[1]


def dot(a, b):
    return a[0] * b[0] + a[1] * b[1]


def alignment(a, b):
    return dot(a, b) / max(1e-6, hypot(*a) * hypot(*b))


def caregiver(t, targets, stamps, size):
    """Require two recent, consistent second-person observations around the peak."""
    i = bisect_left(stamps, t)
    if not 0 < i < len(stamps):
        return None
    l, r = stamps[i - 1 : i + 1]
    a, b = targets[str(l)], targets[str(r)]
    if not a or not b or r - l > 500 or dist(a, b) > 0.28:
        return None
    return pixel([(x + y) / 2 for x, y in zip(a, b)], size)


def _runs(times, joints, side, size):
    run = []
    for t in times:
        pair = joints.get(str(t))
        chain = pair[side] if pair else None
        if run and (t - run[-1][0] > MAX_GAP or not chain or not all(chain)):
            yield run
            run = []
        if chain and all(chain):
            run.append((t, *(pixel(p, size) for p in chain)))
    if run:
        yield run


def _proposals(times, joints, size, side):
    """Use changing elbow extension and wrist displacement in units of arm length."""
    for run in _runs(times, joints, side, size):
        if len(run) < 4:
            continue
        for i, (t, s, e, w) in enumerate(run):
            length = dist(s, e) + dist(e, w)
            if length < 0.05 * min(size) or dist(s, w) < 0.9 * length:
                continue
            for j in range(i - 1, -1, -1):
                start, a, b, c = run[j]
                if t - start > 600:
                    break
                if t - start < 120:
                    continue
                base = dist(a, b) + dist(b, c)
                if not 0.7 * length < base < 1.3 * length or dist(a, s) > 0.28 * length:
                    continue
                if (
                    dist(a, c) / base < 0.82
                    and dist(s, w) - dist(a, c) > 0.2 * length
                    and dist(sub(w, s), sub(c, a)) > 0.28 * length
                ):
                    yield start, t, s, w, length
                    break


def toward_caregiver(origin, hand, length, target):
    # Direction is measured relative to the infant shoulder. A caregiver
    # leaning closer to a motionless wrist is insufficient.
    if not target:
        return None
    return (
        alignment(sub(hand, origin), sub(target, origin)) >= 0.67
        and dist(hand, target) < dist(origin, target) - 0.25 * length
    )


def _candidate(side, start, stop, peak, origin, hand, length, target, method):
    return {
        "side": SIDES[side],
        "startMs": start,
        "endMs": stop,
        "peakMs": peak,
        "method": method,
        "towardCaregiver": toward_caregiver(origin, hand, length, target),
    }


def _kinematic(times, joints, size, target_at, ends):
    for side in (0, 1):
        group = []
        for item in [*_proposals(times, joints, size, side), None]:
            if group and (not item or item[1] - group[-1][1] > MAX_GAP):
                if len(group) >= 3:
                    start = min(v[0] for v in group)
                    peak, shoulder, wrist, length = max(
                        (v[1:] for v in group), key=lambda v: dist(v[1], v[2])
                    )
                    yield _candidate(
                        side,
                        start,
                        ends[group[-1][1]],
                        peak,
                        shoulder,
                        wrist,
                        length,
                        target_at(peak),
                        "single arm",
                    )
                group = []
            if item:
                group.append(item)


def calibration(joints, size, head, body):
    """Only apply the appearance check to a stable, horizontally reclined subject."""
    if not head or not body:
        return None
    dx = (head[0] + head[2] - body[0] - body[2]) * size[0] / 2
    dy = (head[1] + head[3] - body[1] - body[3]) * size[1] / 2
    if abs(dx) <= max(abs(dy), 0.12 * (body[2] - body[0]) * size[0]):
        return None
    sides = [[chain for pair in joints.values() if (chain := pair[i]) and all(chain)] for i in (0, 1)]
    side = int(len(sides[1]) > len(sides[0]))
    chains = [[pixel(p, size) for p in chain] for chain in sides[side]]
    if len(chains) < 30:
        return None
    anchor = [round(median(row[0][axis] for row in chains)) for axis in (0, 1)]
    length = round(sorted(dist(s, e) + dist(e, w) for s, e, w in chains)[int(0.9 * len(chains))])
    if not 0.05 * min(size) <= length <= 0.6 * min(size):
        return None
    if sum(dist(s, anchor) <= 0.25 * length for s, _, _ in chains) < 0.7 * len(chains):
        return None
    return side, anchor, length, -1 if dx > 0 else 1


def _arm_flow(current, previous, tip, anchor, length, matches):
    """Measure image motion along the arm with a round-trip check."""
    import cv2
    import numpy as np

    if previous is None:
        return None
    # Sample several strips across the apparent arm. Use image features,
    # never coordinates filled in from a different frame's skeleton.
    axis = np.subtract(tip, anchor, dtype=np.float32)
    normal = np.array([-axis[1], axis[0]], dtype=np.float32)
    samples = np.asarray(
        [
            anchor + axis * u + normal * v
            for u in (0.38, 0.48, 0.58, 0.68, 0.78, 0.88, 0.98)
            for v in (-0.08, -0.04, 0, 0.04, 0.08)
        ],
        dtype=np.float32,
    )
    x, y = np.rint(samples).astype(int).T
    h, w = matches.shape
    safe = (x >= 0) & (x < w) & (y >= 0) & (y < h)
    points = samples[safe][matches[y[safe], x[safe]]]
    if len(points) < 6:
        return None
    options = {"winSize": (15, 15), "maxLevel": 2}
    back, b_ok, _ = cv2.calcOpticalFlowPyrLK(current, previous, points, None, **options)
    check, f_ok, _ = cv2.calcOpticalFlowPyrLK(previous, current, back, None, **options)
    keep = ((b_ok & f_ok).ravel() == 1) & (
        np.linalg.norm(check - points, axis=1) < max(1.5, 0.02 * length)
    )
    if keep.sum() < 6:
        return None
    return np.median((points - back)[keep], axis=0).tolist()


def appearance(path, setup, head, size, report):
    """Look for a continuous patch extending from a stable shoulder.

    Estimate chroma from the central head patch in this clip. Only use the
    patch to measure arm extension, never to synthesize skeleton coordinates.
    """
    import av
    import cv2
    import numpy as np

    from frame_pipeline import converted

    _, origin, length, direction = setup
    w, h = size
    center = pixel([(head[0] + head[2]) / 2, (head[1] + head[3]) / 2], size)
    half = max(2, round(0.09 * min((head[2] - head[0]) * w, (head[3] - head[1]) * h)))
    cx, cy = map(round, center)
    angles = np.linspace(15, 95, 45)[:, None] * pi / 180
    radii = np.linspace(0.18, 1.44, 35) * length
    x = np.rint(origin[0] + direction * np.cos(angles) * radii).astype(int)
    y = np.rint(origin[1] - np.sin(angles) * radii).astype(int)
    radius = max(2, round(0.06 * length))
    x0, y0 = x.min() - radius, y.min() - radius
    x1, y1 = x.max() + radius + 1, y.max() + radius + 1
    if x0 < 0 or y0 < 0 or x1 > w or y1 > h:
        return {}

    def chroma(a, out=None):
        return np.subtract(a[..., ::2], a[..., 1:2], dtype=np.float32, out=out)

    delta = np.empty((y1 - y0, x1 - x0, 2), dtype=np.float32)
    kernel = (2 * radius + 1,) * 2
    sample = (y - y0, x - x0)

    colors, rows = [], {}
    previous, last = None, None
    with av.open(str(path)) as src:
        duration = (src.duration or 0) / 1000
        for i, (t, image) in enumerate(converted(src, (src.start_time or 0) / av.time_base, False)):
            if image.shape[:2] != (h, w):
                return {}
            if i % 6 == 0:
                patch = image[cy - half : cy + half, cx - half : cx + half]
                colors.append(np.median(chroma(patch), axis=(0, 1)))
            if i < 30:
                continue
            if i % 30 == 0:
                ref = np.median(colors[-30:], axis=0)
                threshold = np.linalg.norm(ref) * 0.77
                if report:
                    # Leave room for reach verification and the distinct profile pass.
                    report(t, min(94, 90 + int(5 * t / duration)) if duration else None)
            if threshold < 6:
                continue
            chroma(image[y0:y1, x0:x1], out=delta)
            delta -= ref
            match = delta[:, :, 0] ** 2 + delta[:, :, 1] ** 2 < threshold**2
            mask = cv2.boxFilter(match.astype(np.float32), -1, kernel)
            # Reward contiguous evidence along a ray and penalize gaps.
            evidence = np.cumsum(np.clip(3 * (mask[sample] - 0.45), -1.25, 1), axis=1)
            score = cv2.GaussianBlur(evidence, (3, 3), 0.6)
            r, c = np.unravel_index(score.argmax(), score.shape)
            gray = cv2.cvtColor(image[y0:y1, x0:x1], cv2.COLOR_RGB2GRAY)
            tip = (int(x[r, c]), int(y[r, c]))
            flow = None
            if score[r, c] > 5 and last is not None and t - last <= MAX_GAP:
                flow = _arm_flow(
                    gray,
                    previous,
                    (tip[0] - x0, tip[1] - y0),
                    np.array([origin[0] - x0, origin[1] - y0]),
                    length,
                    match,
                )
            previous, last = gray, t
            rows[t] = (float(score[r, c]), *tip, flow)
    return rows


def _lifting(stamps, cues, start, peak, length):
    """Require both a rising contour and consistent motion of the arm itself."""
    window = stamps[bisect_left(stamps, start - 100) : bisect_left(stamps, peak) + 1]
    if not window or peak - start < 100:
        return False
    rise = max(cues[t][2] for t in window if t <= start + 50) - cues[peak][2]
    if rise < 0.15 * length:
        return False
    # Track cumulative upward motion over adjacent frames. A single
    # optical-flow spike, a reversed stroke or a gap is insufficient.
    n = 0
    motion = 0
    for t in window:
        delta = cues[t][3]
        if delta is None:
            motion = n = 0
            continue
        motion = max(0, motion - delta[1])
        if motion == 0:
            n = 0
        elif delta[1] < -0.005 * length:
            n += 1
        if motion >= 0.06 * length and n >= 3:
            return True
    return False


def _supported(times, streams, size, setup, cues, target_at, ends, hz, sweeps=None):
    """Confirm a rising patch with joint motion or independently tracked pixels."""
    side, origin, length, direction = setup
    stamps = sorted(cues)
    strength = {}
    first = 0
    for i in range(1, len(stamps) + 1):
        if i == len(stamps) or stamps[i] - stamps[i - 1] > MAX_GAP:
            block = stamps[first:i]
            strength.update(zip(block, lowpass(block, [cues[t][0] for t in block], hz)))
            first = i
    good = [t for t in stamps if strength[t] >= 14 and dist(cues[t][1:3], origin) > 0.72 * length]
    segments = []
    for t in good:
        if not segments or t - segments[-1][-1] > MAX_GAP:
            segments.append([])
        segments[-1].append(t)
    # A stable clip-level calibration is insufficient if the subject
    # has moved away. Check for a nearby measured shoulder before a
    # motion-only proposal, without drawing it on an unobserved frame.
    anchored = sorted(
        {
            int(t)
            for view in streams
            for t, pair in view.items()
            if pair[side] and pair[side][0] and dist(pixel(pair[side][0], size), origin) < 0.3 * length
        }
    )
    for group in segments:
        start = group[0]
        if len(group) < 4 or ends[group[-1]] - start < 180:
            continue
        base = [
            strength[t]
            for t in stamps[bisect_left(stamps, start - 400) : bisect_left(stamps, start - 100)]
        ]
        if len(base) < 3 or median(base) > 10:
            continue
        # A hand can emerge from occlusion with the arm already extended.
        # Queue a two-sided motion check, never a detection from color alone.
        nearby = bisect_left(anchored, start + 500) - bisect_left(anchored, start - 1500)
        if sweeps is not None and nearby >= 3:
            from profile_sweep import proposal
            candidate = proposal(group, ends, setup, cues, target_at)
            if candidate:
                sweeps.append(candidate)
        # First look for an observed raised, opening arm on one view.
        # The rotated view shares pixels and can never count as a second vote.
        window = times[bisect_left(times, start - 300) : bisect_left(times, start + 500)]
        verified = False
        for view in streams:
            raised, spans = [], []
            for t in window:
                pair = view.get(str(t))
                chain = pair[side] if pair else None
                if not chain or not all(chain):
                    continue
                s, e, w = (pixel(pt, size) for pt in chain)
                if dist(s, origin) > 0.45 * length:
                    continue
                span = dist(s, w)
                spans.append(span)
                if (
                    (w[0] - s[0]) * direction > 0.25 * length
                    and s[1] - w[1] > 0.12 * length
                    and span > 0.5 * length
                    and span > 0.78 * (dist(s, e) + dist(e, w))
                ):
                    raised.append(t)
            if (
                len(raised) >= 3
                and max(spans) - min(spans) > 0.22 * length
                and any(b - a <= 150 for a, b in zip(raised, raised[2:]))
            ):
                verified = True
                break
        # Local extension apex. Later occlusion by the adult must not move
        # the event to a different action at the end of a long plateau.
        peak = max(
            (t for t in group if t - start <= 600),
            key=lambda t: strength[t] + (origin[1] - cues[t][2]) / length * 10,
        )
        # Discard low sweeps along the resting body and foreground objects
        # extending through the far edge of the search area.
        end_point = cues[peak][1:3]
        lift = (origin[1] - end_point[1]) / length
        if lift < 0.35 or not 0.95 * length <= dist(origin, end_point) <= 1.35 * length:
            continue
        target = target_at(peak)
        directed = toward_caregiver(origin, end_point, length, target)
        # A low sweep across the torso is ambiguous unless the extension
        # points toward a separately observed second person.
        if not directed and lift < 0.55:
            continue
        method = "profile motion"
        if not verified:
            nearby = bisect_left(anchored, peak + 500) - bisect_left(anchored, start - 1500)
            if nearby < 3 or not directed or not _lifting(stamps, cues, start, peak, length):
                continue
            method = "profile flow"
        yield _candidate(side, start, ends[group[-1]], peak, origin, end_point, length, target, method)


def refine(result, times, valid, extra, setup=None, cues=None, hz=DEFAULT_HZ, *, path=None):
    """Preserve the frontal detector, adding nonduplicate profile candidates."""
    size = extra.get("size")
    result["smoothingHz"] = hz
    result["joints"] = smooth(times, result["joints"], hz)
    result["gestureMs"] = result["trackedMs"]
    result.update(caregiverReach=[], caregiverMs=0, profileMs=0)
    if not size or not result.get("head"):
        return
    targets = extra["targets"]
    stamps = sorted(map(int, targets))

    def target_at(t):
        return caregiver(t, targets, stamps, size)

    ends = {t: min(t + MAX_GAP, end) for t, end in zip(times, times[1:] + [result["durationMs"]])}
    primary = result["joints"]
    alternate = smooth(times, extra["alternate"], hz)
    views = (primary, alternate)
    def distinct(event):
        return not any(e["startMs"] <= event["endMs"] + 150 and event["startMs"] <= e["endMs"] + 150
                       for e in result["reach"])

    sweeps = []
    if setup and cues:
        proposed = _supported(times, views, size, setup, cues, target_at, ends, hz, sweeps if path else None)
    else:
        proposed = _kinematic(times, primary, size, target_at, ends)
    for event in proposed:
        if distinct(event):
            result["reach"].append(event)
    if sweeps:
        from profile_sweep import verify
        for event in verify(path, list(filter(distinct, sweeps)), setup, size, cues):
            if distinct(event):
                result["reach"].append(event)
    result["reach"].sort(key=lambda e: e["startMs"])
    for e in result["reach"]:
        if "towardCaregiver" not in e:
            t = e["peakMs"]
            chain = primary.get(str(t), [None, None])[SIDES.index(e["side"])]
            if chain and all(chain):
                s, b, w = (pixel(p, size) for p in chain)
                e["towardCaregiver"] = toward_caregiver(s, w, dist(s, b) + dist(b, w), target_at(t))
        if e.get("towardCaregiver"):
            result["caregiverReach"].append(e)
    # Display only observed segments. Fill an absent chain from the
    # alternative fit in the same frame, never from a previous frame.
    for t, pair in alternate.items():
        shown = primary.setdefault(t, [None, None])
        for i, chain in enumerate(pair):
            if chain and (not shown[i] or (all(chain) and not all(shown[i]))):
                shown[i] = chain
    result["overlayMs"] = sum(ends[t] - t for t in times if str(t) in primary)
    result["frontalSideCoverage"] = result.get("sideCoverage", {})
    covered = 0
    side_ms = dict.fromkeys(SIDES, 0)
    for t, front in zip(times, valid):
        chain = primary.get(str(t))
        profile = {
            SIDES[i]
            for i, c in enumerate(chain or [])
            if c and all(c) and (not setup or (i == setup[0] and (not cues or t in cues)))
        }
        for side in profile.union(front or ()):
            side_ms[side] += ends[t] - t
        if profile:
            result["profileMs"] += ends[t] - t
        if front or profile:
            covered += ends[t] - t
            if target_at(t):
                result["caregiverMs"] += ends[t] - t
    result.update(
        trackedMs=covered,
        coverage=covered / result["durationMs"],
        sideCoverage={k: ms / result["durationMs"] for k, ms in side_ms.items()},
    )
