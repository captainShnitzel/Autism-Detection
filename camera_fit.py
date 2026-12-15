"""Pinhole camera approximation in the displayed frame, with held-out checks."""
import cv2
import numpy as np

from mesh3d import unit


# Exclude lips, irises and eyelids. Keep points across the bridge, brow,
# temples, cheeks and forehead with sufficient depth variation for PnP.
FIT_IDS = [1, 4, 5, 6, 10, 19, 21, 54, 67, 93, 103, 109, 127, 132,
           168, 195, 197, 205, 234, 251, 284, 297, 323, 332, 338,
           356, 361, 425, 454, 98, 327, 122, 351, 50, 280, 151]
CHECK_IDS = [8, 9, 45, 275, 51, 281, 104, 333, 116, 345, 123, 352, 162, 389]


def intrinsics(f, cx, cy):
    return np.array([[f, 0., cx], [0., f, cy], [0., 0., 1.]])


def reprojection(shape, views, k):
    """Fit pose from one landmark subset, evaluate the other in pixels."""
    errors = []
    for view in views:
        ok, r, t = cv2.solvePnP(shape[FIT_IDS], view[FIT_IDS], k, None)
        if not ok or t[2, 0] <= 0:
            continue
        pred, _ = cv2.projectPoints(shape[CHECK_IDS], r, t, k, None)
        errors.extend(np.linalg.norm(pred[:, 0]-view[CHECK_IDS], axis=1))
    return float(np.median(errors)) if len(errors) >= len(views)*len(CHECK_IDS)*.8 else np.inf


def estimate_camera(model, views, width, height):
    """Estimate one focal length and principal point from views of a rigid template."""
    span = max(width, height)
    k0 = intrinsics(.9*span, width/2, height/2)
    fallback = {"method": "centered prior", "width": width, "height": height,
                "f": k0[0, 0].item(), "cx": width/2, "cy": height/2}
    if len(views) < 15:
        return fallback
    # OpenCV uses x right, y down, z away. The mesh has y up, z toward.
    shape = (model * [1, -1, -1]).astype(np.float32)
    frames = [np.ascontiguousarray(v, dtype=np.float32) for v in views]
    train = [v for i,v in enumerate(frames) if i % 4]
    test = frames[::4]
    flags = (cv2.CALIB_USE_INTRINSIC_GUESS | cv2.CALIB_FIX_ASPECT_RATIO |
             cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K1 | cv2.CALIB_FIX_K2 |
             cv2.CALIB_FIX_K3 | cv2.CALIB_USE_QR)
    try:
        old = reprojection(shape, test, k0)
        if not np.isfinite(old):
            return fallback
    except cv2.error:
        return fallback
    best = old
    choice = {**fallback, "priorPx": round(old, 3)}
    for mode, extra in (("center fixed", cv2.CALIB_FIX_PRINCIPAL_POINT), ("multi-view", 0)):
        try:
            _, k, _, _, _ = cv2.calibrateCamera(
                [shape[FIT_IDS]] * len(train), [v[FIT_IDS] for v in train],
                (width, height), k0.copy(), None, flags=flags | extra,
                criteria=(cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 25, 1e-6))
            f, cx, cy = k[0, 0], k[0, 2], k[1, 2]
            if not (.35*span < f < 3*span and abs(cx/width-.5) < .15 and abs(cy/height-.5) < .15):
                continue
            new = reprojection(shape, test, k)
            if np.isfinite(new) and new < best * .98:
                best = new
                choice.update(method=mode, f=float(f), cx=float(cx), cy=float(cy),
                              fittedPx=round(new, 3))
        except cv2.error:
            continue
    return choice


def camera_for(records, template, width, height):
    # Sample distinct orientations across time instead of adjacent frames.
    pool = [r for r in records if r is not None and r["error"] < .045 and
            abs(r["yaw"]) < 45 and abs(r["pitch"]) < 35]
    chosen = []
    if len(pool) >= 30 and np.ptp([r["yaw"] for r in pool]) >= 20:
        pool.sort(key=lambda r: r["yaw"])
        chosen = [pool[i]["xyz"][:, :2]*[1, -1] for i in
                  np.linspace(0, len(pool)-1, min(len(pool), 32), dtype=int)]
    return estimate_camera(template, chosen, width, height)


def line_of_sight(camera, position):
    """Camera origin to pixel ray in x-right, y-up, z-toward coordinates."""
    return np.array([position[0]-camera["cx"], position[1]+camera["cy"], -camera["f"]])


def camera_basis(camera, midpoint):
    z = -unit(line_of_sight(camera, midpoint))
    x = unit(np.cross([0, 1, 0], z))
    return np.stack((x, np.cross(z, x), z))


def sphere_ray(center, sight, distance):
    """Unit optical axis through the visible (near) ray/sphere intersection."""
    d = unit(sight)
    projection = d @ center
    closest = d*projection-center
    remaining = distance*distance - closest@closest
    if projection <= distance or remaining < .12*distance*distance:
        return None
    return unit(closest - np.sqrt(remaining)*d)
