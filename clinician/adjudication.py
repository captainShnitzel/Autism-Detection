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
        # Keep the original sources when a correction links A and P. A corrected
        # observation asserts an event even when the original was absent/unclear.
        value = {**row, **decision.get("event", {})}
        value["origins"] = frozenset(i[0] for i in (pair or [row["id"]]))
        value["claim"] = (row["status"] if "event" not in decision and
                          row["status"] in ("Absent", "Unclear") else "event")
        yield value
    for row in body["manual"]:
        yield dict(row, origins=frozenset("H"), claim="event")


OPPOSITE = {"gaze": "away", "away": "gaze"}


def conflict_kind(a, b):
    """Compare intersecting effective observations, without a scoring tolerance."""
    if a["key"] != b["key"]:
        if OPPOSITE.get(a["key"]) == b["key"] and a["claim"] == b["claim"] == "event":
            return "direction"
        return None
    if a["claim"] != b["claim"]:
        return "status"
    if a["origins"] & b["origins"]:
        return "duplicate"
    if (a["startMs"], a["endMs"]) != (b["startMs"], b["endMs"]):
        return "timing"
    return None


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
    rows = sorted(effective(body), key=lambda r: r["startMs"])
    active, positive = defaultdict(dict), defaultdict(dict)
    ends, pairs, kinds = [], [], []
    count = 0
    # Rows with identical boundaries necessarily overlap. Count matching
    # sources in buckets without enumerating every pair in a dense clip.
    exact = defaultdict(lambda: defaultdict(list))
    for row in rows:
        current, key = row["id"], row["key"]
        while ends and ends[0][0] <= row["startMs"]:
            _, expired, old_key = heappop(ends)
            del active[old_key][expired]
            positive[old_key].pop(expired, None)
        groups = exact[key, row["startMs"], row["endMs"], row["claim"]]
        matches = sum(len(ids) for origins, ids in groups.items() if origins.isdisjoint(row["origins"]))
        groups[row["origins"]].append(current)
        candidates = [active[key]]
        if key in OPPOSITE and row["claim"] == "event":
            candidates.append(positive[OPPOSITE[key]])
        added = sum(map(len, candidates)) - matches
        count += added
        if added and len(pairs) < PAIR_WINDOW:
            for bucket in candidates:
                for other in bucket.values():
                    kind = conflict_kind(row, other)
                    if kind:
                        pairs.append([other["id"], current])
                        kinds.append(kind)
                        if len(pairs) == PAIR_WINDOW:
                            break
                if len(pairs) == PAIR_WINDOW:
                    break
        active[key][current] = row
        if row["claim"] == "event":
            positive[key][current] = row
        heappush(ends, (stop(row), current, key))
    agreements = [name for groups in exact.values() for origins, ids in groups.items()
                  if any(origins.isdisjoint(other) for other in groups) for name in ids]
    return dict(pendingIds=pending, overlapCount=count, overlaps=pairs, overlapKinds=kinds,
                agreementIds=agreements, negativeConflicts=negative_conflicts(body, rows))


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
            or keep not in (first, second)):
        raise ProjectError("Choose two markings and a resolution.")
    rows = {r["id"]: r for r in effective(body)}
    a, b = rows.get(first), rows.get(second)
    if not a or not b or max(a["startMs"], b["startMs"]) >= min(stop(a), stop(b)):
        raise ProjectError("The selected markings do not overlap.")
    # Reject stale pair actions from pre-0.3.9 tabs. Historical confirmations
    # stay in the audit data but cannot override an actual contradiction.
    if not conflict_kind(a, b):
        raise ProjectError("These markings do not require resolution.")
    decisions = body["decisions"]
    dropped = second if keep == first else first
    if dropped.startswith("H"):
        if "reason" in change:
            raise ProjectError("This decision does not reject an automated suggestion.")
        # Move the stored annotation without transient comparison fields.
        original = next(r for r in body["manual"] if r["id"] == dropped)
        body["manual"].remove(original)
        body.setdefault("dismissedManual", []).append(original)
        forget_pairs(body, {dropped})
    else:
        linked = decisions.get(dropped, {}).get("pair", [dropped])
        rejected = rejection(body, linked, change.get("reason"), kept=keep)
        for target in linked:
            decisions[target] = rejected
        forget_pairs(body, set(linked))
    if not keep.startswith("H"):
        # Preserve corrected times, categories and all linked source IDs.
        decisions.setdefault(keep, {"action": "accept"})
