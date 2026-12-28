"""Only local, generated fixtures. No media tools or models required."""
import hashlib
from http.client import HTTPConnection
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

from app import ReviewServer
from clinician.batch import BatchSources, queue_status
from clinician.media import local_action, playback
from clinician.records import Store, freeze
from projects import ProjectError, Projects


def snapshot(key, alias="Demo_5"):
    return dict(projectId=key, alias=alias, detector="0.2.31", aiRevision="2.1",
                durationMs=2000, frames=[0, 40, 80], records=[
                    dict(id="P01", source="P", key="reach", status="Marked", startMs=120, endMs=250)])


class BatchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name) / "local data"
        self.folder = root / "originals"
        self.folder.mkdir(parents=True)
        self.projects = Projects(root / "projects")
        self.batch = BatchSources(self.projects, self.folder)
        self.clip = self.folder / "private-name.mp4"
        self.clip.write_bytes(b"fixture")
        self.key = hashlib.sha256(self.clip.read_bytes()).hexdigest()
        self.dest = playback(self.batch.root, self.key)

    def test_discovery_is_read_only_and_checks_contents_again_on_link(self):
        self.assertEqual(self.batch.inventory(), dict(projects={}, queue={}, found=[]))
        self.assertEqual(self.batch.find([self.key]), {"count": 1})
        self.assertEqual(self.batch.inventory(), dict(projects={}, queue={}, found=[self.key]))
        self.assertFalse(self.batch.root.exists())
        self.clip.write_bytes(b"changed")
        with self.assertRaisesRegex(ProjectError, "original changed"):
            self.batch.link(self.key)
        self.assertEqual(list(self.projects.directory.iterdir()), [])

    def test_relink_by_content_preserves_saved_measurements(self):
        self.projects.open(str(self.clip))
        summary = {"limbs": {"frames": 3}, "sceneRun": {"frames": 3}}
        self.projects.save_track(self.key, summary, b"track")
        folder = self.folder / "nested"
        folder.mkdir()
        renamed = self.clip.rename(folder / "סרטון.MOV")
        self.clip.write_bytes(b"same name, other recording")
        self.assertFalse(self.batch.inventory()["projects"][self.key]["linked"])
        self.assertEqual(self.batch.find([self.key], lambda: self.folder), {"count": 1})
        self.assertFalse(self.projects.read(self.key)["available"])
        self.assertEqual(self.batch.link(self.key)["analysis"], summary)
        self.assertEqual(self.projects.video(self.key)[0], renamed.resolve())
        info = self.batch.inventory()
        self.assertEqual(info["projects"][self.key], dict(linked=True, face=True, arms=True, scene=True))
        self.assertNotIn(str(self.folder), str(info))

    def test_bad_project_does_not_block_the_next_clip(self):
        self.projects.open(str(self.clip))
        bad = "b" * 64
        (self.projects.directory / (bad + ".sqlite3")).write_bytes(b"broken")
        self.assertEqual(self.batch.inventory()["projects"][bad], {"invalid": True})
        self.assertEqual([p["id"] for p in self.projects.recent()], [self.key])

    def test_only_explicit_matches_can_be_opened(self):
        self.assertEqual(self.batch.find([self.key], lambda: ""), {"cancelled": True})
        with self.assertRaises(ProjectError):
            self.batch.find(["../originals"])
        with self.assertRaises(ProjectError):
            self.batch.link(self.key)
        self.assertFalse(self.batch.root.exists())

    def assign(self):
        self.dest.parent.mkdir(parents=True)
        self.dest.write_bytes(b"playback")
        store = Store(self.batch.root)
        with patch("clinician.media.prepare", return_value=self.dest):
            local_action(self.projects, self.key, dict(snapshot(self.key), action="queue", missingOnly=True))
        return store

    def test_playback_check_and_withdrawal(self):
        store = self.assign()
        self.assertEqual(queue_status(store.root), {self.key: dict(number=5, enabled=True, playback=True)})
        self.dest.write_bytes(b"replaced playback")
        self.assertFalse(queue_status(store.root)[self.key]["playback"])
        self.dest.unlink()
        store.withdraw(self.key)
        self.assertEqual(queue_status(store.root), {self.key: dict(number=5, enabled=False, playback=False)})
        self.assertEqual(self.batch.find([self.key]), {"count": 0})

    def test_concurrent_review_or_withdrawal_survives_batch(self):
        self.batch.find([self.key])
        store = self.assign()
        for role in ["clinician", "owner"]:
            edit = dict(revision=0, requestId=str(uuid.uuid4()), change=dict(action="accept", id="P01"))
            store.save(self.key, edit, "tester", role, role)
        original = [store.get(self.key, role) for role in ["clinician", "owner"]]
        for withdraw in [False, True]:
            if withdraw:
                store.withdraw(self.key)
            export = store.live.read_bytes()
            with self.assertRaises(ProjectError):
                self.batch.link(self.key)
            with patch("clinician.media.prepare", return_value=self.dest), self.assertRaises(ProjectError) as error:
                local_action(self.projects, self.key, dict(snapshot(self.key), action="queue", missingOnly=True))
            self.assertEqual(error.exception.status, 409)
            self.assertEqual(store.live.read_bytes(), export)
        self.assertEqual(store.listing(), [])
        # Deliberate, single-clip reactivation remains available.
        store.queue(freeze(snapshot(self.key), self.key), self.dest)
        self.assertEqual([store.get(self.key, role) for role in ["clinician", "owner"]], original)

    def test_batch_cannot_reuse_a_demo_number(self):
        store = self.assign()
        other = "e" * 64
        for label in ["DEMO-05", "demo 5", "Demo_005"]:
            with self.assertRaisesRegex(ProjectError, "demo number"):
                store.queue(freeze(snapshot(other, label), other), self.dest, missing_only=True)
        self.assertEqual(len(store.listing()), 1)

    def test_host_only_routes(self):
        with patch("app.FramePool"), patch("app.scheduler.Scheduler"), ReviewServer(self.projects, Path("unused"), 0) as server:
            server.batch.directory = self.folder
            thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
            thread.start()
            client = HTTPConnection(*server.server_address, timeout=4)

            def call(route, body=None, origin=None):
                headers = {"Content-Type": "application/json"}
                if origin:
                    headers["Origin"] = origin
                client.request("GET" if body is None else "POST", "/api/batch/" + route,
                               None if body is None else json.dumps(body), headers)
                response = client.getresponse()
                return response.status, json.loads(response.read())

            try:
                self.assertEqual(call("queue"), (200, {}))
                form = {"ids": [self.key], "browse": True}
                with patch("app.select_video", return_value=str(self.folder)) as picker:
                    self.assertEqual(call("find", form)[0], 403)
                    self.assertEqual(call("find", form, "https://other.example")[0], 403)
                    picker.assert_not_called()
                    self.assertEqual(call("find", form, server.origin), (200, {"count": 1}))
                    picker.assert_called_once_with(folder=True)
                self.assertEqual(call("inventory")[1], dict(projects={}, queue={}, found=[self.key]))
                self.assertEqual(call("link?id=" + self.key, {})[0], 403)
                self.assertEqual(call("link?id=" + self.key, {}, server.origin)[1]["id"], self.key)
                self.assertFalse(self.batch.root.exists())
            finally:
                client.close()
                server.shutdown()
                thread.join()
