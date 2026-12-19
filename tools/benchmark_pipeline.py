"""Run the real workers against a fresh local project. Never overwrite reviews."""
import argparse
import json
from pathlib import Path
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import Analysis
from face_analysis import MODEL_PATH
from projects import Projects
from load_monitor import LoadMonitor


def wait(read, project):
    while True:
        status = read(project)
        if status["phase"] == "ready":
            return status
        if status["phase"] != "running":
            raise RuntimeError(status.get("message","Worker did not start"))
        time.sleep(.1)


def benchmark(path, research=False):
    with tempfile.TemporaryDirectory(prefix="gaze-bench-") as folder:
        projects = Projects(Path(folder))
        key = projects.open(str(path.resolve()))["id"]
        app = Analysis(projects, MODEL_PATH)
        try:
            with LoadMonitor() as monitor:
                begin = time.perf_counter()
                app.start(key, force=True)
                app.start_movement(key, {"automatic": True, "force": True})
                if research:
                    app.start_scene(key, {"automatic": True})
                face = wait(app.status, key)["summary"]
                arms = wait(app.movement_status, key)["result"]
                result = wait(app.scene_status, key)["result"] if research else None
                end = time.perf_counter()
                if face["processed"] != arms["frames"]:
                    raise ValueError("Frame counts differ")
                record = dict(frames=face["processed"], wallSeconds=round(end-begin,3),
                              face=face["backend"], arms=arms["backend"],
                              cache=face.get("frameCache"), timings=face.get("timingsSeconds"),
                              admission=face.get("scheduler"), gpuExchanges=face.get("gpuExchanges"))
                if result:
                    record.update(sceneSeconds=result["elapsedSeconds"], actions=result.get("actionSources"),
                                  gaze=result["device"], providers=result.get("inference"),
                                  batches=result.get("gazeBatches"), yunet=result.get("yunet"))
            record["load"] = monitor.report()
            return record
        finally:
            if hasattr(app, "scheduler"):
                app.scheduler.close()
                app.frames.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("clips", type=Path, nargs="+")
    parser.add_argument("--research",action="store_true")
    args = parser.parse_args()
    for number, clip in enumerate(args.clips, 1):
        print(json.dumps(dict(clip=number, **benchmark(clip,args.research))), flush=True)
