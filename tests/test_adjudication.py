"""Synthetic timeline checks and the real review/marker export path."""
from pathlib import Path
import json
import tempfile
import unittest
import uuid

from clinician.adjudication import PAIR_WINDOW, issues
from clinician.records import Store, freeze
from projects import ProjectError


def mark(name, key="smile", start=100, end=200, **extra):
    row = dict(id=name, key=key, startMs=start, endMs=end, source=name[0])
    if name.startswith("A"):
        row.update(status="Visible", original="test-" + name)
    else:
        row["status"] = "Marked"
    return {**row, **extra}


def event(key, start, end):
    return dict(key=key, startMs=start, endMs=end)


class Intersections(unittest.TestCase):
    def test_half_open_and_instant_edges(self):
        for start, end, expected in [(199, 205, 1), (200, 250, 0), (0, 100, 0),
                                     (100, 200, 1), (110, 111, 1), (0, 300, 1),
                                     (100, None, 1), (199, None, 1), (200, None, 0)]:
            with self.subTest(start=start, end=end):
                report = issues(dict(records=[mark("P01")], decisions={},
                                     manual=[dict(id="H1", **event("reach", start, end))]))
                self.assertEqual(report["overlapCount"], expected)
        for t in (99, 100, 101):
            marks = [mark("A01", end=None), mark("P02", start=t, end=None)]
            report = issues(dict(records=marks, decisions={}, manual=[]))
            self.assertEqual(report["overlapCount"], int(t == 100))

    def test_dense_clip_counts_past_the_visible_pairs(self):
        marks = [mark(f"P{i:04d}") for i in range(1000)]
        report = issues(dict(records=marks, decisions={}, manual=[]))
        self.assertEqual(report["overlapCount"], 499500)
        self.assertEqual(len(report["overlaps"]), PAIR_WINDOW)
        self.assertEqual(len(report["pendingIds"]), 1000)


class Adjudication(unittest.TestCase):
    key = "b" * 64

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Store(Path(folder.name))
        self.media = self.db.root / "local.mp4"
        self.media.write_bytes(b"playback")

    def queue(self, *rows):
        data = dict(projectId=self.key, alias="Demo_1", frames=[0, 30, 60], durationMs=1000,
                    records=list(rows), detector="0.2.31", aiRevision="2.1")
        self.db.queue(freeze(data, self.key), self.media)

    def change(self, action, target=None, role="clinician", **args):
        body = self.db.get(self.key, role)
        op = dict(requestId=str(uuid.uuid4()), revision=body["revision"],
                  change=dict(action=action, id=target, **args))
        return self.db.save(self.key, op, "fixture", role, role)

    def markers(self):
        return json.loads(self.db.markers.read_text(encoding="utf8"))["videos"]

    def live(self):
        return json.loads(self.db.live.read_text(encoding="utf8"))["videos"][0]

    def test_no_legacy_finish_bypass_or_automatic_winner(self):
        self.queue(mark("A01"), mark("P01", start=199))
        self.change("accept", "P01")
        with self.assertRaisesRegex(ProjectError, "Unreviewed"):
            self.change("finish", allowPending=True)
        self.change("accept", "A01")
        with self.assertRaisesRegex(ProjectError, "overlap"):
            self.change("finish", allowPending=True)
        self.assertEqual(self.markers(), [])
        self.assertEqual(self.live()["humanEvents"], [])
        self.assertFalse(self.live()["done"])
        self.assertEqual(self.db.get(self.key)["revision"], 2)
        self.change("resolve", "A01", other="P01", keep="P01", reason="duplicate")
        self.assertEqual(self.markers(), [])
        self.change("finish")
        self.assertEqual(self.markers()[0]["events"][0]["sourceIds"], ["P01"])
        self.assertEqual(self.live()["decisions"]["A01"]["action"], "reject")

    def test_manual_and_identical_detection_cannot_both_win(self):
        self.queue(mark("A01"))
        added = self.change("add", event=event("smile", 100, 200))
        manual = added["manual"][0]["id"]
        self.assertEqual(added["overlapCount"], 1)
        with self.assertRaises(ProjectError):
            self.change("resolve", manual, other="A01", keep="both")
        self.change("resolve", manual, other="A01", keep="A01")
        self.assertEqual(self.live()["manual"], [])
        self.assertEqual(self.live()["dismissedManual"][0]["id"], manual)
        self.assertEqual(self.change("restore", manual)["overlapCount"], 1)
        self.change("resolve", manual, other="A01", keep=manual, reason="duplicate")
        self.change("finish")
        self.assertEqual(self.markers()[0]["events"][0]["sourceIds"], [manual])
        self.assertNotIn("reviewer", self.db.markers.read_text())
        self.assertNotIn("local.mp4", self.db.markers.read_text())
        self.db.withdraw(self.key)
        self.assertEqual(self.markers(), [])
        self.assertFalse(self.live()["readyForUse"])

    def test_distinct_pair_requires_confirmation_and_edits_revoke_it(self):
        self.queue(mark("P01"))
        manual = self.change("add", event=event("gaze", 199, None))["manual"][0]["id"]
        self.change("accept", "P01")
        with self.assertRaises(ProjectError):
            self.change("finish")
        updated = self.change("resolve", manual, other="P01", keep="both")
        self.assertFalse(updated["overlapCount"])
        self.assertEqual(len(updated["confirmedPairs"]), 1)
        self.change("finish")
        self.assertEqual(len(self.markers()[0]["events"]), 2)
        self.change("reopen")
        self.assertEqual(self.markers(), [])
        revised = self.change("edit", manual, event=event("gaze", 140, 250))
        self.assertEqual(revised["overlapCount"], 1)
        self.assertEqual(revised["confirmedPairs"], [])
        self.change("resolve", "P01", other=manual, keep="both")
        reset = self.change("reset", "P01")
        self.assertEqual(reset["pendingIds"], ["P01"])
        self.assertEqual(reset["overlapCount"], 1)
        self.assertEqual(reset["confirmedPairs"], [])

    def test_three_indicators_require_three_pair_decisions(self):
        self.queue(mark("A01"), mark("P01", "reach"))
        manual = self.change("add", event=event("gaze", 150, 160))["manual"][0]["id"]
        self.assertEqual(self.live()["overlapCount"], 3)
        self.change("resolve", "A01", other="P01", keep="both")
        updated = self.change("resolve", manual, other="P01", keep="both")
        self.assertFalse(updated["pendingIds"])
        self.assertEqual(updated["overlapCount"], 1)
        with self.assertRaises(ProjectError):
            self.change("finish")
        self.change("resolve", manual, other="A01", keep="both")
        self.change("finish")
        self.assertEqual(len(self.markers()[0]["events"]), 3)

    def test_paired_correction_counts_once_and_keeps_both_original_ids(self):
        self.queue(mark("A01"), mark("P01"))
        self.change("edit", "P01", also="A01", event=event("smile", 320, 400))
        self.assertEqual(self.live()["overlapCount"], 0)
        m = self.change("add", event=event("reach", 360, 410))["manual"][0]["id"]
        self.assertEqual(self.live()["overlapCount"], 1)
        self.change("resolve", "P01", other=m, keep="both")
        self.change("finish")
        self.assertEqual(self.markers()[0]["events"][0],
                         dict(key="smile", startMs=320, endMs=400, durationMs=80, sourceIds=["A01","P01"]))
        self.change("reopen")
        self.change("reset", "A01")
        self.assertEqual(self.live()["confirmedPairs"], [])
        self.assertEqual(self.live()["pendingIds"], ["A01", "P01"])

    def test_no_pairing_outside_intersection_or_after_rejection(self):
        self.queue(mark("P01"), mark("P02", start=200, end=300), mark("A01", "gaze"))
        self.change("reject", "A01", reason="duplicate")
        for name, keep in [("P01", "both"), ("P02", "P01"), ("A01", "both"), ("X", "P01")]:
            with self.assertRaises(ProjectError):
                self.change("resolve", "P01", other=name, keep=keep)
        self.assertEqual(self.db.get(self.key)["revision"], 1)

    def test_legacy_finished_with_pending_or_conflict_becomes_editable(self):
        self.queue(mark("P01"), mark("A01"))
        self.change("accept", "P01")
        for pending in (True, False):
            with self.db.db(True) as db:
                body = json.loads(db.execute("SELECT body FROM clips").fetchone()[0])
                body.pop("confirmedPairs", None)
                body["done"] = True
                if not pending:
                    body["decisions"]["A01"] = {"action":"accept"}
                db.execute("UPDATE clips SET body=?", (json.dumps(body),))
            self.db.export()
            self.assertFalse(self.db.listing()[0]["done"])
            self.assertFalse(self.db.get(self.key)["done"])
            self.assertFalse(self.live()["done"])
            self.assertFalse(self.markers())
        self.change("reject", "A01", reason="duplicate")
        self.change("finish")
        self.assertTrue(self.live()["readyForUse"])

    def test_secondary_signoff_never_substitutes_for_primary(self):
        self.queue(mark("P01"), mark("A01", "gaze"))
        self.change("resolve", "A01", role="owner", other="P01", keep="both")
        self.change("finish", role="owner")
        self.assertFalse(self.markers())
        self.assertFalse(self.db.get(self.key)["confirmedPairs"])
        self.assertFalse(self.live()["additionalReviews"]["owner"]["readyForUse"])
        self.change("resolve", "A01", other="P01", keep="A01", reason="no_event")
        self.change("finish")
        self.assertEqual(len(self.markers()[0]["events"]), 1)
        self.assertEqual(len(self.live()["additionalReviews"]["owner"]["humanEvents"]), 2)

    def test_accepted_unclear_and_absent_do_not_add_search_markers(self):
        self.queue(mark("A01", status="Absent"), mark("A02", start=200, end=300, status="Unclear"))
        self.change("accept", "A01")
        self.change("accept", "A02")
        self.change("finish")
        self.assertEqual(self.markers()[0]["events"], [])
