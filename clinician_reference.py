"""Read clinician-coded times and normalize them to seconds, independently of model outputs."""

from __future__ import annotations

from contextlib import nullcontext
from decimal import Decimal
from io import BytesIO
from zipfile import ZipFile
import math
import re
from pathlib import Path

import openpyxl
from openpyxl.utils import get_column_letter

Events = list[tuple[float, float | None]] | None

# Match whole headings so AU12 + AU6 never becomes a manual smile annotation.
_HEADINGS = {
    "video": ("שם סרטון", "שם הסרטון", "video", "video name", "filename"),
    "gaze": ("הפניית מבט לפנים+משכים", "מבט לפנים", "gaze", "gaze toward face"),
    "au12": ("הופעה+משך AU12", "AU12"),
    "au6": ("הופעה+משך AU6", "AU6"),
    "synchrony": ("סנכרון בין AU12 ו-AU6", "synchrony", "AU12 AU6 synchrony"),
    "reach": ("הושטת יד", "reach", "reaching"),
    "gesture": ("ג'סטה", "מחווה", "gesture", "gestures"),
    "smile": ("חיוך", "חיוך כולל", "חיוך+משך", "חיוך+משכים", "הופעה+משך חיוך",
              "smile", "smiles", "overall smile", "smile intervals",
              # Whole-smile reference only. This supplies no AU or gaze labels.
              "חיוך חברתי", "הופעה+משך חיוך חברתי", "social smile", "social smile intervals"),
}
_BIDI = str.maketrans("", "", "\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069")
_SECONDS = r"(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)"
# One dot always means decimal seconds. Two dots denote M.SS.fraction.
# A colon makes the minutes explicit even when there is no fractional part.
_TIME = rf"(?:[0-9]+\.[0-5][0-9]\.[0-9]+|[0-9]+:[0-5][0-9](?:\.[0-9]+)?|{_SECONDS})"
_EVENT = re.compile(rf"({_TIME})(?:\s*[-–—−־]\s*({_TIME}))?")


def _seconds(value: str) -> float:
    if ":" in value or value.count(".") == 2:
        minutes, seconds = value.replace(":", ".", 1).split(".", 1)
        return float(60 * Decimal(minutes) + Decimal(seconds))
    return float(value)


def _text(value):
    return "" if value is None else str(value).translate(_BIDI).strip()


def _heading(value):
    return re.sub(r"[\W_]+", "", _text(value).casefold())


_FIELDS = {_heading(label): key for key, labels in _HEADINGS.items() for label in labels}


def _parse(value, location: str) -> Events:
    text = _text(value)
    if not text:
        return None
    if text.casefold() in {"na", "n/a"}:
        return []
    events = []
    for part in re.split(r"[,;]|[\r\n]+", text):
        match = _EVENT.fullmatch(part.strip())
        if not match:
            raise ValueError(f"{location} expects times (seconds, M:SS or M.SS.fraction), "
                             "start-end pairs, na or a blank")
        start = _seconds(match[1])
        end = _seconds(match[2]) if match[2] is not None else None
        if not math.isfinite(start) or (end is not None and (not math.isfinite(end) or end <= start)):
            raise ValueError(f"{location} requires finite times and end after start")
        events.append((start, end))
    return events


def read_workbook(path: str | Path | BytesIO) -> dict[str, dict[str, Events]]:
    """Read the first sheet, keyed by video name, in the original event order.

    Missing columns and blank cells are unscored (None). An explicit 'na' is
    scored absence ([]). A lone timestamp has unknown end time (start, None).
    Each complete interval is (start, end), in seconds. No duration is imputed.
    """
    source = nullcontext(path) if isinstance(path, BytesIO) else Path(path).open("rb")
    with source as stream:
        with ZipFile(stream) as archive:
            if sum(item.file_size for item in archive.infolist()) > 32_000_000:
                raise ValueError("Annotation workbook exceeds 32 MB when expanded")
        workbook = openpyxl.load_workbook(stream, read_only=True)
        try:
            sheet = workbook.worksheets[0]
            if (sheet.max_column or 0) > 256 or (sheet.max_row or 0) > 10000:
                raise ValueError("Please use a compact annotation sheet")
            rows = sheet.values
            columns = {}
            for index, label in enumerate(next(rows, ())):
                field = _FIELDS.get(_heading(label))
                if field is not None:
                    if field in columns:
                        raise ValueError(f"Duplicate column for {field}")
                    columns[field] = index
            if "video" not in columns or len(columns) < 2:
                raise ValueError("Expected a video name and at least one annotation column")
            result = {}
            for number, row in enumerate(rows, 2):
                if not any(_text(row[i]) for i in columns.values()):
                    continue
                name = _text(row[columns["video"]])
                if not name or name in result:
                    raise ValueError(f"Missing or duplicate video name on row {number}")
                result[name] = {key: None for key in _HEADINGS if key != "video"}
                for field, index in columns.items():
                    if field != "video":
                        result[name][field] = _parse(row[index], f"{get_column_letter(index+1)}{number}")
            return result
        finally:
            workbook.close()


if __name__ == "__main__":
    import argparse
    import json

    parser = argparse.ArgumentParser(description="Print one anonymous annotation row as JSON for local scoring.")
    parser.add_argument("workbook", type=Path)
    parser.add_argument("video_name", help="Exact value in the video-name column")
    args = parser.parse_args()
    records = read_workbook(args.workbook)
    if args.video_name not in records:
        parser.error("No matching video name in the workbook.")
    print(json.dumps(records[args.video_name], allow_nan=False))
