"""Queue inspection and matching on the analysis workstation only."""
from contextlib import closing
import hashlib
from pathlib import Path
import re
import sqlite3
import threading

from projects import VIDEO_TYPES
from .records import check, demo_number


ORIGINALS = Path(r"C:\GazeData\Videos")
CLIP_ID = re.compile("[0-9a-f]{64}")


def queue_status(root):
    """Read active AND withdrawn entries without initializing a new queue."""
    db_path = root / "review.sqlite3"
    if not db_path.exists():
        return {}
    result = {}
    with closing(sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True, timeout=8)) as db:
        rows = db.execute("""SELECT id, enabled, json_extract(body, '$.alias'), media, size, modified
                             FROM clips ORDER BY rowid""")
        for key, active, alias, media, size, modified in rows:
            valid = False
            if CLIP_ID.fullmatch(key):
                path = (root / "playback" / (key + ".mp4")).resolve()
                if path == Path(media):
                    try:
                        info = path.stat()
                        valid = size > 0 and (info.st_size, info.st_mtime_ns) == (size, modified)
                    except OSError:
                        pass
            result[key] = dict(number=demo_number(alias), enabled=bool(active), playback=valid)
    return result


def find_originals(folder, wanted):
    """Scan only the local folder chosen by the host, keeping paths server-side."""
    check(folder.is_dir(), "Videos folder missing. Use Choose folder to locate the originals.")
    hits = {}
    if not wanted:
        return hits
    for path in folder.rglob("*"):
        if path.suffix.lower() not in VIDEO_TYPES or path.is_symlink() or not path.is_file():
            continue
        try:
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
        except OSError:
            continue
        if digest in wanted:
            hits[digest] = path
            if len(hits) == len(wanted):
                break
    return hits


class BatchSources:
    def __init__(self, projects, directory=ORIGINALS):
        self.projects = projects
        self.root = projects.directory.parent / "clinician"
        self.directory = directory
        self._found = {}
        self._lock = threading.Lock()

    def inventory(self):
        info = {}
        for key, item in self.projects.saved_projects():
            if item is None or not isinstance(item["analysis"], (dict, type(None))):
                info[key] = {"invalid": True}
                continue
            summary = item["analysis"] or {}
            info[key] = dict(linked=item["available"], face=bool(summary),
                             arms=bool(summary.get("limbs")), scene=bool(summary.get("sceneRun")))
        with self._lock:
            found = [key for key, path in self._found.items() if path.is_file()]
        return dict(projects=info, queue=queue_status(self.root), found=found)

    def find(self, ids, choose_folder=None):
        check(isinstance(ids, list) and all(isinstance(k, str) and CLIP_ID.fullmatch(k) for k in ids),
              "Check the recording IDs in the annotation file.")
        wanted = set(ids).difference(queue_status(self.root))
        if not wanted:
            return {"count": 0}
        folder = choose_folder() if choose_folder else self.directory
        if not folder:
            return {"cancelled": True}
        matches = find_originals(Path(folder), wanted)
        with self._lock:
            self._found.update(matches)
        return {"count": len(matches)}

    def link(self, key):
        with self._lock:
            source = self._found.get(key)
        check(source is not None and key not in queue_status(self.root),
              "No matching unqueued original. Refresh the list.", 409)
        return self.projects.open(str(source), expected_id=key)
