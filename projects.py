import hashlib
import json
import re
import sqlite3
import time
from contextlib import closing
from pathlib import Path


VIDEO_TYPES = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
}
END_REASONS = {"look-away", "unobservable", "cutoff"}
GAZE_REFERENCES = {"camera", "left", "right", "above", "below"}
SCHEMA = """
CREATE TABLE IF NOT EXISTS project (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    source TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    mtime_ns INTEGER NOT NULL,
    updated_ns INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    review_json TEXT
);
CREATE TABLE IF NOT EXISTS face_track (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    summary_json TEXT NOT NULL,
    track_gzip BLOB NOT NULL
);
"""


class ProjectError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def file_identity(path):
    metadata = path.stat()
    return metadata.st_size, metadata.st_mtime_ns


def validate_review(review):
    if not isinstance(review, dict):
        raise ProjectError("Expected review settings and intervals.")

    def integer(value, name, low, high):
        if type(value) is not int or not low <= value <= high:
            raise ProjectError(f"Invalid {name}.")
        return value

    duration = integer(review.get("durationMs"), "video duration", 1, 2**53 - 1)
    first = integer(review.get("startMs"), "range start", 0, duration - 1)
    last = integer(review.get("endMs"), "range end", first + 1, duration)
    rolling = integer(review.get("rollingMs"), "rolling window (1–600 seconds)", 1000, 600000)
    intervals = review.get("intervals")
    if not isinstance(intervals, list):
        raise ProjectError("Expected a list of gaze intervals.")

    validated = []
    previous_end = 0
    for interval in intervals:
        if not isinstance(interval, dict):
            raise ProjectError("Invalid gaze interval.")
        start = integer(interval.get("startMs"), "interval start", previous_end, duration - 1)
        end = integer(interval.get("endMs"), "interval end", start + 1, duration)
        observed = interval.get("startObserved")
        reason = interval.get("endReason")
        if type(observed) is not bool or not isinstance(reason, str) or reason not in END_REASONS:
            raise ProjectError("Select how the look started and ended.")
        validated.append({"startMs": start, "endMs": end,
                          "startObserved": observed, "endReason": reason})
        previous_end = end
    result = {"durationMs": duration, "startMs": first, "endMs": last,
              "rollingMs": rolling, "intervals": validated}
    if "gazeReference" in review:
        reference = review["gazeReference"]
        if not isinstance(reference, str) or reference not in GAZE_REFERENCES:
            raise ProjectError("Select a gaze reference.")
        result["gazeReference"] = reference
    return result


class Projects:
    def __init__(self, directory):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)

    def db(self, project_id, create=False):
        if not isinstance(project_id, str) or not re.fullmatch(r"[0-9a-f]{64}", project_id):
            raise ProjectError("Invalid project ID.")
        path = self.directory / f"{project_id}.sqlite3"
        if not create and not path.is_file():
            raise ProjectError("Project not found.", 404)
        connection = sqlite3.connect(path)
        connection.row_factory = sqlite3.Row
        return closing(connection)

    def open(self, supplied_path, *, expected_id=None):
        if not isinstance(supplied_path, str) or not supplied_path.strip():
            raise ProjectError("Select a local video file.")
        try:
            source = Path(supplied_path).expanduser().resolve(strict=True)
            if not source.is_file() or source.suffix.lower() not in VIDEO_TYPES:
                raise ProjectError("Select an MP4, M4V, MOV or WebM file.")
            identity = file_identity(source)
            if not identity[0]:
                raise ProjectError("The selected video is empty.")
            with source.open("rb") as stream:
                project_id = hashlib.file_digest(stream, "sha256").hexdigest()
            if identity != file_identity(source):
                raise ProjectError("The video changed while it was opening. Try opening it again.", 409)
        except (OSError, ValueError) as error:
            raise ProjectError("The video could not be opened at that path.", 404) from error

        if expected_id is not None and project_id != expected_id:
            raise ProjectError("The original changed. Locate it again before adding this demo.", 409)
        with self.db(project_id, create=True) as db:
            db.executescript(SCHEMA)
            with db:
                db.execute("""
                    INSERT INTO project (id, source, file_size, mtime_ns, updated_ns)
                    VALUES (1, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET source = excluded.source,
                        file_size = excluded.file_size, mtime_ns = excluded.mtime_ns,
                        updated_ns = excluded.updated_ns
                """, (str(source), *identity, time.time_ns()))
        return self.read(project_id)

    def metadata(self, project_id):
        with self.db(project_id) as db:
            row = db.execute("SELECT * FROM project WHERE id = 1").fetchone()
        if row is None:
            raise ProjectError("Project not found.", 404)
        return row

    def video(self, project_id):
        row = self.metadata(project_id)
        path = Path(row["source"])
        try:
            identity = file_identity(path)
        except OSError as error:
            raise ProjectError("Open the original video to reconnect it to this project.", 404) from error
        if identity != (row["file_size"], row["mtime_ns"]):
            raise ProjectError("The source file changed. Open it again to check its contents.", 409)
        return path, identity[0], identity

    def read(self, project_id):
        row = self.metadata(project_id)
        source = Path(row["source"])
        try:
            available = file_identity(source) == (row["file_size"], row["mtime_ns"])
        except OSError:
            available = False
        with self.db(project_id) as db:
            track = db.execute("SELECT summary_json FROM face_track WHERE id = 1").fetchone()
        return {"id": project_id, "name": source.name, "source": str(source),
                "available": available, "revision": row["revision"], "updatedNs": row["updated_ns"],
                "review": json.loads(row["review_json"]) if row["review_json"] else None,
                "analysis": json.loads(track["summary_json"]) if track else None}

    def saved_projects(self):
        """One damaged project must not block opening the others."""
        for path in self.directory.glob("*.sqlite3"):
            if not re.fullmatch(r"[0-9a-f]{64}", path.stem):
                continue
            try:
                project = self.read(path.stem)
            except (OSError, sqlite3.Error, ValueError, ProjectError, TypeError):
                project = None
            yield path.stem, project

    def recent(self):
        projects = [project for _, project in self.saved_projects() if project is not None]
        return [{key: item[key] for key in ("id", "name", "available")}
                for item in sorted(projects, key=lambda item: item["updatedNs"], reverse=True)]

    def save_review(self, project_id, revision, review):
        if type(revision) is not int or revision < 0:
            raise ProjectError("Invalid review revision.")
        validated = validate_review(review)
        with self.db(project_id) as db, db:
            updated = db.execute("""
                UPDATE project SET review_json = ?, revision = revision + 1, updated_ns = ?
                WHERE id = 1 AND revision = ?
            """, (json.dumps(validated), time.time_ns(), revision)).rowcount
            if updated != 1:
                raise ProjectError("This project was edited in another tab. Reopen it before saving.", 409)
        return {"revision": revision + 1, "review": validated}

    def save_track(self, project_id, summary, compressed_track):
        with self.db(project_id) as db, db:
            db.execute("""
                INSERT INTO face_track (id, summary_json, track_gzip) VALUES (1, ?, ?)
                ON CONFLICT(id) DO UPDATE SET summary_json = excluded.summary_json,
                    track_gzip = excluded.track_gzip
            """, (json.dumps(summary), compressed_track))

    def track(self, project_id):
        with self.db(project_id) as db:
            row = db.execute("SELECT track_gzip FROM face_track WHERE id = 1").fetchone()
        if row is None:
            raise ProjectError("There is no saved face track for this project.", 404)
        return row["track_gzip"]
