"""Private, browser-playable files. Originals and detector inputs are never rewritten."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from projects import ProjectError
from .records import check, freeze, Store


def ffmpeg():
    folder = Path(__file__).resolve().parents[1]/".venv-clinician"/"Lib"/"site-packages"/"imageio_ffmpeg"/"binaries"
    exe = next(folder.glob("ffmpeg*.exe"),None)
    if exe:
        return str(exe)
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except (ImportError,RuntimeError):
        found = shutil.which("ffmpeg")
        if found:
            return found
    raise ProjectError("Run Start-Clinician.cmd once to install the video encoder.")


def encode(destination,args):
    destination.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent,suffix=".mp4",delete=False) as out:
        temp = Path(out.name)
    try:
        command = [ffmpeg(), "-nostdin", "-v", "error", "-y", *args, "-movflags", "+faststart", str(temp)]
        status = subprocess.run(command,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        check(not status.returncode and temp.stat().st_size>0, "Could not prepare playback. Check the source and disk space.")
        os.replace(temp,destination)
    finally:
        temp.unlink(missing_ok=True)


def playback(root, clip):
    return Path(root)/"playback"/(clip+".mp4")


def prepare(projects, clip):
    source, _, original = projects.video(clip)
    with source.open("rb") as stream:
        check(hashlib.file_digest(stream,"sha256").hexdigest()==clip,"Source changed. Reopen the recording.",409)
    dest = playback(projects.directory.parent/"clinician",clip)
    if not dest.exists():
        # Keep video presentation timestamps and the original audio timeline, including VFR.
        encode(dest,["-i",str(source),"-map","0:v:0","-map","0:a:0?","-map_metadata","-1",
                     "-map_chapters","-1","-vf","scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1",
                     "-c:v","libx264","-preset","veryfast","-crf","17","-pix_fmt","yuv420p",
                     "-g","30","-fps_mode","passthrough","-enc_time_base","1:90000",
                     "-maxrate","6M","-bufsize","8M","-c:a","aac","-b:a","128k"])
        if projects.video(clip)[2] != original:
            dest.unlink(missing_ok=True)
            raise ProjectError("The original changed during encoding.",409)
    return dest


def local_action(projects, clip, data):
    check(isinstance(data,dict))
    root = projects.directory.parent/"clinician"
    if data.get("action")=="withdraw":
        return Store(root).withdraw(clip)
    if data.get("action")=="prepare":
        prepare(projects,clip)
        return {"ready":True}
    check(data.get("action")=="queue")
    frozen = freeze(data,clip)
    return Store(root).queue(frozen, prepare(projects, clip), missing_only=data.get("missingOnly") is True)


def test_clip(root):
    path = Path(root)/"sample.mp4"
    encode(path,["-f","lavfi","-i","testsrc2=size=1280x720:rate=30:duration=20",
                 "-an","-c:v","libx264","-pix_fmt","yuv420p","-preset","veryfast","-g","30",
                 "-b:v","16M","-maxrate","16M","-minrate","16M","-bufsize","16M",
                 "-x264-params","nal-hrd=cbr:force-cfr=1"])
    with path.open("rb") as f:
        cid=hashlib.file_digest(f,"sha256").hexdigest()
    records = [
        dict(id="P01",source="P",status="Marked",key="smile",startMs=1900,endMs=4230),
        dict(id="A01",source="A",status="Likely",key="smile",startMs=2100,endMs=4500,original="test-1"),
        dict(id="P02",source="P",status="Marked",key="away",startMs=5710,endMs=8340),
        dict(id="A02",source="A",status="Visible",key="reach",startMs=9310,endMs=10450,original="test-2"),
        dict(id="A03",source="A",status="Unclear",key="gaze",startMs=11250,endMs=14100,original="test-3"),
        dict(id="P03",source="P",status="Marked",key="reach",startMs=15200,endMs=16700)]
    body=freeze(dict(projectId=cid,alias="Demo_0",durationMs=20000,frames=[round(i*1000/30) for i in range(600)],
                     records=records,detector="0.2.31",aiRevision="2.1"),cid)
    Store(root).queue(body,path)
