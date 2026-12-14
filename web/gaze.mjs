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

export function detectGaze(samples, durationMs, referenceId = "camera", observations = []) {
  const reference = references[referenceId];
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
    if (Number.isFinite(yaw) && Number.isFinite(pitch)) {
      const offset = Math.hypot(yaw - reference.yaw, pitch - reference.pitch);
      if (offset <= towardAngle) nextKind = "toward";
      if (offset >= awayAngle) nextKind = "away";
    } else {
      const observation = observations[index];
      const head = observation?.timestamp_ms === time ? observation.head : null;
      if (!Number.isFinite(head?.yaw_deg)
          || Math.abs(head.yaw_deg - reference.yaw) < 55) {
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
    if (span.kind === "away" && spans[index - 1]?.kind === "toward") {
      events.push({startMs: span.startMs, endMs: span.endMs});
    }
    if (span.kind === "toward") {
      const next = spans[index + 1]?.kind;
      const endReason = next === "away" ? "look-away" : next ? "unobservable" : "cutoff";
      intervals.push({startMs: span.startMs, endMs: span.endMs,
        startObserved: spans[index - 1]?.kind === "away", endReason});
    }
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
