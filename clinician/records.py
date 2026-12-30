"""Only the loopback analysis app can publish clips. No public filesystem API."""
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from projects import ProjectError
from . import recovery
from .adjudication import blocked, decide_overlap, forget_pairs, issues, rejection
from .examples import TIMING_FIELDS, correction_examples, negative_examples

KEYS = ("gaze", "away", "smile", "reach", "au12", "au6", "gesture",
        "caregiverReach", "synchrony", "smileReview")
STATUSES = {"A": ("Visible", "Likely", "Absent", "Unclear"), "P": ("Marked", "Possible")}
RELEASE = "0.3.8"
PRIMARY = "clinician"
FULL_ROLES = ("supervisor", "owner")
REVIEW_FIELDS = ("revision", "manual", "decisions", "done", "updated", "reviewer",
                 "confirmedPairs", "dismissedManual")


def check(ok, message="Invalid review data.", status=400):
    if not ok:
        raise ProjectError(message, status)


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def compact(data):
    return json.dumps(data, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def interval(row, limit):
    check(isinstance(row, dict) and row.get("key") in KEYS)
    start, end = row.get("startMs"), row.get("endMs")
    check(type(start) is int and 0 <= start < limit, "Start is outside the clip.")
    check("endMs" in row and (end is None or type(end) is int and start < end <= limit),
          "End must follow start and lie inside the clip.")
    return dict(key=row["key"], startMs=start, endMs=end,
                durationMs=None if end is None else end-start)


def demo_number(alias):
    match = re.fullmatch(r"demo[_ -]?([0-9]{1,5})", str(alias), re.I)
    return int(match[1]) if match else None


def freeze(data, project_id):
    check(data.get("projectId") == project_id and re.fullmatch("[0-9a-f]{64}", project_id))
    duration = data.get("durationMs")
    check(type(duration) is int and 0 < duration < 86400000)
    frames = data.get("frames")
    check(isinstance(frames, list) and 0 < len(frames) <= 400000 and
          all(type(t) is int and 0 <= t < duration+150 for t in frames) and
          all(a <= b for a, b in zip(frames, frames[1:])), "Invalid source timestamps.")
    rows = data.get("records")
    check(isinstance(rows, list) and len(rows) <= 15000)
    ids, records = set(), []
    for r in rows:
        check(isinstance(r, dict))
        name, source = r.get("id"), r.get("source")
        check(source in ("A","P") and isinstance(name, str) and
              re.fullmatch(source+r"\d{2,6}", name) and name not in ids)
        ids.add(name)
        check(r.get("status") in STATUSES[source])
        item = dict(interval(r, duration), id=name, source=source, status=r["status"])
        if source == "A":
            check(isinstance(r.get("original"), str) and 0 < len(r["original"]) <= 200)
            item["original"] = r["original"]
        for k in TIMING_FIELDS:
            if r.get(k) is not None:
                check(type(r[k]) in (int, float) and 0 <= r[k] <= duration+150)
                item[k] = r[k]
        records.append(item)
    coverage = data.get("coverage", {})
    check(isinstance(coverage, dict) and all(k in KEYS and isinstance(v, list) and
          len(v) == 2 and all(isinstance(x, bool) for x in v) for k,v in coverage.items()))
    detector, revision = data.get("detector"), data.get("aiRevision")
    check(all(isinstance(s, str) and re.fullmatch(r"[0-9.]{1,20}", s) for s in (detector, revision)))
    label = data.get("alias", "")
    if not isinstance(label,str) or not re.fullmatch(r"(?i)demo[_ -]?\d{1,5}",label):
        label = "V-" + project_id[:8]
    result = dict(id=project_id, alias=label, durationMs=duration, frames=frames,
                  detector=detector, aiRevision=revision, records=records, coverage=coverage)
    if "sideViewExpressions" in data:
        check(data["sideViewExpressions"] in ("skipped", "unavailable"))
        result["sideViewExpressions"] = data["sideViewExpressions"]
    return result


def resolved(body):
    """Only explicit positive human decisions count. Keep a link to every source."""
    events = {}
    for item in body["records"]:
        d = body["decisions"].get(item["id"])
        if not d or d["action"] == "reject":
            continue
        if d["action"] == "accept" and item["status"] in ("Absent", "Unclear"):
            continue
        value = d.get("event",item)
        key = (value["key"],value["startMs"],value["endMs"])
        entry = events.setdefault(key, {**interval(value, body["durationMs"]), "sourceIds":[]})
        entry["sourceIds"].append(item["id"])
    for item in body["manual"]:
        key = (item["key"],item["startMs"],item["endMs"])
        entry = events.setdefault(key, {**interval(item, body["durationMs"]), "sourceIds":[]})
        entry["sourceIds"].append(item["id"])
    return sorted(events.values(),key=lambda r:r["startMs"])


def apply(body, change):
    check(isinstance(change,dict))
    action, target = change.get("action"), change.get("id")
    check("reason" not in change or action in ("reject", "resolve"),
          "Reasons apply only to rejected suggestions.")
    if action == "reopen":
        check(body["done"])
        body["done"] = False
        return
    check(not body["done"], "Reopen the review before editing.", 409)
    if action == "finish":
        report = issues(body)
        check(not report["pendingIds"], "Unreviewed suggestions remain.")
        check(not report["overlapCount"], "Resolve every overlap before finishing.")
        check(not report["negativeConflicts"], "A no-event decision conflicts with a confirmed event.")
        body["done"] = True
        return
    if action == "resolve":
        decide_overlap(body, change)
        return
    if action == "add":
        body["manual"].append(dict(interval(change.get("event"),body["durationMs"]),
                                   id="H"+uuid.uuid4().hex))
        return
    check(isinstance(target,str))
    if target.startswith("H"):
        if action == "restore":
            removed = body.get("dismissedManual", [])
            row = next((r for r in removed if r["id"] == target), None)
            check(row is not None)
            removed.remove(row)
            body["manual"].append(row)
            return
        row = next((r for r in body["manual"] if r["id"] == target), None)
        check(row is not None and action in ("edit","remove"))
        forget_pairs(body, {target})
        if action == "remove":
            body["manual"].remove(row)
        else:
            row.update(interval(change.get("event"),body["durationMs"]))
        return
    raw = {r["id"]:r for r in body["records"]}
    check(target in raw and action in ("accept", "edit", "reject", "reset"))
    decisions = body["decisions"]
    # Changing a paired annotation changes the single clinician event. Reset splits it.
    ids = decisions.get(target,{}).get("pair",[target])
    if action == "reset":
        forget_pairs(body, set(ids))
        for name in ids:
            decisions.pop(name,None)
        return
    decision = {"action":action}
    if action == "reject":
        decision = rejection(body, ids, change.get("reason"), kept=decisions.get(target, {}).get("keptId"))
    if action == "edit":
        decision["event"] = interval(change.get("event"),body["durationMs"])
        other = change.get("also")
        if other:
            check(isinstance(other,str) and other in raw and other not in decisions and len(ids)==1
                  and raw[other]["source"] != raw[target]["source"]
                  and raw[other]["key"] == raw[target]["key"],"Invalid second finding.")
            ids = [target,other]
    if len(ids)>1:
        check(action != "accept", "Reset a paired correction before accepting original times.")
        decision["pair"] = ids
    forget_pairs(body, set(ids))
    for name in ids:
        decisions[name] = decision


def atomic(path, data):
    temp = tempfile.NamedTemporaryFile("w",encoding="utf8",dir=path.parent,delete=False)
    try:
        with temp:
            json.dump(data,temp,ensure_ascii=False,allow_nan=False,indent=2)
            temp.write("\n")
            temp.flush()
            os.fsync(temp.fileno())
        for attempt in range(5):
            try:
                os.replace(temp.name,path)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(.08)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def review_export(body, enabled, primary):
    """Never expose draft intervals as finished human evidence."""
    report = issues(body)
    done = body["done"] and not blocked(report)
    return dict(report, done=done, readyForUse=bool(enabled and primary and done),
                humanEvents=resolved(body) if done and enabled else [])


class Store:
    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(exist_ok=True,parents=True)
        self.live = self.root/"reviews.json"
        self.markers = self.root/"validated-markers.json"
        self.negatives = self.root/"validated-negatives.json"
        self.corrections = self.root/"validated-corrections.json"
        self.path = self.root/recovery.DB
        previous = any(p.exists() for p in (self.live, self.markers, self.negatives, self.corrections,
                                            self.root/recovery.FOLDER))
        if previous and (not self.path.exists() or not self.path.stat().st_size):
            raise OSError("Review database missing or empty. Stop and run Restore-Clinician.cmd.")
        with self.db(create=not previous) as db:
            if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise sqlite3.DatabaseError("Review database damaged. Run Restore-Clinician.cmd.")
            if previous and not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='clips'").fetchone():
                raise OSError("Not a review database. Run Restore-Clinician.cmd.")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS clips(
                    id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, fingerprint TEXT NOT NULL,
                    body TEXT NOT NULL, media TEXT NOT NULL, size INTEGER NOT NULL, modified INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS history(
                    clip TEXT NOT NULL, request TEXT NOT NULL, revision INTEGER, reviewer TEXT NOT NULL,
                    at TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(clip,request));
                CREATE TABLE IF NOT EXISTS review_sets(
                    clip TEXT NOT NULL, role TEXT NOT NULL, progress TEXT NOT NULL,
                    PRIMARY KEY(clip,role));
                CREATE TABLE IF NOT EXISTS review_roles(
                    clip TEXT NOT NULL, request TEXT NOT NULL, review_role TEXT NOT NULL,
                    actor_role TEXT NOT NULL, PRIMARY KEY(clip,request));
                CREATE VIEW IF NOT EXISTS review_history AS
                    SELECT h.*,COALESCE(r.review_role,'clinician') AS review_role,r.actor_role
                    FROM history h LEFT JOIN review_roles r USING(clip,request);""")

    @contextmanager
    def db(self, write=False, *, create=False):
        # Do not silently re-create a missing database while the service is running.
        uri = self.path.resolve().as_uri() + ("?mode=rwc" if create else "?mode=rw")
        db = sqlite3.connect(uri, uri=True, timeout=12)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA synchronous=EXTRA")
            with db:
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def export(self):
        # Commit the audit record first. A fresh DB lock serializes concurrent writers
        # across both processes, even if a Windows file viewer temporarily blocks replace.
        with self.db(True) as db:
            recovery.snapshot(self.root)
            videos, validated, negatives, corrections = [], [], [], []
            for r in db.execute("SELECT body,enabled FROM clips ORDER BY rowid"):
                body = json.loads(r["body"])
                frames = body.pop("frames")
                enabled = bool(r["enabled"])
                video = dict(body, enabled=enabled, sourceFrameCount=len(frames),
                             **review_export(body, enabled, True))
                if video["readyForUse"]:
                    # One reviewed set per active clip. No drafts, other roles, paths or account IDs.
                    item = {k: video[k] for k in ("id", "alias", "durationMs", "sourceFrameCount",
                                                  "detector", "aiRevision", "revision")}
                    validated.append(dict(item, events=video["humanEvents"]))
                    rejected = negative_examples(body)
                    edits = correction_examples(body, video["humanEvents"])
                    if rejected:
                        negatives.append(dict(item, examples=rejected))
                    if edits:
                        corrections.append(dict(item, examples=edits))
                for review in db.execute("SELECT role,progress FROM review_sets WHERE clip=? ORDER BY role",
                                         (body["id"],)):
                    progress = json.loads(review["progress"])
                    state = {**body, **progress}
                    # Legacy secondary reviews have no pair confirmations of their own.
                    state["confirmedPairs"] = progress.get("confirmedPairs", [])
                    video.setdefault("additionalReviews", {})[review["role"]] = dict(
                        progress, **review_export(state, enabled, False))
                videos.append(video)
            units = "milliseconds, [startMs,endMs), null endMs means a point"
            # Consumers can detect an interrupted multi-file refresh by comparing snapshot IDs.
            meta = dict(release=RELEASE, units=units, snapshotId=uuid.uuid4().hex)
            for path, schema, clips in ((self.negatives, "gaze-validated-negatives/1", negatives),
                                        (self.corrections, "gaze-validated-corrections/1", corrections),
                                        (self.markers, "gaze-validated-markers/1", validated)):
                atomic(path, dict(meta, schema=schema, review=PRIMARY, videos=clips))
            atomic(self.live, dict(meta, schema="gaze-clinician/1", videos=videos))

    def queue(self, frozen, media, *, missing_only=False):
        clip = frozen["id"]
        digest = hashlib.sha256(compact(frozen).encode()).hexdigest()
        path = Path(media).resolve(strict=True)
        info = path.stat()
        check(path.is_file() and info.st_size>0)
        with self.db(True) as db:
            old = db.execute("SELECT * FROM clips WHERE id=?", (clip,)).fetchone()
            if missing_only:
                # Recheck under BEGIN IMMEDIATE, including withdrawals since the batch preview.
                check(not old, "This recording already has a queue entry. Refresh the list.", 409)
                number = demo_number(frozen["alias"])
                check(number, "Expected a numbered demo.")
                aliases = db.execute("SELECT json_extract(body, '$.alias') FROM clips")
                check(all(demo_number(row[0]) != number for row in aliases),
                      "Another recording already has this demo number.", 409)
            check(not old or old["fingerprint"]==digest,
                  "This clip already has a different source snapshot. Withdraw it and use a separate review directory for a new experiment.",409)
            if old:
                body = json.loads(old["body"])
                db.execute("UPDATE clips SET enabled=1,media=?,size=?,modified=? WHERE id=?",
                           (str(path),info.st_size,info.st_mtime_ns,clip))
            else:
                body = dict(frozen,revision=0,manual=[],decisions={},done=False,updated=stamp())
                db.execute("INSERT INTO clips VALUES(?,1,?,?,?,?,?)",
                           (clip,digest,compact(body),str(path),info.st_size,info.st_mtime_ns))
        self.export()
        return {"alias":body["alias"],"revision":body["revision"]}

    def withdraw(self, clip):
        with self.db(True) as db:
            db.execute("UPDATE clips SET enabled=0 WHERE id=?", (clip,))
        self.export()
        return {"withdrawn":True}

    @staticmethod
    def state(row, role):
        body = json.loads(row["body"])
        if role != PRIMARY:
            check(role in FULL_ROLES)
            # Only the frozen evidence is shared. Even a finished primary review
            # must open as a fresh review for a new participant.
            for k in REVIEW_FIELDS:
                body.pop(k,None)
            body.update(json.loads(row["progress"]) if row["progress"] else
                        dict(revision=0,manual=[],decisions={},done=False,updated=None))
        body.setdefault("confirmedPairs", [])
        body.setdefault("dismissedManual", [])
        # Older releases allowed completion with pending rows or unresolved overlaps.
        # Present those as editable drafts without discarding any decisions.
        if body["done"] and blocked(issues(body)):
            body["done"] = False
        return body

    def listing(self, role=PRIMARY):
        with self.db() as db:
            rows = db.execute("""SELECT c.body,s.progress FROM clips c LEFT JOIN review_sets s
                              ON c.id=s.clip AND s.role=? WHERE c.enabled=1 ORDER BY c.rowid""",(role,))
            return [{k:item[k] for k in ("id","alias","done","revision")}
                    for item in (self.state(row,role) for row in rows)]

    @staticmethod
    def read(db, clip, role=PRIMARY):
        row = db.execute("""SELECT c.*,s.progress FROM clips c LEFT JOIN review_sets s
                          ON c.id=s.clip AND s.role=? WHERE c.enabled=1 AND c.id=?""",(role,clip)).fetchone()
        check(row is not None, "Video is unavailable.",404)
        return row

    def get(self, clip, role=PRIMARY):
        return self.load_review(clip, role)[0]

    def load_review(self, clip, role):
        with self.db() as db:
            row = self.read(db,clip,role)
            body = self.state(row,role)
            return dict(body, **issues(body)), row["fingerprint"]

    def media(self, clip):
        with self.db() as db:
            row = self.read(db,clip)
            path = Path(row["media"])
            info = path.stat()
            check((info.st_size,info.st_mtime_ns)==(row["size"],row["modified"]),
                  "Playback file has changed.",409)
            return path

    def save(self, clip, data, reviewer, role=PRIMARY, actor=PRIMARY):
        check(actor==role or actor in FULL_ROLES,"Review access denied.",403)
        key = data.get("requestId")
        check(isinstance(key,str) and re.fullmatch("[a-f0-9-]{32,36}",key) and
              type(data.get("revision")) is int)
        payload = compact(data)
        with self.db(True) as db:
            body = self.state(self.read(db,clip,role),role)
            old = db.execute("SELECT * FROM review_history WHERE clip=? AND request=?", (clip,key)).fetchone()
            if old:
                check(old["reviewer"]==reviewer and old["payload"]==payload and old["review_role"]==role
                      and old["actor_role"] in (None,actor), "Operation ID was reused.",409)
            else:
                check(body["revision"]==data["revision"], "Another tab changed this clip.",409)
                apply(body,data.get("change"))
                body["revision"] += 1
                body.update(updated=stamp(),reviewer=reviewer)
                if role==PRIMARY:
                    db.execute("UPDATE clips SET body=? WHERE id=?", (compact(body),clip))
                else:
                    progress = {k:body[k] for k in REVIEW_FIELDS}
                    db.execute("INSERT OR REPLACE INTO review_sets VALUES(?,?,?)",(clip,role,compact(progress)))
                db.execute("INSERT INTO history VALUES(?,?,?,?,?,?)",
                           (clip,key,body["revision"],reviewer,body["updated"],payload))
                db.execute("INSERT INTO review_roles VALUES(?,?,?,?)",(clip,key,role,actor))
        self.export()
        return dict(body, **issues(body))
