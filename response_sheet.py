"""Build the clinician's editable copy in memory. Never write to the video project."""
from io import BytesIO
from math import isfinite
import re

from projects import ProjectError


def response_sheet(project_id, data):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    from openpyxl.worksheet.datavalidation import DataValidation

    language = data.get("language")
    rows = data.get("rows")
    headers = data.get("headers")
    if (language not in ("he", "en") or not isinstance(rows, list) or len(rows) > 20000
            or not isinstance(headers, list) or len(headers) != 18
            or not all(isinstance(v, str) for v in headers)):
        raise ProjectError("Invalid response sheet.")
    hebrew = language == "he"
    clip = "V-" + project_id[:8]
    book = Workbook()
    sheet = book.active
    sheet.title = "בדיקה" if hebrew else "Review"
    missed = book.create_sheet("אירועים חסרים" if hebrew else "Missed events")
    navy, teal, blue = "142130", "075F59", "304C95"
    pale, editable = "F0F5FA", "FFF2CA"
    choices = "מסכימה,לא מסכימה,לא בטוחה" if hebrew else "Agree,Disagree,Unsure"

    def write(ws, r, c, value, bg, fg="162E45", bold=False, size=11):
        if isinstance(value, str):
            value = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", value)
        cell = ws.cell(r, c, value)
        if isinstance(value, str):
            cell.data_type = "s"  # Treat every source note and identifier as literal text.
        cell.fill = PatternFill("solid", fgColor=bg)
        cell.font = Font(name="Arial", size=size, bold=bold, color=fg)
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        if isinstance(value, float):
            cell.number_format = "0.000"

    def section(ws, title, hint, widths, names, inputs, end):
        ws.sheet_view.rightToLeft = hebrew
        ws.sheet_view.showGridLines = False
        ws.sheet_view.zoomScale = 90
        ws.freeze_panes = "C5"
        ws.sheet_properties.pageSetUpPr.fitToPage = True
        ws.page_setup.orientation = "landscape"
        ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = 1, 0
        ws.print_title_rows = "1:4"
        for r, value, bg, fg, size in [(1, title + "   ·   " + clip, navy, "FFFFFF", 16),
                                      (2, hint, pale, navy, 11)]:
            ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=end)
            write(ws, r, 1, value, bg, fg, r == 1, size)
            ws.row_dimensions[r].height = 36
        ws.row_dimensions[3].height = 6
        ws.row_dimensions[4].height = 37
        for i, (width, label) in enumerate(zip(widths, names), 1):
            ws.column_dimensions[get_column_letter(i)].width = width
            write(ws, 4, i, label, teal if i in inputs else navy, "FFFFFF", True)

    title = "בדיקת סימונים בסרטון" if hebrew else "Review the video annotations"
    hint = ("בחרי החלטה לכל מספר. אם רק הזמן שגוי, אשרי את האירוע ותקני את הזמן בשניות. הוסיפי אירועים חסרים בגיליון השני."
            if hebrew else "Choose a decision for each ID. If only the timing is off, agree and enter the corrected seconds. Add missed events on the next tab.")
    order = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 7, 12, 13, 14, 15, 16, 17]
    names = [headers[i] for i in order]
    names[6] = "החלטה" if hebrew else "Decision"
    editable_cols = range(7, 11)
    section(sheet, title, hint, [10, 19, 21, 16, 12, 12, 18, 14, 14, 32, 12, 16, 58, 17, 17, 17, 17],
            names, editable_cols, 10)
    sheet.print_area = "A1:J" + str(4 + len(rows))
    sheet.column_dimensions.group("L", "Q", hidden=True)
    sheet.auto_filter.ref = "A4:Q" + str(4 + len(rows))
    validation = DataValidation(type="list", formula1='"' + choices + '"', allow_blank=True)
    validation.showErrorMessage = True
    validation.error = "בחרי מתוך הרשימה" if hebrew else "Choose a decision from the list."
    if rows:
        sheet.add_data_validation(validation)
        validation.add("G5:G" + str(4 + len(rows)))
    for i, row in enumerate(rows, 5):
        if (not isinstance(row, list) or len(row) != len(headers) or row[0] != clip
                or not isinstance(row[1], str) or not re.fullmatch(r"[AP][0-9]+", row[1])
                or not all(v is None or isinstance(v, str) for v in row)):
            raise ProjectError("Invalid observation on the response sheet.")
        sheet.row_dimensions[i].height = 42
        for j, k in enumerate(order, 1):
            value = row[k]
            if k in (5, 6, 7, 14, 15, 16, 17) and value:
                try:
                    value = float(value)
                    if not isfinite(value):
                        raise ValueError
                except ValueError as exc:
                    raise ProjectError("Invalid observation time.") from exc
            if j in editable_cols:
                write(sheet, i, j, None, editable, blue)
            elif j == 1:
                write(sheet, i, j, value, teal if value.startswith("A") else blue, "FFFFFF", True)
            else:
                write(sheet, i, j, value, pale if i % 2 else "FFFFFF")

    hint = ("הוסיפי שורה לכל אירוע שחסר בסרטון. לרגע בודד השאירי את זמן הסיום ריק."
            if hebrew else "Use one row per missed event. For a single moment, leave the end time blank.")
    section(missed, missed.title, hint, [12, 30, 17, 17, 60],
            [headers[k] for k in (1, 3, 5, 6, 11)], range(2, 6), 5)
    for i in range(5, 35):
        missed.row_dimensions[i].height = 30
        write(missed, i, 1, "M%02d" % (i - 4), pale)
        for j in range(2, 6):
            write(missed, i, j, None, editable, blue)
    output = BytesIO()
    book.save(output)
    return output.getvalue()
