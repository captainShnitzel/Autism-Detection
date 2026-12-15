"""Subject-relative 3D geometry in camera axes (right, up, toward lens)."""
import numpy as np

from gaze_features import EYE_INDICES, EYES, yaw_pitch


def capture(points, matrix, width, height):
    if matrix is None or len(points) < 478 or matrix.shape != (4, 4):
        return None
    xyz = np.array([(p.x, p.y, getattr(p, "z", np.nan)) for p in points[:478]], dtype=float)
    if not np.isfinite(xyz).all() or not np.isfinite(matrix).all():
        return None
    xyz *= [width, -height, -width]
    return xyz.astype(np.float32), matrix.copy()



def unit(v):
    return v / max(np.linalg.norm(v), 1e-9)


def rotation(a):
    # Closest proper rotation, with no reflection or scale.
    u, _, vt = np.linalg.svd(a)
    u[:, -1] *= np.sign(np.linalg.det(u @ vt))
    return u @ vt


def normalized(cloud):
    xyz, matrix = cloud
    span = np.linalg.norm(xyz[33] - xyz[263])
    if span < 24 or matrix[2, 3] >= 0:
        return None
    return (xyz - xyz[1]) / span, rotation(matrix[:3, :3]), -matrix[:3, 3]


def template_for(items):
    candidates = []
    for o, item in items:
        if item is None or abs(o["head"]["yaw_deg"]) > 20 or abs(o["head"]["pitch_deg"]) > 30:
            continue
        if any((o.get(k) or {}).get("status") != "ok" or o[k]["opening"] < .24
               for k in ("right", "left")):
            continue
        xyz, pose, _ = item
        candidates.append((o["timestamp_ms"], xyz @ pose))
    if len(candidates) < 30 or candidates[-1][0] - candidates[0][0] < 1000:
        return None
    shapes = np.stack([candidates[i][1] for i in np.linspace(0, len(candidates)-1,
                                                           min(160, len(candidates)), dtype=int)])
    model = np.median(shapes, axis=0)
    variability = np.median(np.linalg.norm(shapes-model, axis=2), axis=0)
    weights = 1 / (1 + (variability/.035)**2)
    weights[model[:, 1] < model[1, 1]] *= .25  # jaw and lips
    weights[list(EYE_INDICES)] = 0  # independent eye motion
    return model, weights


def register(model, xyz, weights):
    # Iteratively reweighted similarity registration with bounded outlier influence.
    w = weights
    for _ in range(3):
        a = model - np.average(model, axis=0, weights=w)
        b = xyz - np.average(xyz, axis=0, weights=w)
        r = rotation((b*w[:, None]).T @ a)
        rotated = a @ r.T
        scale = np.sum(w * np.sum(rotated*b, axis=1)) / max(np.sum(w*np.sum(a*a, axis=1)), 1e-8)
        residual = np.linalg.norm(rotated*scale-b, axis=1)
        w = weights / (1 + (residual/.045)**2)
    return r, scale, float(np.sqrt(np.average(residual**2, weights=w)))


def iris(xyz, i):
    return np.median([xyz[i], (xyz[i+1]+xyz[i+3])/2, (xyz[i+2]+xyz[i+4])/2], axis=0)


def rim_check(xyz, i, ray):
    # Projected circle from two opposing diameter pairs. A near circle has
    # an unstable tilt axis. Ignore it, and reject inconsistent normals.
    axes = np.stack((xyz[i+1]-xyz[i+3], xyz[i+2]-xyz[i+4]))[:, :2]
    _, d, vt = np.linalg.svd(axes)
    ratio = d[1]/max(d[0], 1e-8)
    if not .60 < ratio < .985:
        return ray, False
    axis = vt[1] * np.sqrt(1-ratio**2)
    if axis @ ray[:2] < 0:
        axis *= -1
    n = np.r_[axis, ratio]
    if ray @ n < .98:
        return ray, False
    return unit(.9*ray + .1*n), True


def eye_ray(xyz, model, pose, scale, eye):
    a, b, _, _, i = eye
    # Depth is relative. Radius is an explicit prior scaled by the subject's
    # median eye width. Derive the center behind the typical iris location.
    radius = .46*np.linalg.norm(model[b]-model[a])
    if radius < .04:
        return None
    origin = iris(model, i) - [0, 0, radius]
    anchor = (model[a]+model[b])/2
    center = (xyz[a]+xyz[b])/2 + scale*(pose @ (origin-anchor))
    xy = (iris(xyz, i)[:2]-center[:2])/(radius*scale)
    if xy @ xy > .88:
        return None
    ray = np.r_[xy, np.sqrt(1-xy@xy)]
    if ray @ pose[:, 2] < .84:
        return None
    ray, used = rim_check(xyz, i, ray)
    return center, ray, used


def convergence(a, b, u, v):
    # Only report a closest approach in relative units for forward rays.
    if u @ v > .998 or u @ v < .94:
        return None
    t, s = np.linalg.lstsq(np.stack((u, -v), axis=1), b-a, rcond=None)[0]
    if min(t, s) <= 0:
        return None
    miss = np.linalg.norm(a+t*u-b-s*v)
    if miss > .12:
        return None
    return {"distance": round(float((t+s)/2), 3), "miss": round(float(miss), 4)}


class RayFilter:
    """Scalar covariance random-walk Kalman update on an approximately unit ray."""
    def __init__(self):
        self.last = None

    def update(self, t, ray, noise):
        if self.last is None or not 0 < t-self.last <= 80 or ray @ self.ray < .99:
            self.ray, self.var = ray, noise
        else:
            prior = self.var + .0007*(t-self.last)/33
            gain = prior/(prior+noise)
            self.ray = unit(self.ray + gain*(ray-self.ray))
            self.var = (1-gain)*prior
        self.last = t
        return self.ray


def reconstruct(observations, gaze, scene):
    items = []
    for o in observations:
        cloud = o.pop("_cloud", None)
        valid = cloud is not None and o.get("head") and o.get("passes") not in ("conflict","head_conflict")
        items.append((o, normalized(cloud) if valid else None))
    reference = template_for(items)
    counts = {"meshHeads": 0, "meshPairs": 0, "meshConvergence": 0}
    if reference is None:
        return counts
    model, weights = reference
    scene["template"] = model.round(5).tolist()
    filters = [RayFilter(), RayFilter()]
    for (o, item), row in zip(items, gaze):
        if item is None:
            filters = [RayFilter(), RayFilter()]
            continue
        xyz, pose, camera = item
        fitted, scale, error = register(model, xyz, weights)
        if error > .085 or not .75 < scale < 1.25 or fitted[:, 2] @ pose[:, 2] < .95:
            filters = [RayFilter(), RayFilter()]
            continue
        head = rotation(.65*fitted + .35*pose)
        z = unit(camera)
        x = unit(np.cross([0, 1, 0], z))
        view = np.stack((x, np.cross(z, x), z))
        angles = yaw_pitch(view @ head[:, 2])
        result = o["mesh"] = {"head": [round(v, 3) for v in angles],
                              "rotation": (view @ head).round(5).tolist(),
                              "error": round(error, 5)}
        counts["meshHeads"] += 1
        if len(row) != 3 or (o.get("eyes") or {}).get("eyes_used") != 2 or any(
                o[k]["opening"] < .14 for k in ("left", "right")):
            filters = [RayFilter(), RayFilter()]
            continue
        rays = [eye_ray(xyz, model, head, scale, e) for e in EYES]
        if any(r is None for r in rays) or rays[0][1] @ rays[1][1] < .955:
            filters = [RayFilter(), RayFilter()]
            continue
        directions = []
        for k, f, (_, ray, used) in zip(("right","left"), filters, rays):
            noise = .0004 + error**2 + (o[k].get("center_error") or 0)**2
            directions.append(f.update(row[0], view @ ray, noise))
            result[k] = directions[-1].round(5).tolist()
            result[k+"Rim"] = used
        result["gaze"] = [round(v, 3) for v in yaw_pitch(unit(sum(directions)))]
        result["vergence"] = convergence(view @ rays[0][0], view @ rays[1][0], *directions)
        counts["meshPairs"] += 1
        counts["meshConvergence"] += int(result["vergence"] is not None)
    return counts
