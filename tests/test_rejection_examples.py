"""Check the private examples against saved decisions, including upgrades and retries."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import uuid

from clinician.records import Store, atomic, freeze
from projects import ProjectError


def event(start=100, end=300, key="smile"):
    return dict(startMs=start, endMs=end, key=key)


def finding(name, *args, **extra):
    row = dict(event(*args), id=name, source=name[0], status="Marked")
    if name.startswith("A"):
        row.update(status="Visible", original="source-" + name)
    return {**row, **extra}


class Examples(unittest.TestCase):
    clip = "c" * 64

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Store(folder.name)
        self.media = Path(folder.name) / "example.mp4"
        self.media.write_bytes(b"fixture")
        self.outputs = (self.db.markers, self.db.negatives, self.db.corrections)

    def queue(self, *rows):
        self.frozen = freeze(dict(projectId=self.clip, alias="Demo_1", frames=[0, 30, 60],
                                  durationMs=1000, records=list(rows), detector="0.2.31",
                                  aiRevision="2.1"), self.clip)
        self.db.queue(self.frozen, self.media)

    def change(self, action, name=None, role="clinician", **kwargs):
        request = dict(revision=self.db.get(self.clip, role)["revision"], requestId=str(uuid.uuid4()),
                       change=dict(action=action, id=name, **kwargs))
        return self.db.save(self.clip, request, "test-reviewer", role, role)

    def videos(self, path):
        return json.loads(path.read_text(encoding="utf8"))["videos"]

    def snapshot_ids(self):
        return {json.loads(path.read_text(encoding="utf8"))["snapshotId"]
                for path in (*self.outputs, self.db.live)}

    def assert_unpublished(self):
        for path in self.outputs:
            self.assertEqual(self.videos(path), [])

    def test_reasons_are_retained_but_only_explicit_absences_become_negatives(self):
        reasons = dict(A01="no_event", P02="wrong_timing", A03="wrong_type",
                       P04="duplicate", P05="insufficient_evidence")
        self.queue(*(finding(k) for k in reasons))
        for name, reason in reasons.items():
            self.change("reject", name, reason=reason)
        self.assert_unpublished()
        self.change("finish")
        clip = self.videos(self.db.live)[0]
        self.assertTrue(clip["readyForUse"])
        self.assertEqual({k: d["reason"] for k, d in clip["decisions"].items()}, reasons)
        self.assertEqual(self.videos(self.db.markers)[0]["events"], [])
        self.assertEqual(self.videos(self.db.corrections), [])
        video, = self.videos(self.db.negatives)
        self.assertEqual((video["id"], video["revision"], video["detector"], video["aiRevision"]),
                         (self.clip, 6, "0.2.31", "2.1"))
        example, = video["examples"]
        self.assertEqual(example, dict(event(), durationMs=200, reason="no_event",
                                       predictions=[dict(finding("A01"), durationMs=200)]))
        self.assertEqual(len(self.snapshot_ids()), 1)
        for path in self.outputs:
            contents = path.read_text(encoding="utf8")
            for private in ("test-reviewer", self.media.name, "requestId"):
                self.assertNotIn(private, contents)

    def test_bad_or_missing_reason_never_commits_half_a_resolution(self):
        self.queue(finding("A01"), finding("P01", 105, 200, "smile"))
        for extra in ({}, {"reason": None}, {"reason": "other"}, {"reason": []},
                      {"reason": {}}, {"reason": "incorrect_status"}):
            with self.assertRaises(ProjectError):
                self.change("reject", "A01", **extra)
            with self.assertRaises(ProjectError):
                self.change("resolve", "A01", other="P01", keep="P01", **extra)
        with self.assertRaises(ProjectError):
            self.change("accept", "A01", reason="no_event")
        with self.assertRaises(ProjectError):
            self.change("resolve", "A01", other="P01", keep="both", reason="duplicate")
        self.assertEqual(self.db.get(self.clip)["revision"], 0)
        self.assertEqual(self.db.get(self.clip)["decisions"], {})

    def test_uncertain_or_absent_findings_are_never_false_positives(self):
        self.queue(finding("A01", status="Absent"), finding("A02", status="Unclear"),
                   finding("P01", status="Possible"), finding("A03", status="Likely"))
        for name in ("A01", "A02", "P01"):
            with self.assertRaises(ProjectError):
                self.change("reject", name, reason="no_event")
            self.change("reject", name, reason="incorrect_status")
        self.change("reject", "A03", reason="no_event")
        self.change("finish")
        prediction, = self.videos(self.db.negatives)[0]["examples"][0]["predictions"]
        self.assertEqual(prediction["id"], "A03")

    def test_overlap_resolution_keeps_source_links_across_reason_changes(self):
        self.queue(finding("A01"), finding("P01"))
        self.change("edit", "A01", also="P01", event=event(110, 270))
        manual = self.change("add", event=event())["manual"][0]["id"]
        self.change("resolve", manual, other="A01", keep=manual, reason="duplicate")
        result = self.change("reject", "P01", reason="wrong_timing")
        for name in ("A01", "P01"):
            self.assertEqual(result["decisions"][name],
                             dict(action="reject", keptId=manual, pair=["A01", "P01"], reason="wrong_timing"))
        self.change("finish")
        self.assertEqual(self.videos(self.db.markers)[0]["events"][0]["sourceIds"], [manual])
        self.assertEqual(self.videos(self.db.negatives), [])
        self.assertEqual(self.videos(self.db.corrections), [])
        with self.db.db() as db:
            history = db.execute("SELECT payload FROM review_history ORDER BY revision").fetchall()
        self.assertEqual([json.loads(r["payload"])["change"]["reason"] for r in history[2:4]],
                         ["duplicate", "wrong_timing"])

    def test_corrections_require_a_link_and_keep_exact_original_times(self):
        self.queue(finding("P01", peakMs=150, inferredMs=30), finding("A01", 101, 200), finding("P02", 300, 400),
                   finding("P03", 400, 450), finding("A02", 500, 525, status="Unclear"),
                   finding("A03", 600, 700))
        self.change("edit", "P01", also="A01", event=event(90, 220, "reach"))
        self.change("accept", "P02")
        self.change("edit", "P03", event=event(400, 450))
        self.change("edit", "A02", event=event(500, 525))
        self.change("reject", "A03", reason="wrong_timing")
        self.change("add", event=event(601, 699))
        self.assert_unpublished()
        self.change("finish")
        pair, single = self.videos(self.db.corrections)[0]["examples"]
        self.assertEqual(pair["corrected"], self.videos(self.db.markers)[0]["events"][0])
        self.assertEqual(pair["corrected"]["sourceIds"], ["P01", "A01"])
        self.assertEqual([p["startMs"] for p in pair["predictions"]], [100, 101])
        self.assertEqual(pair["predictions"][0]["peakMs"], 150)
        self.assertEqual(pair["predictions"][0]["inferredMs"], 30)
        self.assertEqual(pair["predictions"][1]["original"], "source-A01")
        for row in pair["predictions"]:
            self.assertEqual(row["changes"], ["type", "timing"])
        self.assertEqual(single["predictions"][0]["changes"], ["status"])
        self.assertEqual(self.videos(self.db.negatives), [])

    def test_new_manual_positive_blocks_finish_until_reclassification(self):
        self.queue(finding("P01"))
        self.change("reject", "P01", reason="no_event")
        state = self.change("add", event=event(299, None))
        self.assertEqual(state["negativeConflicts"], ["P01"])
        with self.assertRaisesRegex(ProjectError, "conflict"):
            self.change("finish")
        self.assert_unpublished()
        self.assertEqual(self.change("reject", "P01", reason="duplicate")["negativeConflicts"], [])
        self.change("finish")
        self.assertEqual(self.videos(self.db.negatives), [])
        self.assertEqual(len(self.videos(self.db.markers)[0]["events"]), 1)

    def test_conflicts_follow_corrected_indicator_and_exact_boundary(self):
        self.queue(finding("P01"), finding("A01", 101, 300))
        result = self.change("resolve", "P01", other="A01", keep="A01", reason="no_event")
        self.assertEqual(result["negativeConflicts"], ["P01"])
        with self.assertRaises(ProjectError):
            self.change("finish")
        for value, expected in [(event(100, 300, "reach"), []), (event(100, 101), ["P01"]),
                                (event(99, 100), []), (event(300, None), [])]:
            self.assertEqual(self.change("edit", "A01", event=value)["negativeConflicts"], expected)
        self.change("finish")
        self.assertTrue(all(self.videos(path) for path in self.outputs))

    def test_only_intersecting_negatives_for_the_same_indicator_share_a_window(self):
        self.queue(finding("A01", 100, 200), finding("P01", 199, 300), finding("P02", 150, None),
                   finding("A02", 300, 310), finding("P03", 110, 290, "reach"),
                   finding("P04", 310, None), finding("A03", 310, None))
        for row in self.frozen["records"]:
            self.change("reject", row["id"], reason="no_event")
        self.change("finish")
        windows = self.videos(self.db.negatives)[0]["examples"]
        self.assertEqual([(x["key"], x["startMs"], x["endMs"], x["durationMs"]) for x in windows],
                         [("smile", 100, 300, 200), ("reach", 110, 290, 180),
                          ("smile", 300, 310, 10), ("smile", 310, None, None)])
        self.assertEqual([r["id"] for r in windows[0]["predictions"]], ["A01", "P02", "P01"])
        self.assertEqual(len(windows[-1]["predictions"]), 2)

    def test_legacy_unclassified_rejection_preserves_approved_positives(self):
        self.queue(finding("P01"), finding("A01", 400, 600))
        with self.db.db(True) as db:
            body = json.loads(db.execute("SELECT body FROM clips").fetchone()[0])
            body.update(done=True, decisions=dict(P01=dict(action="reject"), A01=dict(action="accept")))
            db.execute("UPDATE clips SET body=?", (json.dumps(body),))
        self.db = Store(self.db.root)
        self.db.export()
        self.assertTrue(self.videos(self.db.live)[0]["readyForUse"])
        self.assertEqual(self.videos(self.db.markers)[0]["events"][0]["sourceIds"], ["A01"])
        self.assertEqual(self.videos(self.db.negatives), [])
        self.change("reopen")
        self.change("reject", "P01", reason="no_event")
        self.change("finish")
        self.assertEqual(len(self.videos(self.db.negatives)), 1)

    def test_only_active_completed_primary_review_supplies_examples(self):
        self.queue(finding("P01"), finding("A01", 500, 550))
        for role in ("owner", "supervisor", "clinician"):
            self.change("reject", "P01", role, reason="no_event")
            self.change("edit", "A01", role, event=event(505, 545))
            self.assert_unpublished()
            self.change("finish", role=role)
        self.assertTrue(all(len(self.videos(path)) == 1 for path in self.outputs))
        self.db.withdraw(self.clip)
        self.assert_unpublished()
        self.db.queue(self.frozen, self.media)
        self.assertTrue(all(self.videos(path) for path in self.outputs))
        self.change("reopen")
        self.assert_unpublished()
        self.change("reset", "P01")
        self.change("accept", "P01")
        self.change("finish")
        self.assertEqual(self.videos(self.db.negatives), [])
        self.assertTrue(self.videos(self.db.corrections))

    def test_retry_repairs_partial_snapshot_without_a_second_decision(self):
        self.queue(finding("P01"))
        self.change("reject", "P01", reason="no_event")
        request = dict(requestId=str(uuid.uuid4()), revision=1, change=dict(action="finish"))

        def fail_second(path, data):
            if path == self.db.corrections:
                raise PermissionError("busy")
            atomic(path, data)

        with patch("clinician.records.atomic", side_effect=fail_second), self.assertRaises(PermissionError):
            self.db.save(self.clip, request, "fixture")
        self.assertEqual(len(self.snapshot_ids()), 2)
        self.assertEqual(self.db.save(self.clip, request, "fixture")["revision"], 2)
        self.assertEqual(len(self.snapshot_ids()), 1)
        self.assertEqual(len(self.videos(self.db.negatives)[0]["examples"]), 1)
        with self.db.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM review_history").fetchone()[0], 2)
