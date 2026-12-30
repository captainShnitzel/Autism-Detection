"""Synthetic data only. Terminate disposable writers at real SQLite boundaries."""
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid
from unittest.mock import patch

from clinician import recovery as r
from clinician.records import Store, freeze


def operation(revision=0):
    return dict(requestId=str(uuid.uuid4()), revision=revision,
                change=dict(action="add", event=dict(key="reach", startMs=125, endMs=150)))


class Recovery(unittest.TestCase):
    clip = "a"*64

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base/"clinician"
        self.store = Store(self.root)
        self.folder = self.root/r.FOLDER
        source = self.base/"video.mp4"
        source.write_bytes(b"synthetic")
        record = dict(id="P01",source="P",status="Marked",key="smile",startMs=20,endMs=70)
        self.store.queue(freeze(dict(projectId=self.clip, alias="Demo_1", frames=[0,34,66],
                                     durationMs=500, detector="0.2.31", aiRevision="2.1",
                                     records=[record]), self.clip), source)

    def crash(self, code, op):
        script = """import json, os, sys
from clinician.records import Store
from clinician import recovery
store=Store(sys.argv[1])
clip="a"*64
op=json.loads(sys.argv[2])
""" + code
        child = subprocess.run([sys.executable,"-c",script,str(self.root),json.dumps(op)],
                               cwd=Path(__file__).resolve().parents[1],timeout=20)
        self.assertEqual(child.returncode, 17)

    def test_abrupt_exit_inside_write_rolls_back(self):
        self.crash("""with store.db(True) as db:
    db.execute("UPDATE clips SET body='broken'")
    db.execute("PRAGMA cache_size=1")
    os._exit(17)
""",operation())
        self.assertEqual(Store(self.root).get(self.clip)["revision"], 0)
        self.assertEqual(r.verify(r.generations(self.folder)[0]),1)

    def test_abort_after_commit_before_publish_then_retry(self):
        op = operation()
        original = r.generations(self.folder)
        self.crash("""recovery.publish=lambda *_: os._exit(17)
store.save(clip,op,"one")
""",op)
        self.assertEqual(r.generations(self.folder), original)
        self.assertEqual(r.verify(original[0]),1)
        restarted = Store(self.root)
        restarted.export()
        state = restarted.save(self.clip,op,"one")
        self.assertEqual((state["revision"], len(state["manual"])), (1,1))
        self.assertEqual(len(r.generations(self.folder)),2)
        with restarted.db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM history").fetchone()[0],1)

    def test_recovery_preserves_roles_history_and_exports(self):
        self.store.save(self.clip,operation(),"one")
        self.store.save(self.clip,operation(),"two","supervisor","supervisor")
        self.store.save(self.clip,operation(1),"three","clinician","owner")
        backup = r.generations(self.folder)[0]
        self.store.path.write_bytes(b"broken")
        live = self.store.live.read_bytes()
        with self.assertRaises(sqlite3.DatabaseError):
            Store(self.root)
        self.assertEqual(self.store.live.read_bytes(),live)
        out = self.base/"staged"
        r.stage(backup,out)
        restored = Store(out)
        self.assertEqual(restored.get(self.clip)["revision"],2)
        self.assertEqual(restored.get(self.clip,"supervisor")["revision"],1)
        with restored.db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM review_history").fetchone()[0],3)
        paths = [restored.markers, restored.negatives, restored.corrections, restored.live]
        self.assertEqual(len({json.loads(p.read_text(encoding="utf8"))["snapshotId"] for p in paths}),1)
        with self.assertRaises(FileExistsError):
            r.stage(backup,self.root)
        self.assertEqual(self.store.path.read_bytes(),b"broken")

    def test_missing_or_truncated_primary_cannot_reset_project(self):
        self.store.path.unlink()
        for _ in range(2):
            with self.assertRaises(OSError):
                Store(self.root)
            self.store.path.touch()

    def test_damaged_latest_does_not_hide_previous(self):
        self.store.save(self.clip,operation(),"one")
        current, previous = r.generations(self.folder)
        current.write_bytes(b"bit rot")
        with self.assertRaises(OSError):
            r.stage(current,self.base/"invalid")
        self.assertFalse((self.base/"invalid").exists())
        self.assertEqual(r.verify(previous),1)

    def test_lost_secondary_then_retry_same_request(self):
        dest = self.base/"other"
        (self.root/"backup-drive.txt").write_text(str(dest),encoding="utf8")
        op = operation()
        with self.assertRaises(OSError):
            self.store.save(self.clip,op,"one")
        dest.mkdir()
        reply = self.store.save(self.clip,op,"one")
        self.assertEqual(len(reply["manual"]),1)
        self.assertEqual(r.verify(r.generations(dest)[0]),1)
        self.assertEqual(r.generations(dest)[0].name,r.generations(self.folder)[0].name)

    def test_disk_full_does_not_replace_previous(self):
        before = r.generations(self.folder)
        op = operation()
        with patch.object(r,"flush",side_effect=OSError("full")), self.assertRaises(OSError):
            self.store.save(self.clip,op,"one")
        self.assertEqual(r.generations(self.folder),before)
        self.assertEqual(r.verify(before[0]),1)
        self.assertEqual(self.store.save(self.clip,op,"one")["revision"],1)

    def test_rotation_and_startup_dedup(self):
        other = self.folder/"other.sqlite3"
        other.write_bytes(b"leave alone")
        with patch.object(r,"RECENT",3):
            for i in range(6):
                self.store.save(self.clip,operation(i),"one")
            files = r.generations(self.folder)
            self.store.export()
            self.assertEqual(r.generations(self.folder),files)
            self.assertEqual(len(files),3)
            self.assertTrue(all(r.verify(p)==1 for p in files))
        self.assertEqual(other.read_bytes(),b"leave alone")

    def test_identity_bound_key_survives_restart(self):
        from clinician.server import edit_key,recovery_secret
        def key(user="a",actor="owner",role="clinician",clip=self.clip,fingerprint="f"):
            return edit_key(recovery_secret(self.root),user,actor,role,clip,fingerprint)
        k = key()
        self.assertEqual(k,key())
        for change in [dict(user="b"),dict(actor="supervisor"),dict(role="owner"),
                       dict(clip="b"*64),dict(fingerprint="new")]:
            self.assertNotEqual(k,key(**change))


class ServiceTest(unittest.IsolatedAsyncioTestCase):
    async def test_browser_restart_after_storage_error(self):
        import httpx
        from clinician.server import service
        from contextlib import redirect_stdout
        from io import StringIO
        clip = "9"*64
        path = "/videos/"+clip
        base = "http://127.0.0.1:8766"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            f = root/"dummy.mp4"
            f.write_bytes(b"fake")
            Store(root).queue(freeze(dict(projectId=clip, alias="Demo_1", durationMs=500,
                    detector="0.2.31", aiRevision="2.1", frames=[0,34,66], records=[
                    dict(id="P01",source="P",status="Marked",key="smile",startMs=20,endMs=70)]),clip),f)
            request = operation()
            for attempt in range(2):
                app, auth = service(root,base)
                async with httpx.AsyncClient(base_url=base,transport=httpx.ASGITransport(app=app)) as client:
                    self.assertEqual((await client.get(path)).status_code,401)
                    self.assertEqual((await client.get("/pending.js")).status_code,200)
                    self.assertEqual((await client.get("/pending.key")).status_code,404)
                    client.headers["origin"]=base
                    await client.post("/invite",json={"token":auth.invite})
                    client.headers["x-review-csrf"]=(await client.get("/session")).json()["csrf"]
                    state=(await client.get(path)).json()
                    if attempt==0:
                        key=state["pendingKey"]
                        with patch.object(r,"flush",side_effect=OSError("full")), redirect_stdout(StringIO()):
                            self.assertEqual((await client.post(path,json=request)).status_code,503)
                    else:
                        self.assertEqual(key,state["pendingKey"])
                        updated=await client.post(path,json=request)
                        self.assertEqual(updated.status_code,200)
                        self.assertEqual(len(updated.json()["manual"]),1)
                        self.assertEqual(updated.json()["revision"],1)
            self.assertNotIn(key,(root/"reviews.json").read_text(encoding="utf8"))
