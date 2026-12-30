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
                                     (100, 200, 0), (110, 111, 1), (0, 300, 1),
                                     (100, None, 1), (199, None, 1), (200, None, 0)]:
            with self.subTest(start=start, end=end):
                report = issues(dict(records=[mark("P01")], decisions={},
                                     manual=[dict(id="H1", **event("smile", start, end))]))
                self.assertEqual(report["overlapCount"], expected)
        for t in (99, 100, 101):
            marks = [mark("P01", end=None), mark("P02", start=t, end=None)]
            report = issues(dict(records=marks, decisions={}, manual=[]))
            self.assertEqual(report["overlapCount"], int(t == 100))

    def test_point_is_not_a_one_ms_interval(self):
        report = issues(dict(records=[mark("A01", end=None), mark("P01", end=101)],
                             decisions={}, manual=[]))
        self.assertEqual(report["overlapKinds"], ["timing"])

    def test_half_second_offset_is_a_conflict_even_at_benchmark_tolerance(self):
        for start, end in [(2500, 4500), (2000, 4001), (2001, 4000), (3999, 5000)]:
            with self.subTest(start=start, end=end):
                program = mark("P01", "au6", 2000, 4000)
                ai = mark("A01", "au6", start, end)
                report = issues(dict(records=[program, ai], decisions={}, manual=[]))
                self.assertEqual(report["overlaps"], [["P01", "A01"]])
                self.assertEqual(report["overlapKinds"], ["timing"])
                self.assertEqual(report["agreementIds"], [])

    def test_status_differences_are_not_agreements_or_false_direction_conflicts(self):
        for status in ["Absent","Unclear"]:
            rows = [mark("A01","gaze",status=status), mark("P01","gaze"), mark("P02","away")]
            result = issues(dict(records=rows, decisions={}, manual=[]))
            self.assertEqual(result["overlapKinds"], ["status", "direction"])
            self.assertEqual(result["agreementIds"], [])

    def test_linked_correction_keeps_both_sources_for_duplicates(self):
        rows = [mark("A01"), mark("P01"), mark("P02")]
        edit = dict(action="edit", pair=["A01", "P01"], event=event("smile",100,200))
        report = issues(dict(records=rows, decisions={"P01":edit,"A01":edit}, manual=[]))
        self.assertEqual(report["overlapKinds"], ["duplicate"])
        self.assertEqual(report["agreementIds"], [])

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

    def test_manual_and_shifted_detection_require_resolution(self):
        self.queue(mark("A01"))
        added = self.change("add", event=event("smile", 100, 201))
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

    def test_three_sources_exact_agreement_still_need_individual_decisions(self):
        self.queue(mark("P01", "au6"), mark("A01", "au6"))
        updated = self.change("add", event=event("au6",100,200))
        manual = updated["manual"][0]["id"]
        self.assertEqual(updated["overlapCount"], 0)
        self.assertCountEqual(updated["agreementIds"], ["P01","A01",manual])
        with self.assertRaises(ProjectError):
            self.change("resolve", manual, other="P01", keep=manual, reason="duplicate")
        self.change("accept","P01")
        with self.assertRaisesRegex(ProjectError,"Unreviewed"):
            self.change("finish")
        self.change("accept","A01")
        self.change("finish")
        item, = self.markers()[0]["events"]
        self.assertCountEqual(item["sourceIds"], ["P01","A01",manual])
        self.change("reopen")
        self.assertEqual(self.change("edit",manual,event=event("au6",101,200))["overlapCount"],2)

    def test_gaze_and_away_require_correction_despite_prior_confirmation(self):
        self.queue(mark("P01","gaze"))
        manual = self.change("add",event=event("away",199,None))["manual"][0]["id"]
        self.change("accept","P01")
        with self.db.db(True) as db:
            body = json.loads(db.execute("SELECT body FROM clips").fetchone()[0])
            body.update(confirmedPairs=[["P01", manual]], done=True)
            db.execute("UPDATE clips SET body=?", (json.dumps(body),))
        self.db.export()
        self.assertEqual(self.markers(),[])
        self.assertEqual(self.live()["overlapKinds"],["direction"])
        self.assertFalse(self.live()["done"])
        with self.assertRaises(ProjectError):
            self.change("resolve",manual,other="P01",keep="both")
        with self.assertRaises(ProjectError):
            self.change("finish")
        fixed = self.change("edit",manual,event=event("away",200,None))
        self.assertEqual(fixed["overlapCount"],0)
        self.change("finish")
        self.assertEqual(len(self.markers()[0]["events"]),2)

    def test_compatible_signals_keep_their_individual_times(self):
        self.queue(mark("A01","au6"), mark("P01","au12",110,240),
                   mark("P02","synchrony",110,200), mark("P03","smileReview",145,225,status="Possible"),
                   mark("P04","reach"), mark("A02","gaze"), mark("P05","caregiverReach",120,180))
        result = self.change("add",event=event("smile",150,210))
        self.assertEqual(result["overlapCount"],0)
        with self.assertRaises(ProjectError):
            self.change("resolve","A01",other="P01",keep="P01",reason="duplicate")
        for name in result["pendingIds"]:
            self.change("accept", name)
        self.change("finish")
        events = self.markers()[0]["events"]
        self.assertEqual(len(events),8)
        self.assertEqual({r["key"]:(r["startMs"],r["endMs"]) for r in events if r["key"] in ("au6","au12","smile")},
                         {"au6":(100,200), "au12":(110,240), "smile":(150,210)})

    def test_accepting_a_timing_disagreement_keeps_it_blocking_until_corrected(self):
        self.queue(mark("P01","au6",100,300),mark("A01","au6",101,301))
        self.change("accept","P01")
        self.change("accept","A01")
        with self.assertRaises(ProjectError):
            self.change("finish")
        edited = self.change("edit","A01",event=event("au6",100,300))
        self.assertEqual(edited["overlapCount"],0)
        self.change("finish")
        self.assertEqual(len(self.markers()[0]["events"]),1)

    def test_same_source_duplicate_cannot_be_accepted_twice(self):
        self.queue(mark("A01"),mark("A02"))
        self.change("accept","A01")
        updated = self.change("accept","A02")
        self.assertEqual(updated["overlapKinds"],["duplicate"])
        with self.assertRaises(ProjectError):
            self.change("finish")
        self.change("resolve","A01",other="A02",keep="A01",reason="duplicate")
        self.change("finish")
        self.assertEqual(len(self.markers()[0]["events"]),1)

    def test_paired_correction_counts_once_and_keeps_both_original_ids(self):
        self.queue(mark("A01"), mark("P01"))
        self.change("edit", "P01", also="A01", event=event("smile", 320, 400))
        self.assertEqual(self.live()["overlapCount"], 0)
        self.change("add", event=event("reach", 360, 410))
        self.assertEqual(self.live()["overlapCount"], 0)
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
        self.queue(mark("P01"), mark("A01", start=101))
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
        self.change("accept", "A01", role="owner")
        self.change("accept", "P01", role="owner")
        self.change("finish", role="owner")
        self.assertFalse(self.markers())
        self.assertFalse(self.db.get(self.key)["confirmedPairs"])
        self.assertFalse(self.live()["additionalReviews"]["owner"]["readyForUse"])
        self.change("accept", "A01")
        self.change("reject", "P01", reason="no_event")
        self.change("finish")
        self.assertEqual(len(self.markers()[0]["events"]), 1)
        self.assertEqual(len(self.live()["additionalReviews"]["owner"]["humanEvents"]), 2)

    def test_accepted_unclear_and_absent_do_not_add_search_markers(self):
        self.queue(mark("A01", status="Absent"), mark("A02", start=200, end=300, status="Unclear"))
        self.change("accept", "A01")
        self.change("accept", "A02")
        self.change("finish")
        self.assertEqual(self.markers()[0]["events"], [])
