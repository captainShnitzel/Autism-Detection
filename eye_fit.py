"""Fit two eye spheres in head coordinates and measure the lid aperture separately."""
import numpy as np

from angular_filter import axes
from gaze_features import CONTOURS, EYES
from mesh3d import iris


SIDES = ("right", "left")


def lid_profiles(clouds, eye):
    """Project an iris ellipse through two fitted lid curves. y increases downward."""
    a, b, _, _, index = eye
    upper, lower = CONTOURS[index]
    ids = [index, *range(index+1, index+5), *upper, *lower]
    axis = clouds[:, b, :2] - clouds[:, a, :2]
    width = np.linalg.norm(axis, axis=1)
    down = np.stack([axis[:,1], -axis[:,0]], axis=-1)
    transform = np.stack([axis, down], axis=-1)/np.maximum(width[:,None,None]**2,1.)
    xy = (clouds[:, ids, :2]-clouds[:, a:a+1, :2]) @ transform
    xy[:, :, 0] -= .5
    # Fit upper and lower lids independently. Keep the intercept relative to
    # the two corners, independent of where the moving iris lies.
    x, y = xy[:, 5:].reshape(len(xy),2,7,2).transpose(3,0,1,2)
    design = np.stack([x*x, x, np.ones_like(x)], axis=-1)
    trans = design.swapaxes(-2, -1)
    coef = np.linalg.solve(trans @ design + np.eye(3)*1e-6, trans @ y[...,None])[...,0]
    residual = np.sqrt(np.mean((np.sum(design*coef[:,:,None,:],axis=-1)-y)**2,axis=2)).max(axis=1)
    # Project two opposite rim diameters into ellipse axes. Integrate visible
    # vertical chords using the intersection with the fitted aperture.
    center = np.median(np.stack([xy[:,0], (xy[:,1]+xy[:,3])/2, (xy[:,2]+xy[:,4])/2]),axis=0)
    rim = (xy[:,1:3]-xy[:,3:5])*.5
    conic = rim.swapaxes(1,2) @ rim
    rx = np.sqrt(np.maximum(conic[:,0,0],1e-8))
    slope = conic[:,0,1]/rx
    ry = np.sqrt(np.maximum(conic[:,1,1]-slope**2,1e-8))
    fractions = (np.arange(32)+.5)/16-1
    u = center[:,0,None]+fractions*rx[:,None]
    v = center[:,1,None]+fractions*slope[:,None]
    h = np.sqrt(1-fractions**2)*ry[:,None]
    lids = (coef[:,:,0,None]*u[:,None,:]+coef[:,:,1,None])*u[:,None,:]+coef[:,:,2,None]
    top = np.maximum(v-h,lids[:,0])
    bottom = np.minimum(v+h,lids[:,1])
    visible = np.clip((bottom-top).clip(min=0).sum(axis=1)/(2*h.sum(axis=1)),0,1)
    valid = (width>=8) & (rx>.06) & (ry>.04) & (rx<.48) & (ry<.48) & (residual<=.045)
    return [dict(upper=round(float(c[0,2]),5), lower=round(float(c[1,2]),5),
                 upperBend=round(float(c[0,0]),4), lowerBend=round(float(c[1,0]),4),
                 visible=round(float(v),4)) if ok else None
            for c,v,ok in zip(coef, visible, valid)]


def geometry(record, eye):
    """Coordinates relative to the local eye socket, in template eye widths."""
    a,b,_,_,i = eye
    p = record["xyz"]
    origin = (p[a]+p[b])/2
    width = record["widths"][i]
    plane = iris(p,i)
    return origin, plane, width


def decode(params):
    # Parameters per eye: center xyz, iris-plane distance, rim radius, neutral yaw/pitch.
    c, d, r = params[:3], params[3], params[4]
    return c, d, r, axes(*params[5:]), np.hypot(d,r)


def optical_samples(subset, eye):
    """Observe projected iris geometry without treating predicted iris z as depth."""
    i = eye[-1]
    poses = np.stack([r["pose"] for r in subset])
    measured = []
    for rec in subset:
        anchor, pupil, width = geometry(rec, eye)
        measured.append((np.vstack([pupil,rec["xyz"][i+1:i+5]])-anchor)[:,:2]/width)
    xy = np.asarray(measured)
    rim = (xy[:,1:3]-xy[:,3:5])/2
    # The covariance of the two projected semidiameters is independent of
    # the unknown iris torsion.
    return poses, xy[:,0], rim.swapaxes(1,2) @ rim


def solve_pair(samples):
    """Bounded robust nonlinear least squares on projected center and shape."""
    init = []
    for poses, xy, conic in samples:
        # Regularize the least observable component (depth). The displacement
        # of a fixed neutral center over head rotations constrains its depth.
        a = poses[:,:2,:].reshape(-1,3)
        neutral = np.linalg.solve(a.T@a + np.diag([.01,.01,3]), a.T@xy.ravel())
        neutral = np.clip(neutral,[-.18,-.14,-.12],[.18,.14,.22])
        radius = np.sqrt(np.maximum(0,np.linalg.eigvalsh(conic)[:,1]))
        init.append([*neutral[:2],neutral[2]-.46,.46,np.clip(np.median(radius),.10,.38),0.,0.])
    init = np.array(init)
    if not np.isfinite(init).all():
        return None
    bounds = np.array([.12,.12,.18,.16,.09,.18,.18])
    low = np.maximum(init-bounds, [-.3,-.3,-.9,.30,.08,-.18,-.18])
    high = np.minimum(init+bounds, [.3,.3,-.08,.62,.42,.18,.18])

    def residual(x):
        q = x.reshape(2,7)
        components = []
        for row, (poses, xy, observed) in zip(q, samples):
            c, d, r, base, _ = decode(row)
            # Orthographic patch approximation for fitting. The online ray
            # intersection then uses the full camera when enabled.
            nxy = (xy - poses[:,:2,:] @ c)/d
            length2 = np.sum(nxy*nxy,axis=1)
            n = np.column_stack([nxy, np.sqrt(np.maximum(1-length2,0))])
            local = np.einsum("nji,nj->ni", poses, n)
            predicted = r*r*(np.eye(2)-nxy[:,:,None]*nxy[:,None,:])
            components.extend([(observed-predicted)/.018, np.maximum(length2-.88,0)/.035,
                               (np.median(local,axis=0)-base[:,2])/.025 * 3,
                               (local[:,:2]-base[:2,2])/.4])
        components.append((q-init)/[.05,.05,.09,.09,.04,.09,.09]*4)
        components.append((q[0]-q[1]*[-1,1,1,1,1,-1,1])/[.08,.06,.12,.05,.03,.15,.1]*3)
        return np.concatenate([c.ravel() for c in components])

    x = np.clip(init, low, high).ravel()
    damping = 1.
    for _ in range(16):
        e = residual(x)
        jac = np.stack([(residual(x+step)-e)/1e-5 for step in np.eye(len(x))*1e-5],axis=1)
        weights = 1/np.sqrt(1+e*e)
        jt = jac.T*weights
        step = np.linalg.solve(jt @ jac + damping*np.eye(len(x)), -jt @ e)
        trial = np.clip(x+step,low.ravel(),high.ravel())
        if np.sum(np.hypot(1,residual(trial))) < np.sum(np.hypot(1,e)):
            if np.linalg.norm(trial-x) < 1e-6:
                x = trial
                break
            x, damping = trial, max(.001,damping*.3)
        else:
            damping *= 8
    if not np.isfinite(x).all():
        return None
    return x.reshape(2,7)


def fit_eyes(records):
    anchors = []
    for rec in records:
        if rec is None or rec["error"] > .04 or abs(rec["yaw"]) > 25 or abs(rec["pitch"]) > 35:
            continue
        o = rec["obs"]
        if (o.get("eyes") or {}).get("eyes_used") != 2 or any(
                not rec[k] or rec[k]["visible"] < .44 or o[k]["opening"] < .24 or
                o[k]["status"] != "ok" or (o[k]["center_error"] or 0) > .05 for k in SIDES):
            continue
        anchors.append(rec)
    if len(anchors) < 40 or anchors[-1]["time"]-anchors[0]["time"] < 1500:
        return None
    if np.ptp([r["yaw"] for r in anchors]) < 8 and np.ptp([r["pitch"] for r in anchors]) < 8:
        return None
    subset = [anchors[i] for i in np.linspace(0,len(anchors)-1,min(len(anchors),180),dtype=int)]
    samples = [optical_samples(subset,eye) for eye in EYES]
    params = solve_pair(samples)
    if params is None:
        return None
    for row, (poses, xy, observed) in zip(params, samples):
        center, distance, r, _, _ = decode(row)
        offset = (xy - poses[:,:2,:] @ center)/distance
        if np.median(np.linalg.norm(offset,axis=1)) > .7 or not .10 < r < .40:
            return None
    return params, len(subset)
