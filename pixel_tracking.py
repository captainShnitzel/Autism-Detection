"""Local image evidence. Face landmarks define the ROI, never the dark center."""
import math

import cv2
import numpy as np


def dark_center(rgb, corners, *, preprocess=None):
    """Return an intensity centroid in a roll-normalized eye, or abstain."""
    a, b, upper, lower = corners
    axis = b - a
    width = math.hypot(*axis)
    if not 12 <= width <= rgb.shape[1] / 2:
        return None
    down = np.array([-axis[1], axis[0]])
    opening = float((lower - upper) @ down / width**2)
    if opening * width < 3 or not 0.12 <= opening <= 0.65:
        return None
    mid = (upper + lower) * 0.5
    center = (a + b) * 0.5
    y0 = float((mid - center) @ down / width**2)
    if abs(y0) > 0.28:
        return None
    # Use native pixels, excluding the eyelids and both corners. The estimator
    # is a pupil/iris proxy since the two may be inseparable at low resolution.
    height, cols = rgb.shape[:2]
    x, y = np.floor(mid - width * 0.6).astype(int)
    x2, y2 = np.ceil(mid + width * 0.6).astype(int)
    if x < 0 or y < 0 or x2 > cols or y2 > height:
        return None
    patch = cv2.cvtColor(rgb[y:y2, x:x2], cv2.COLOR_RGB2GRAY)
    if preprocess is not None:
        patch = preprocess(patch)
    yy, xx = np.ogrid[y:y2, x:x2]
    u = ((xx+0.5-center[0])*axis[0] + (yy+0.5-center[1])*axis[1])/width**2
    v = ((xx+0.5-center[0])*down[0] + (yy+0.5-center[1])*down[1])/width**2
    mask = (u/0.43)**2 + ((v-y0)/(opening*0.46))**2 <= 1
    values = patch[mask].astype(float)
    if values.size < 24:
        return None
    lo, hi = np.percentile(values, [10, 85])
    contrast = float(hi-lo)
    if contrast < 18:
        return None
    weights = np.clip((hi-values)/contrast, 0, 1)**3
    mass = weights.sum()
    if mass < 4 or mass > 0.75*values.size:
        return None
    cx = float(weights @ u[mask] / mass)
    cy = float(weights @ v[mask] / mass)
    spread = float(weights @ (u[mask]-cx)**2 / mass)**0.5
    if spread > 0.23 or abs(cx) > 0.34:
        return None
    quality = min(1,contrast/65) * min(1,width*opening/6) * min(1,mass/12)
    pos = (center + cx*axis + cy*down) / [cols,height]
    return dict(x=round(cx,5), y=round(cy,5), quality=round(quality,4),
                point=[round(float(z),6) for z in pos])


class ObjectTrack:
    """Track a nearby saturated region by centroid continuity. No semantic label."""
    def __init__(self):
        self.last = None

    def observe(self, rgb, origin, span, time):
        h,w = rgb.shape[:2]
        if span < 25:
            self.last = None
            return None
        # Search within a few interocular distances, at bounded resolution.
        x,y = np.maximum(0, origin-6*span).astype(int)
        x2,y2 = np.minimum([w,h],origin+6*span).astype(int)
        if min(x2-x,y2-y)<20:
            return None
        scale = min(1, 200/max(x2-x,y2-y))
        small = cv2.resize(rgb[y:y2,x:x2],None,fx=scale,fy=scale,interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(small,cv2.COLOR_RGB2HSV)
        mask = cv2.inRange(hsv,(0,135,75),(179,255,255))
        # Suppress skin-like orange hues. Avoid making a face itself a target.
        mask[(hsv[:,:,0]>4)&(hsv[:,:,0]<28)] = 0
        mask = cv2.morphologyEx(mask,cv2.MORPH_CLOSE,np.ones((5,5),np.uint8))
        _,_,stats,centers = cv2.connectedComponentsWithStats(mask)
        prev = self.last
        if prev and not 0 < time-prev[0] <= 120:
            prev = None
        choices=[]
        for area,pt in zip(stats[1:,4],centers[1:]):
            size = area/(span*scale)**2
            if not 0.12 <= size <= 6:
                continue
            xy = pt/scale + [x,y]
            dist = np.linalg.norm(xy-origin)/span
            if not 0.8 <= dist <= 6:
                continue
            jump = np.linalg.norm(xy-prev[1])/span if prev else 0
            choices.append((size/(1+dist+4*jump), xy, jump))
        if not choices:
            self.last = None
            return None
        _,xy,jump = max(choices,key=lambda c:c[0])
        start = prev[2] if prev and jump < 0.8 else time
        self.last = (time, xy, start)
        if time-start < 150:
            return None
        return [round(float(v),6) for v in xy/[w,h]]


class PixelTracker:
    def __init__(self, indices):
        self.index = {k:2*i+1 for i,k in enumerate(indices)}
        self.object = ObjectTrack()

    def measure(self, rgb, sample):
        if len(sample) != 1+2*len(self.index):
            self.object.last = None
            return {}
        h,w = rgb.shape[:2]
        coords = np.asarray(sample[1:]).reshape(-1,2)*[w,h]
        if not np.isfinite(coords).all():
            return {}
        def point(i):
            return coords[self.index[i]//2]
        right = [point(i) for i in (33,133,159,145)]
        left = [point(i) for i in (362,263,386,374)]
        r,l = (np.mean(c[:2],axis=0) for c in (right,left))
        origin = (l+r)/2
        span = math.hypot(*(l-r))
        target = self.object.observe(rgb,origin,span,sample[0])
        result = dict(right=dark_center(rgb,right),left=dark_center(rgb,left))
        if target:
            delta = np.array(target)*[w,h]-origin
            result.update(target=target, bearing=[float(v) for v in delta/np.linalg.norm(delta)])
        return result


def augment(path, samples, observations, indices, progress):
    """Use the final reconciled landmarks, including reverse-only recoveries."""
    import av
    tracker = PixelTracker(indices)
    slots = {s[0]:i for i,s in enumerate(samples)}
    turns = {90:cv2.ROTATE_90_COUNTERCLOCKWISE,180:cv2.ROTATE_180,270:cv2.ROTATE_90_CLOCKWISE}
    paired = targets = processed = 0
    with av.open(str(path)) as video:
        video.streams.video[0].cctx.thread_count = 4
        origin = (video.start_time or 0)/av.time_base
        for frame in video.decode(video=0):
            if frame.time is None:
                continue
            t = round((frame.time-origin)*1000)
            i = slots.pop(t,None)
            if i is None:
                continue
            if i%30 == 0:
                progress(t,90+int(9*i/len(samples)))
            rgb = frame.to_ndarray(format="rgb24")
            if frame.rotation%360 in turns:
                rgb = cv2.rotate(rgb,turns[frame.rotation%360])
            data = tracker.measure(rgb,samples[i])
            observations[i]["pixels"] = data
            processed += 1
            paired += int(bool(data.get("left") and data.get("right")))
            targets += int("target" in data)
    return dict(pixelFrames=processed, pixelPairs=paired, targetFrames=targets)
