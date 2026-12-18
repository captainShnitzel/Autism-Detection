"""Rank moments that resemble one marked example in a fixed-camera recording.

Local feasibility tool only. There is no face identification, gaze estimate,
action unit classification, automatic smile count or diagnosis. The calibration
interval stays out of the ranked results. Nothing is sent to a remote service.
"""
import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import numpy as np


def decode_av(path, box):
    import av
    x, y, w, h = box
    with av.open(str(path)) as source:
        for frame in source.decode(video=0):
            if frame.time is None:
                raise ValueError("Missing frame timestamp")
            if getattr(frame, "rotation", 0) % 360:
                raise ValueError("Use an upright, unrotated video for this pilot")
            if frame.width < x+w or frame.height < y+h:
                raise ValueError("Search box outside the video")
            yield frame.time, frame.to_ndarray(format="rgb24")[y:y+h, x:x+w]


def decode_ffmpeg(path, box):
    # Keep the timestamp log in a temporary file to avoid blocking on stderr.
    x, y, w, h = box
    cmd = [shutil.which("ffmpeg") or "ffmpeg", "-nostdin", "-loglevel", "info",
           "-i", str(path.resolve()), "-map", "0:v:0", "-vf",
           f"crop={w}:{h}:{x}:{y}:exact=1,showinfo", "-fps_mode", "passthrough",
           "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    with tempfile.TemporaryFile() as log:
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=log) as proc:
            images = []
            while True:
                buf = proc.stdout.read(w*h*3)
                if not buf:
                    break
                if len(buf) != w*h*3:
                    raise ValueError("Truncated frame")
                images.append(luma(np.frombuffer(buf, dtype=np.uint8).reshape(h,w,3)))
            if proc.wait():
                raise ValueError("FFmpeg could not read the clip or crop")
        log.seek(0)
        times = [float(s) for s in re.findall(rb"\bpts_time:\s*([-0-9.eE+]+)", log.read())]
        if len(images) != len(times):
            raise ValueError("Frame and timestamp counts differ")
        return times, images


def luma(pixels):
    r, g, b = pixels.astype(np.float32).transpose(2, 0, 1)
    return r*.299+g*.587+b*.114


def decode(path, box, backend):
    if backend == "auto":
        try:
            import av  # noqa: F401
        except ImportError:
            backend = "ffmpeg"
        else:
            backend = "av"
    if backend == "ffmpeg":
        times, images = decode_ffmpeg(path, box)
    else:
        times, images = [], []
        for stamp, pixels in decode_av(path, box):
            times.append(stamp)
            images.append(luma(pixels))
    t = np.asarray(times, dtype=float)
    if len(t) < 8 or not np.isfinite(t).all() or (np.diff(t) <= 0).any():
        raise ValueError("Expected a clip with increasing timestamps")
    t -= t[0]
    return t, np.stack(images), backend


def blur(batch, sigma):
    radius = int(4*sigma + .5)
    x = np.arange(-radius, radius+1)
    k = np.exp(-.5*(x/sigma)**2)
    k /= k.sum()
    for axis in (1, 2):
        pads = [(0,0)]*3
        pads[axis] = (radius,radius)
        p = np.pad(batch, pads, mode="symmetric")
        out = np.zeros_like(batch)
        for i, value in enumerate(k.astype(np.float32)):
            part = [slice(None)]*3
            part[axis] = slice(i,i+batch.shape[axis])
            out += value*p[tuple(part)]
        batch = out
    return batch


def detail(batch):
    return blur(batch, .65) - blur(batch, 3.0)


def window_sums(batch, h, w):
    sums = np.pad(batch, ((0,0),(1,0),(1,0))).cumsum(1,dtype=np.float64).cumsum(2)
    return sums[:,h:,w:] - sums[:,:-h,w:] - sums[:,h:,:-w] + sums[:,:-h,:-w]


def similarity(images, templates):
    """Return best normalized correlation over all valid translations per template."""
    h, w = templates.shape[-2:]
    d = templates - templates.mean(axis=(1,2), keepdims=True)
    lengths = np.linalg.norm(d, axis=(1,2), keepdims=True)
    if (lengths < 1e-4).any():
        raise ValueError("A reference patch has no usable texture")
    d = d / lengths
    size = images.shape[-2:]
    # We keep only complete translations. Every circular wraparound sample
    # lies in the first h-1 rows or w-1 columns, which get discarded.
    kernel = np.fft.rfft2(d[:,::-1,::-1], s=size, axes=(-2,-1))
    for i in range(0, len(images), 32):
        batch = detail(images[i:i+32])
        energy = window_sums(batch*batch,h,w) - window_sums(batch,h,w)**2/(h*w)
        norm = np.sqrt(np.maximum(energy,1e-4*h*w))
        freq = np.fft.rfft2(batch)
        parts = []
        for j in range(0, len(d), 4):
            conv = np.fft.irfft2(freq[:,None]*kernel[None,j:j+4], s=size, axes=(-2,-1))
            corr = conv[:,:,h-1:,w-1:] / norm[:,None]
            parts.append(corr.max(axis=(-2,-1)))
        yield np.column_stack(parts)


def median7(series):
    windows = np.lib.stride_tricks.sliding_window_view(np.pad(series,3,mode="symmetric"),7)
    return np.median(windows,axis=-1)


def rank_windows(t, positive, contrast, start_at):
    step = np.median(np.diff(t))
    ends = np.minimum(np.r_[t[1:],t[-1]+step],t+.1)
    # Only work on the post-calibration section, splitting at missing data.
    out = []
    review = np.flatnonzero(t >= start_at)
    if not len(review):
        return []
    for seg in np.split(review, np.flatnonzero(np.diff(t[review])>.1)+1):
        a, b = median7(positive[seg]), median7(contrast[seg])
        margin = a-b
        good = np.flatnonzero((a>.50) & (margin>.05))
        if not len(good):
            continue
        groups = []
        for run in np.split(good,np.flatnonzero(np.diff(good)>1)+1):
            first,last = run[0],run[-1]
            if ends[seg[last]]-t[seg[first]] < .20-1e-4:
                continue
            if groups and t[seg[first]]-ends[seg[groups[-1][1]]] <= .33:
                groups[-1][1] = last
            else:
                groups.append([first,last])
        for first,last in groups:
            sl = slice(first,last+1)
            ids = seg[sl]
            weight = np.sum(np.maximum(0,margin[sl])*(ends[ids]-t[ids]))
            out.append(dict(start_s=round(float(t[ids[0]]),3),
                            end_s=round(float(ends[ids[-1]]),3),
                            rank_score=round(float(weight),6)))
    return sorted(out,key=lambda row: -row['rank_score'])


def analyze(t, images, patch, sample, example, review_from):
    x,y,w,h = patch
    if min(x,y)<0 or min(w,h)<4 or y+h>images.shape[1] or x+w>images.shape[2]:
        raise ValueError("Place the reference patch entirely inside the search box")
    if not (0 <= sample[0] <= example[0] < example[1] <= sample[1] <= review_from < t[-1]):
        raise ValueError("Enclose the example in the sampling interval and review later footage")
    centers = np.arange(sample[0]+.1,sample[1],.20)
    ids = np.unique([np.argmin(np.abs(t-k)) for k in centers]).astype(int)
    ids = ids[(t[ids]>=sample[0]) & (t[ids]<sample[1])]
    positive = (t[ids]>=example[0]) & (t[ids]<example[1])
    if not positive.any() or positive.all():
        raise ValueError("Select both example and comparison frames in the sampling interval")
    patches = detail(images[ids])[:,y:y+h,x:x+w]
    begin = np.searchsorted(t, review_from)
    if len(t) - begin < 2:
        raise ValueError("Leave at least two frames after the review start")
    scores = np.vstack(list(similarity(images[begin:], patches)))
    return rank_windows(t[begin:], scores[:,positive].max(1), scores[:,~positive].max(1), review_from)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("--region",type=int,nargs=4,required=True,metavar=("X","Y","W","H"))
    parser.add_argument("--patch",type=int,nargs=4,required=True,metavar=("X","Y","W","H"))
    parser.add_argument("--sample",type=float,nargs=2,required=True,metavar=("START","END"))
    parser.add_argument("--example",type=float,nargs=2,required=True,metavar=("START","END"))
    parser.add_argument("--review-from",type=float,required=True)
    parser.add_argument("--decoder",choices=["auto","av","ffmpeg"],default="auto")
    args = parser.parse_args()
    if not args.video.is_file():
        parser.error("Select a local video file")
    x,y,w,h = args.region
    px,py,pw,ph = args.patch
    if min(x,y)<0 or min(w,h)<4:
        parser.error("Use positive crop dimensions and nonnegative coordinates")
    if not (0<=px-x<=w-pw and 0<=py-y<=h-ph and min(pw,ph)>=4):
        parser.error("Both boxes use full-frame coordinates. The patch must be inside the region")
    try:
        t, frames, backend = decode(args.video,args.region,args.decoder)
        ranked = analyze(t,frames,(px-x,py-y,pw,ph),args.sample,args.example,args.review_from)
    except (OSError,ValueError,ImportError) as exc:
        parser.error(str(exc))
    print(json.dumps(dict(review_only=True,decoder=backend,frames=len(t),
                          review_from_s=args.review_from,candidates=ranked),indent=2))


if __name__=="__main__":
    main()
