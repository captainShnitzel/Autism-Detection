"""Second-stage geometric estimates. Only this module sees the transient point clouds."""
import numpy as np

from angular_filter import AngularFilter
from camera_fit import camera_basis, camera_for, line_of_sight, sphere_ray
from eye_fit import SIDES, decode, fit_eyes, geometry, lid_profiles
from gaze_features import EYES, yaw_pitch
from mesh3d import convergence, rotation, unit


def rounded(value):
    return None if value is None else round(float(value), 4)


def records_for(observations, clouds, model):
    records = []
    for o, cloud in zip(observations, clouds):
        mesh = o.get("mesh")
        if cloud is None or not mesh:
            records.append(None)
            continue
        xyz, matrix = cloud
        z = unit(-matrix[:3,3])
        x = unit(np.cross([0,1,0],z))
        view = np.stack((x, np.cross(z,x), z))
        pose = rotation(view.T @ mesh["rotation"])
        # The 3D outer-corner span gives a common scale even with unequal eye widths.
        span = np.linalg.norm(xyz[33]-xyz[263])/np.linalg.norm(model[33]-model[263])
        widths = {i: span*np.linalg.norm(model[b]-model[a]) for a,b,_,_,i in EYES}
        if min(widths.values()) < 8 or not np.isfinite(span):
            records.append(None)
            continue
        records.append(dict(obs=o, xyz=xyz, time=o["timestamp_ms"], pose=pose,
                            yaw=mesh["head"][0], pitch=mesh["head"][1], view=view,
                            error=mesh["error"], widths=widths, span=span))
    # Keep peak memory bounded when reviewing a long recording.
    valid = [r for r in records if r is not None]
    for j in range(0,len(valid),400):
        part = valid[j:j+400]
        xyz = np.stack([r["xyz"] for r in part]).astype(float)
        for eye, k in zip(EYES, SIDES):
            for rec, profile in zip(part, lid_profiles(xyz,eye)):
                rec[k] = profile
    return records


def socket_offsets(rec, fitted, camera):
    """Back-project each iris to a head-fixed tangent plane, independent of the lids."""
    pose = rec["pose"]
    if pose[2,2] < .55:
        return
    for k, eye, (center, distance, _, neutral, _) in zip(SIDES,EYES,fitted):
        profile = rec[k]
        if not profile:
            continue
        anchor, pupil, width = geometry(rec,eye)
        depth = (center + distance*neutral[:,2])[2]
        if camera:
            ray = line_of_sight(camera,pupil)
            origin = line_of_sight(camera,anchor)/width
            denom = ray @ pose[:,2]
            if abs(denom) < .25*camera["f"]:
                continue
            value = ray*((origin @ pose[:,2]+depth)/denom)-origin
            offset = (pose.T @ value)[:2]
        else:
            offset = np.linalg.solve(pose[:2,:2],(pupil-anchor)[:2]/width-pose[:2,2]*depth)
        if np.max(abs(offset)) < .5:
            profile["iris"] = offset.round(5).tolist()


def measure_pair(rec, fitted, camera, view, pose, use_lids):
    o = rec["obs"]
    if (o.get("eyes") or {}).get("eyes_used") != 2:
        return None
    result = []
    for k, eye, (center, distance, _, neutral, _) in zip(SIDES,EYES,fitted):
        evidence = rec[k]
        if (o[k]["status"] != "ok" or o[k]["opening"] < .14 or
                (use_lids and (not evidence or evidence["visible"] < .23))):
            return None
        anchor, pupil, width = geometry(rec,eye)
        if camera:
            origin = line_of_sight(camera,anchor)/width + pose @ center
            ray = sphere_ray(origin, line_of_sight(camera,pupil),distance)
        else:
            # Orthographic ablation for deterministic regression checks.
            origin = (anchor-rec["xyz"][1])/width + pose @ center
            xy = ((pupil-anchor)[:2]/width-(pose@center)[:2])/distance
            ray = None if xy @ xy > .88 else np.r_[xy,np.sqrt(1-xy@xy)]
        if ray is None:
            return None
        local_ray = neutral.T @ pose.T @ ray
        if local_ray[2] < .84:
            return None
        visibility = evidence["visible"] if use_lids else .65
        sigma = 1. + 38*rec["error"] + 18*(o[k]["center_error"] or 0) + 5*max(0.,.65-visibility)
        result.append((unit(local_ray), view @ origin * (width/rec["span"]), sigma))
    if result[0][0] @ result[1][0] < .955:
        return None
    return result


def run_model(observations, gaze, scene, clouds, size, *, perspective=True, filtering=True, lids=True):
    """Keep the previous model unchanged for direct comparison on the same track."""
    counts = dict(calibratedHeads=0, calibratedPairs=0, fitSamples=0)
    if "template" not in scene:
        return counts
    template = np.asarray(scene["template"])
    if np.linalg.norm(template[33]-template[263]) < .1:
        return counts
    records = records_for(observations, clouds, template)
    fit = fit_eyes(records)
    if fit is None:
        scene["fitStatus"] = "Insufficient usable eye or pose variation"
        return counts
    params, counts["fitSamples"] = fit
    fitted = [decode(row) for row in params]
    scene["eyes"] = {}
    for k, (center, distance, radius, neutral, sphere) in zip(SIDES, fitted):
        scene["eyes"][k] = dict(center=center.round(5).tolist(), radius=rounded(sphere),
                               irisRadius=rounded(radius), depth=rounded(distance),
                               neutral=neutral[:,2].round(5).tolist())
    camera = camera_for(records, template, *size) if perspective else None
    scene["camera"] = camera
    head_filter = AngularFilter(head=True)
    eyes = [AngularFilter(),AngularFilter()]
    for rec, row in zip(records,gaze):
        if rec is None:
            for tracker in (head_filter,*eyes):
                tracker.reset()
            continue
        t, o, xyz = rec["time"], rec["obs"], rec["xyz"]
        view = camera_basis(camera, (xyz[33]+xyz[263])/2) if camera else rec["view"]
        pose = rec["pose"]
        if filtering:
            pose = head_filter.head_pose(t,pose, .55 + 24*rec["error"])
        head = view @ pose
        model = o["fitted"] = dict(head=[rounded(v) for v in yaw_pitch(head[:,2])],
                                   rotation=head.round(5).tolist(), error=rec["error"],
                                   lids={s:rec[s] for s in SIDES}, headSpeed=rounded(head_filter.speed))
        counts["calibratedHeads"] += 1
        socket_offsets(rec,fitted,camera)
        # Use the instantaneous head pose for unprojection to avoid injecting
        # filter latency into the eye rotation. Apply the filtered pose afterwards.
        pair = measure_pair(rec,fitted,camera,view,rec["pose"],lids) if len(row)==3 else None
        if pair is None:
            for tracker in eyes:
                tracker.reset()
            continue
        rays = []
        for k, (local, _, sigma), tracker in zip(SIDES,pair,eyes):
            if filtering:
                local = tracker.update(t,local,sigma)
            ray = head @ local
            model[k] = ray.round(5).tolist()
            model[k+"Speed"] = rounded(tracker.speed)
            rays.append(ray)
        model["gaze"] = [rounded(v) for v in yaw_pitch(unit(sum(rays)))]
        model["vergence"] = convergence(pair[0][1],pair[1][1],*rays)
        model["sigma"] = rounded(max(tracker.sigma for tracker in eyes)) if filtering else None
        counts["calibratedPairs"] += 1
    return counts
