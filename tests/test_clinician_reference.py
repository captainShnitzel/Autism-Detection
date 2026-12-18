import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import openpyxl

from clinician_reference import read_workbook


class ClinicianReference(unittest.TestCase):
    def read(self, *rows):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "annotations.xlsx"
            workbook = openpyxl.Workbook()
            for row in rows:
                workbook.active.append(row)
            workbook.save(path)
            workbook.close()
            return read_workbook(path)

    def test_reordered_workbook_preserves_distinct_states(self):
        result = self.read(
            ["ג׳סטה", "הפניית מבט לפנים+משכים", "שם סרטון", "הופעה+משך AU12",
             "סנכרון בין AU12 ו-AU6", "הושטת יד", "הופעה+משך AU6"],
            ["NA", "0–1.225, 2.31-3", "clip", "0.1-1.23, 4.21", None, 4.52, ".3-1.02"],
            [None] * 7,
            [None, "na", "other", None, None, 0, None],
        )
        self.assertEqual(result["clip"], {
            "gaze": [(0, 1.225), (2.31, 3)], "au12": [(0.1, 1.23), (4.21, None)],
            "au6": [(0.3, 1.02)], "synchrony": None, "reach": [(4.52, None)],
            "gesture": [], "smile": None,
        })
        self.assertEqual(result["other"]["reach"], [(0, None)])
        self.assertEqual(result["other"]["gaze"], [])
        self.assertIsNone(result["other"]["gesture"])

    def test_smile_labels_are_independent(self):
        for heading in ("חיוך", "Overall smile"):
            result = self.read(
                ["video", heading, "synchrony", "notes"],
                ["clip", "0.25-1.45\n3-5", ".5-1.04", "free text"],
            )["clip"]
            self.assertEqual(result["smile"], [(0.25, 1.45), (3, 5)])
            self.assertEqual(result["synchrony"], [(0.5, 1.04)])
            self.assertIsNone(result["au12"])
            self.assertIsNone(result["au6"])

    def test_mixed_time_formats_and_social_smile(self):
        rows = self.read(
            ["video", "הופעה+משך חיוך חברתי", "reach", "gaze", "AU12", "AU6", "synchrony"],
            ["side", "8.2-9.15, 58.6–1.01.01, 1.14.27-1.18.02", "1.20.8, 1.25.02, 2:00.45"],
            ["front", "na", None, "1.25-1:04", "2.1-2.2", ".5-2.3", "2.1-2.2"],
        )
        self.assertEqual(rows["side"]["smile"], [(8.2, 9.15), (58.6, 61.01), (74.27, 78.02)])
        self.assertEqual(rows["side"]["reach"], [(80.8, None), (85.02, None), (120.45, None)])
        for field in ("gaze", "au12", "au6", "synchrony", "gesture"):
            self.assertIsNone(rows["side"][field])
        self.assertEqual(rows["front"]["smile"], [])
        self.assertEqual(rows["front"]["gaze"], [(1.25, 64)])
        self.assertIsNone(rows["front"]["reach"])

    def test_clock_typos_and_ambiguous_columns(self):
        for value in ("1.60.04", "0:60", "1.1.5", "2.03.", "1:20.1.3", "1.05.6-64"):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "B2"):
                self.read(["video", "reach"], ["clip", value])
        with self.assertRaisesRegex(ValueError, "Duplicate column"):
            self.read(["video", "overall smile", "social smile"], ["clip", "0-1", "na"])

    def test_bad_annotations_report_the_cell(self):
        for value in ("1-0", "2-2", "-0.5", "0-2, na", "1-2-3", "1-", "=1+2"):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "B2"):
                self.read(["video", "gaze"], ["clip", value])

    def test_reject_ambiguous_rows_and_columns(self):
        for rows in (
            [["video", "gaze"], ["clip", "na"], ["clip", "0-1"]],
            [["video", "gaze"], [None, "0-1"]],
            [["video", "smile", "חיוך"]],
            [["video", "notes"]],
            [["gaze", "reach"]],
        ):
            with self.assertRaises(ValueError):
                self.read(*rows)


if __name__ == "__main__":
    unittest.main()
