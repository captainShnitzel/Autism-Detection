"""Work with the effective markings of one review, independent of the detector."""
from bisect import bisect_left
from collections import defaultdict
from heapq import heappop, heappush

from projects import ProjectError


# The reviewer handles one pair at a time. Avoid returning millions of pairs for
# unusually dense clips. The finish check always counts the entire recording.
PAIR_WINDOW = 48
REJECTION_REASONS = ("no_event", "wrong_timing", "wrong_type", "duplicate",
                     "insufficient_evidence", "incorrect_status")


def assertion(row):
    """Only an actual positive prediction can be a confirmed false positive."""
    return row["status"] in ("Visible", "Likely", "Marked")


def confirmed_negative(row, decision):
    return (decision.get("action") == "reject" and decision.get("reason") == "no_event"
            and assertion(row))


def rejection(body, ids, reason, kept=None):
    if reason not in REJECTION_REASONS:
        raise ProjectError("Select a reason for rejecting the finding.")
    if reason in ("no_event", "incorrect_status"):
        claims = [assertion(r) for r in body["records"] if r["id"] in ids]
        if (reason == "no_event") != all(claims):
            raise ProjectError("The reason does not match the original prediction.")
    result = {"action": "reject", "reason": reason}
    if len(ids) > 1:
        result["pair"] = ids
    if kept:
        result["keptId"] = kept
    return result


def effective(body):
    """A correction replaces its source. A linked correction is one marking."""
    for row in body["records"]:
        decision = body["decisions"].get(row["id"], {})
        pair = decision.get("pair")
        if decision.get("action") == "reject" or (pair and pair[0] != row["id"]):
            continue
        yield {**row, **decision.get("event", {})}
    yield from body["manual"]


def stop(row):
    # Millisecond grid. A point occupies exactly its timestamp.
    return row["endMs"] if row["endMs"] is not None else row["startMs"] + 1


def negative_conflicts(body, rows):
    """Compare explicit absences at original times with effective human positives."""
    decisions = body["decisions"]
    negatives = [r for r in body["records"] if confirmed_negative(r, decisions.get(r["id"], {}))]
    if not negatives:
        return []
    # A prefix maximum also handles nested intervals while the review is a draft.
    index = defaultdict(lambda: ([], []))
    for row in rows:
        action = decisions.get(row["id"], {}).get("action")
        if (row["id"].startswith("H") or action == "edit" or
                (action == "accept" and row["status"] not in ("Absent", "Unclear"))):
            starts, latest = index[row["key"]]
            starts.append(row["startMs"])
            latest.append(max(stop(row), latest[-1] if latest else 0))
    conflicts = []
    for row in negatives:
        starts, latest = index[row["key"]]
        i = bisect_left(starts, stop(row))
        if i and latest[i-1] > row["startMs"]:
            conflicts.append(row["id"])
    return conflicts


def issues(body):
    """Count all unresolved intersections in [start,end), including pending rows."""
    pending = [r["id"] for r in body["records"] if r["id"] not in body["decisions"]]
    confirmed = defaultdict(set)
    for a, b in body.get("confirmedPairs", []):
        confirmed[a].add(b)
        confirmed[b].add(a)
    active, ends, pairs = {}, [], []
    count = 0
    rows = sorted(effective(body), key=lambda r: r["startMs"])
    for row in rows:
        current = row["id"]
        while ends and ends[0][0] <= row["startMs"]:
            _, expired = heappop(ends)
            del active[expired]
        # Distinct indicators can coexist only after this exact pair was confirmed.
        allowed = {k for k in confirmed[current] if k in active and active[k] != row["key"]}
        count += len(active) - len(allowed)
        if len(pairs) < PAIR_WINDOW and len(active) > len(allowed):
            for other in active:
                if other not in allowed:
                    pairs.append([other, current])
                    if len(pairs) == PAIR_WINDOW:
                        break
        active[current] = row["key"]
        heappush(ends, (stop(row), current))
    return dict(pendingIds=pending, overlapCount=count, overlaps=pairs,
                negativeConflicts=negative_conflicts(body, rows))


def blocked(report):
    return bool(report["pendingIds"] or report["overlapCount"] or report["negativeConflicts"])


def forget_pairs(body, ids):
    """An edit/reset/removal never inherits permission for the previous timing."""
    body["confirmedPairs"] = [pair for pair in body.get("confirmedPairs", [])
                              if not ids.intersection(pair)]


def decide_overlap(body, change):
    """Resolve exactly two live candidates in one revision. Never pick a winner by order."""
    first, second, keep = (change.get(k) for k in ("id", "other", "keep"))
    if (not isinstance(first, str) or not isinstance(second, str) or first == second
            or keep not in (first, second, "both")):
        raise ProjectError("Choose two markings and a resolution.")
    rows = {r["id"]: r for r in effective(body)}
    a, b = rows.get(first), rows.get(second)
    if not a or not b or max(a["startMs"], b["startMs"]) >= min(stop(a), stop(b)):
        raise ProjectError("The selected markings do not overlap.")
    pair = sorted((first, second))
    confirmed = body.setdefault("confirmedPairs", [])
    if pair in confirmed:
        raise ProjectError("These markings were already confirmed together.")
    decisions = body["decisions"]
    dropped = second if keep == first else first
    if "reason" in change and (keep == "both" or dropped.startswith("H")):
        raise ProjectError("This decision does not reject an automated suggestion.")
    if keep == "both":
        if a["key"] == b["key"]:
            raise ProjectError("Overlapping markings for the same indicator require one choice or a correction.")
        confirmed.append(pair)
    elif dropped.startswith("H"):
        body["manual"].remove(rows[dropped])
        body.setdefault("dismissedManual", []).append(rows[dropped])
        forget_pairs(body, {dropped})
    else:
        linked = decisions.get(dropped, {}).get("pair", [dropped])
        rejected = rejection(body, linked, change.get("reason"), kept=keep)
        for target in linked:
            decisions[target] = rejected
        forget_pairs(body, set(linked))
    for name in pair:
        if keep in (name, "both") and not name.startswith("H"):
            # Preserve corrected times, categories and all linked source IDs.
            decisions.setdefault(name, {"action": "accept"})
