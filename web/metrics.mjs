export const endReasons = {
  "look-away": "Disengagement",
  "look-away-gap": "Disengagement after tracking gap",
  unobservable: "Gaze became uncertain",
  cutoff: "Clip ended",
};

export function summarize(intervals, startMs, endMs) {
  let gazeMs = 0;
  let longestMs = 0;
  let starts = 0;
  let interruptions = 0;
  for (const interval of intervals) {
    const overlap = Math.min(endMs, interval.endMs) - Math.max(startMs, interval.startMs);
    if (overlap > 0) {
      gazeMs += overlap;
      longestMs = Math.max(longestMs, overlap);
    }
    if (interval.startObserved && interval.startMs >= startMs && interval.startMs < endMs) {
      starts += 1;
    }
    // An end at the right edge belongs to the gaze time preceding it.
    const departure = interval.departureMs ?? interval.endMs;
    if ((interval.endReason === "look-away" || interval.endReason === "look-away-gap")
        && departure > startMs && departure <= endMs) {
      interruptions += 1;
    }
  }
  return {gazeMs, longestMs, starts, interruptions,
    rate: gazeMs > 0 ? interruptions * 60000 / gazeMs : null};
}

export function rollingRate(intervals, durationMs, windowMs) {
  const stepMs = Math.max(1000, Math.ceil(durationMs / 600));
  const points = [];
  for (let end = Math.min(stepMs, durationMs); ; end = Math.min(end + stepMs, durationMs)) {
    const start = Math.max(0, end - windowMs);
    points.push({startMs: start, endMs: end, ...summarize(intervals, start, end)});
    if (end === durationMs) break;
  }
  return points;
}

export function timecode(ms) {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor(total / 1000) % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(total % 1000).padStart(3, "0")}`;
}
