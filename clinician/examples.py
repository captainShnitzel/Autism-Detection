"""Derived annotation examples. Call only for a completed, active primary review."""
from .adjudication import assertion, confirmed_negative, stop

TIMING_FIELDS = ("peakMs", "gapStartMs", "gapEndMs", "observedStartMs", "observedEndMs",
                 "unobservedMs", "inferredMs")


def original(row):
    # Include source identifiers and the exact window. Do not copy notes or private paths.
    return {k: row[k] for k in ("id", "source", "status", "key", "startMs", "endMs",
                                "durationMs", "original", *TIMING_FIELDS) if k in row}


def negative_examples(body):
    """One time window per continuous overlap of confirmed errors for one indicator."""
    rejected = []
    for row in body["records"]:
        d = body["decisions"].get(row["id"], {})
        if confirmed_negative(row, d):
            rejected.append(row)

    windows = []
    for row in sorted(rejected, key=lambda r: (r["key"], r["startMs"], stop(r))):
        last = windows[-1] if windows else None
        # A point has no artificial duration. Touching but disjoint intervals stay separate.
        if last and last["key"] == row["key"] and row["startMs"] < stop(last):
            if row["endMs"] is not None:
                last["endMs"] = max(stop(last), row["endMs"])
                last["durationMs"] = last["endMs"] - last["startMs"]
        else:
            last = {k: row[k] for k in ("key", "startMs", "endMs", "durationMs")}
            last.update(reason="no_event", predictions=[])
            windows.append(last)
        last["predictions"].append(original(row))
    return sorted(windows, key=lambda r: r["startMs"])


def correction_examples(body, positives):
    """Preserve actual source-to-review links. Never infer one from nearby timestamps."""
    raw = {r["id"]: r for r in body["records"]}
    output = []
    for event in positives:
        edits = [raw[k] for k in event["sourceIds"]
                 if body["decisions"].get(k, {}).get("action") == "edit"]
        if not edits:
            continue
        before = []
        for row in edits:
            changed = []
            if row["key"] != event["key"]:
                changed.append("type")
            if (row["startMs"], row["endMs"]) != (event["startMs"], event["endMs"]):
                changed.append("timing")
            if not assertion(row):
                changed.append("status")
            before.append(dict(original(row), changes=changed))
        if len(before) > 1 or any(r["changes"] for r in before):
            output.append(dict(predictions=before, corrected=event))
    return output
