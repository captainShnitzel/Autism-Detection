export const references = {
  camera: {yaw: 0, pitch: 0, label: "Near camera"},
  left: {yaw: -25, pitch: 0, label: "Left of camera"},
  right: {yaw: 25, pitch: 0, label: "Right of camera"},
  above: {yaw: 0, pitch: 25, label: "Above camera"},
  below: {yaw: 0, pitch: -25, label: "Below camera"},
};

const towardAngle = 17;
const awayAngle = 27;
const transitionMs = 200;
const maxFrameHoldMs = 250;

const maxTransitionGapMs = 150;

// Confirm a profile with at least 200 ms of measured evidence on one side.
// A brief dropout between matching profiles can maintain the same turn.
function confirmedProfiles(samples, observations, durationMs, reference) {
  const confirmed = new Set();
  let start = 0;
  let side = 0;
  let through = 0;
  let support = 0;
  let count = 0;

  for (const [i, [time, yaw, pitch]] of samples.entries()) {
    const observation = observations[i];
    const head = observation?.timestamp_ms === time ? observation.head : null;
    if (Number.isFinite(yaw) || Number.isFinite(pitch) || (head && head.source !== "profile_retry")) {
      side = 0;
      continue;
    }
    if (!head) continue;
    const turn = head.yaw_deg;
    if (!Number.isFinite(turn) || Math.abs(turn) < 55 || Math.abs(turn - reference.yaw) < 55) {
      side = 0;
      continue;
    }
    if (side !== Math.sign(turn) || time - through > 100) {
      start = i;
      side = Math.sign(turn);
      support = 0;
      count = 0;
    }
    through = Math.min(samples[i + 1]?.[0] ?? durationMs, time + 100, durationMs);
    support += through - time;
    count++;
    if (count >= 3 && support >= transitionMs) {
      for (let j = start; j <= i; j++) confirmed.add(j);
      start = i + 1;
    }
  }
  return confirmed;
}

export function detectGaze(samples, durationMs, referenceId = "camera", observations = []) {
  const reference = references[referenceId];
  const profiles = confirmedProfiles(samples, observations, durationMs, reference);
  const spans = [];
  let kind = "uncertain";
  let spanStart = 0;
  let observedThrough = 0;
  let pending = null;

  function change(at, nextKind) {
    pending = null;
    if (nextKind === kind) return;
    if (at > spanStart) spans.push({startMs: spanStart, endMs: at, kind});
    spanStart = at;
    kind = nextKind;
  }

  for (let index = 0; index < samples.length; index++) {
    const [time, yaw, pitch] = samples[index];
    if (time >= durationMs) break;
    const nextTime = samples[index + 1]?.[0] ?? durationMs;
    const end = Math.min(nextTime, durationMs, time + maxFrameHoldMs);
    if (end <= time) continue;

    if (time > observedThrough) change(observedThrough, "uncertain");
    observedThrough = end;
    let nextKind = kind;
    const observation = observations[index]?.timestamp_ms === time ? observations[index] : null;
    if (Number.isFinite(yaw) && Number.isFinite(pitch)) {
      const offset = Math.hypot(yaw - reference.yaw, pitch - reference.pitch);
      // Allow a small margin for binocular measurements near the lens.
      const limit = referenceId === "camera" && observation?.eyes?.eyes_used === 2 ? 20 : towardAngle;
      if (offset <= limit) nextKind = "toward";
      if (offset >= awayAngle) nextKind = "away";
    } else {
      const head = observation?.head;
      if (!profiles.has(index) && (head?.source === "profile_retry"
          || !Number.isFinite(head?.yaw_deg)
          || Math.abs(head.yaw_deg - reference.yaw) < 55)) {
        change(time, "uncertain");
        continue;
      }
      nextKind = "away";
    }
    if (nextKind === kind) {
      pending = null;
      continue;
    }
    if (pending?.kind !== nextKind) {
      pending = {kind: nextKind, startMs: time};
    } else if (end - pending.startMs >= transitionMs) {
      // A sustained change is timestamped at the first supporting frame.
      change(pending.startMs, nextKind);
    }
  }
  if (observedThrough < durationMs) change(observedThrough, "uncertain");
  if (spanStart < durationMs) spans.push({startMs: spanStart, endMs: durationMs, kind});

  const intervals = [];
  const events = [];
  let observableMs = 0;
  for (const [index, span] of spans.entries()) {
    if (span.kind !== "uncertain") observableMs += span.endMs - span.startMs;
    if (span.kind !== "toward") continue;

    const next = spans[index + 1];
    const gap = next?.kind === "uncertain" && next.endMs - next.startMs <= maxTransitionGapMs;
    const departure = gap ? spans[index + 2] : next;
    const interval = {startMs: span.startMs, endMs: span.endMs,
      startObserved: spans[index - 1]?.kind === "away", endReason: next ? "unobservable" : "cutoff"};
    if (departure?.kind === "away") {
      const event = {startMs: departure.startMs, endMs: departure.endMs};
      interval.endReason = "look-away";
      if (gap) {
        // Count at first observed away frame. The gap remains unscored.
        event.gapMs = next.endMs - next.startMs;
        interval.departureMs = departure.startMs;
        interval.endReason = "look-away-gap";
      }
      events.push(event);
    }
    intervals.push(interval);
  }
  return {durationMs, spans, intervals, events, observableMs};
}

export function gazeAt(spans, ms) {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle].endMs <= ms) low = middle + 1;
    else high = middle;
  }
  return spans[low] || spans.at(-1);
}
