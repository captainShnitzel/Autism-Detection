"""Multi-view expression evidence for a fixed side-view head region."""
import native_tasks
from pathlib import Path

PROFILE_VERSION = 2


def usable(view):
    return view[3] < .6 and view[4] < .5


def retry_views(views):
    # Two independent rotations must both be readable and quiet to stop.
    valid = [view for view in views if usable(view)]
    return len(valid) < 2 or any(view[1] >= .15 for view in valid)


def sample_profile(path, head, direction, model=None, progress=None):
    import av
    import cv2
    import mediapipe as mp
    from frame_pipeline import cadence, converted

    v = mp.tasks.vision
    model = model or Path(__file__).with_name("models") / "face_landmarker.task"
    opts = v.FaceLandmarkerOptions(
        base_options=native_tasks.options(model_asset_path=str(model)),
        running_mode=v.RunningMode.IMAGE, num_faces=2,
        min_face_detection_confidence=.25, min_face_presence_confidence=.4,
        output_face_blendshapes=True,
    )
    observations = []
    with av.open(str(path)) as source, v.FaceLandmarker.create_from_options(opts) as engine:
        for ms, rgb in converted(source,(source.start_time or 0)/ av.time_base, False, cadence(100)):
            if rgb is None:
                continue
            h,w=rgb.shape[:2]
            x,y=(head[0]+head[2])*w/2,(head[1]+head[3])*h/2
            side=max((head[2]-head[0])*w,(head[3]-head[1])*h)
            if progress and len(observations) % 25 == 0:
                duration = max(1, (source.duration or 0)/1000)
                progress(ms, min(98, 96+int(3*ms/duration)))
            views=[]
            for index, angle in enumerate((0, 45, 90, 15, 30, 60, 75)):
                if index >= 3 and not retry_views(views):
                    break
                warp=cv2.getRotationMatrix2D((x,y),-direction*angle,256/side)
                warp[:,2]+=[128-x,128-y]
                crop=cv2.warpAffine(rgb,warp,(256,256),borderMode=cv2.BORDER_REPLICATE)
                result=engine.detect(mp.Image(image_format=mp.ImageFormat.SRGB,data=crop))
                if len(result.face_landmarks)!=1:
                    continue
                pts=result.face_landmarks[0]
                if not all(.1<p.x<.9 and .1<p.y<.9 for p in [pts[1],pts[13],pts[14]]):
                    continue
                expr={b.category_name:b.score for b in result.face_blendshapes[0]}
                def maximum(key):
                    return round(max(expr[key+s] for s in ('Left','Right')),4)
                views.append([angle,maximum('mouthSmile'),maximum('eyeSquint'),maximum('eyeBlink'),
                              round(expr['jawOpen'],4)])
            observations.append([ms,views])
    return observations

def review_samples(rows, duration):
    """Look for repeated corner pull plus narrowing, without assigning AU6."""
    valid_ms = 0
    events, run = [], []

    def finish():
        if len(run) >= 3 and len(set().union(*(c[2] for c in run))) >= 2:
            events.append({"startMs":run[0][0], "endMs":run[-1][1], "method":"profile review"})
        run.clear()

    for i, (ms, views) in enumerate(rows):
        end = min(duration, ms+135, rows[i+1][0] if i+1<len(rows) else ms+100)
        valid = [v for v in views if usable(v)]
        if valid:
            valid_ms += max(0,end-ms)
        positive = {v[0] for v in valid if v[1]>=.2 and v[2]>=.25}
        if not positive or (run and ms!=run[-1][1]):
            finish()
        if positive and end>ms:
            run.append((ms,end,positive))
    finish()
    return {"candidates":events,"validMs":valid_ms,"version":PROFILE_VERSION}
