from io import BytesIO
from unittest import TestCase

from openpyxl import load_workbook

from projects import ProjectError
from response_sheet import response_sheet


class ResponseSheetTests(TestCase):
    def setUp(self):
        self.row = ["V-12345678", "A01", "AI", "Reach", "Visible", "0.000", "", "",
                    "", "", "", "", "example", "=1+1", "", "", "", ""]
        self.data = dict(headers=["field"] * 18, language="he", rows=[self.row])

    def test_sheet_for_every_observation_is_open_for_independent_decisions(self):
        book = load_workbook(BytesIO(response_sheet("12345678", self.data)))
        sheet, missed = book.worksheets
        self.assertTrue(sheet.sheet_view.rightToLeft)
        self.assertEqual(sheet["A5"].value, "A01")
        self.assertEqual(sheet["E5"].value, 0)
        self.assertIsNone(sheet["F5"].value)
        self.assertIsNone(sheet["G5"].value)
        self.assertEqual(sheet["M5"].data_type, "s")
        self.assertEqual(sheet["M5"].value, "=1+1")
        self.assertEqual(missed["A5"].value, "M01")
        self.assertIsNone(missed["B5"].value)
        self.assertIn("לא בטוחה", sheet.data_validations.dataValidation[0].formula1)

    def test_english_and_manual_additions_even_for_no_observations(self):
        sheet, missed = load_workbook(BytesIO(response_sheet(
            "12345678", {**self.data, "language": "en", "rows": []}))).worksheets
        self.assertEqual(sheet.max_row, 4)
        self.assertFalse(sheet.sheet_view.rightToLeft)
        self.assertEqual(missed.title, "Missed events")

    def test_wrong_clip_or_invalid_timing(self):
        with self.assertRaises(ProjectError):
            response_sheet("wrong_id", self.data)
        self.row[5] = "nan"
        with self.assertRaises(ProjectError):
            response_sheet("12345678", self.data)
