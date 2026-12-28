"""Work with the effective markings of one review, independent of the detector."""
from collections import defaultdict
from heapq import heappop, heappush

from projects import ProjectError


# The reviewer handles one pair at a time. Avoid returning millions of pairs for
# unusually dense clips. The finish check always counts the entire recording.
PAIR_WINDOW = 48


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


def issues(body):
    """Count all unresolved intersections in [start,end), including pending rows."""
    pending = [r["id"] for r in body["records"] if r["id"] not in body["decisions"]]
    confirmed = defaultdict(set)
    for a, b in body.get("confirmedPairs", []):
        confirmed[a].add(b)
        confirmed[b].add(a)
    active, ends, pairs = {}, [], []
    count = 0
    for row in sorted(effective(body), key=lambda r: r["startMs"]):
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
    return dict(pendingIds=pending, overlapCount=count, overlaps=pairs)


def blocked(report):
    return bool(report["pendingIds"] or report["overlapCount"])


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
    if keep == "both":
        if a["key"] == b["key"]:
            raise ProjectError("Overlapping markings for the same indicator require one choice or a correction.")
        confirmed.append(pair)
    decisions = body["decisions"]
    for name in pair:
        manual = name.startswith("H")
        if keep in (name, "both"):
            if not manual:
                # Preserve corrected times, categories and all linked source IDs.
                decisions.setdefault(name, {"action": "accept"})
        elif manual:
            body["manual"].remove(rows[name])
            body.setdefault("dismissedManual", []).append(rows[name])
            forget_pairs(body, {name})
        else:
            linked = decisions.get(name, {}).get("pair", [name])
            rejection = {"action": "reject"}
            if len(linked) > 1:
                rejection["pair"] = linked
            for target in linked:
                decisions[target] = rejection
            forget_pairs(body, set(linked))
