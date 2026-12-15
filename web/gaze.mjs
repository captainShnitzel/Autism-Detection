import {trackMotion, markDepartures} from "./motion.mjs";
import {markBlinks, trackEngagement} from "./engagement.mjs";
export const references = {
  camera: {yaw: 0, pitch: 0, label: "Near camera"},
  left: {yaw: -25, pitch: 0, label: "Left of camera"},
  right: {yaw: 25, pitch: 0, label: "Right of camera"},
  above: {yaw: 0, pitch: 25, label: "Above camera"},
  below: {yaw: 0, pitch: -25, label: "Below camera"},
};

// Experimental thresholds in degrees and milliseconds. These are engineering
// settings, not confidence probabilities or clinical cutoffs.
export const settings = Object.freeze({
  toward: 17, binocularCamera: 20, away: 27, margin: 1,
  minOpen: 0.14, meshProfile: 45, retryProfile: 55,
  transitionMs: 200, borderlineMs: 300, maxHoldMs: 250,
  openSample: 0.25, minSamples: 30, minShift: 0.035, maxOpenRatio: 0.7,
  maxTransitionGapMs: 150, profileGapMs: 100, medianRadiusMs: 70,
});

function median(values) {
  const sorted = values.sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[sorted.length - 1 - middle]) / 2;
}

// A video-specific geometric baseline from open eyes. No event labels or
// manually selected camera looks enter this calculation.
function openBaseline(frames) {
  const usable = frames.filter(({obs, offset, time, end}) => end > time && offset !== null
    && obs?.eyes?.eyes_used === 2 && Math.abs(obs.head?.yaw_deg) < 30
    && Math.abs(obs.head?.pitch_deg) < 35
    && [obs.right, obs.left].every(eye => eye?.status === "ok"
      && eye.opening >= settings.openSample && Number.isFinite(eye.iris_y)));
  if (usable.length < settings.minSamples || usable.at(-1).time - usable[0].time < 1000) return null;
  const baseline = {};
  for (const side of ["right", "left"]) {
    baseline[side] = {
      y: median(usable.map(frame => frame.obs[side].iris_y)),
      opening: median(usable.map(frame => frame.obs[side].opening)),
    };
  }
  return baseline;
}

function downwardCue(obs, baseline) {
  if (!baseline || obs?.eyes?.eyes_used !== 2 || Math.abs(obs.head?.yaw_deg) >= 30
      || Math.abs(obs.head?.pitch_deg) >= 35) return false;
  return ["right", "left"].every(side => {
    const eye = obs[side];
    const open = baseline[side];
    return eye?.status === "ok" && eye.opening <= open.opening * settings.maxOpenRatio
      && eye.iris_y - open.y >= settings.minShift;
  });
}

function evidence(samples, observations, durationMs, reference, useDownward) {
  const frames = samples.map(([time, yaw, pitch], index) => {
    const measurement = observations[index];
    const obs = measurement?.timestamp_ms === time ? measurement : null;
    const end = Math.min(durationMs, samples[index + 1]?.[0] ?? durationMs, time + settings.maxHoldMs);
    const offset = Number.isFinite(yaw) && Number.isFinite(pitch)
      ? Math.hypot(yaw - reference.yaw, pitch - reference.pitch) : null;
    return {time, end, obs, offset, filtered: offset, raw: "uncertain", kind: "uncertain",
      reason: obs?.reason ?? "no_direction", support: "none", inferred: false};
  });

  const calibration = reference === references.camera ? openBaseline(frames) : null;
  const baseline = useDownward ? calibration : null;
  for (const [i, frame] of frames.entries()) {
    if (frame.offset === null) continue;
    const {time, obs} = frame;
    const before = frames[i - 1];
    const after = frames[i + 1];
    // Centered median suppresses one-frame spikes. Never smooth over a missing fit.
    if (before?.offset != null && after?.offset != null
        && time - before.time <= settings.medianRadiusMs && after.time - time <= settings.medianRadiusMs) {
      frame.filtered = [before.offset, frame.offset, after.offset].sort((a, b) => a - b)[1];
    }
    const both = obs?.eyes?.eyes_used === 2;
    const narrow = obs?.right && obs?.left &&
      ![obs.right, obs.left].some(eye => eye.status === "ok" && eye.opening >= settings.minOpen);
    const toward = both && reference === references.camera ? settings.binocularCamera : settings.toward;
    const midpoint = (toward + settings.away) / 2;
    // Wide, centered eyes can settle a small angular tie. Never infer a
    // camera look from head pose or lid opening alone.
    const openPair = calibration && both && obs.passes === "both" &&
      Math.abs(obs.head?.yaw_deg) <= settings.binocularCamera &&
      ["left", "right"].every(side => obs[side]?.status === "ok"
        && obs[side].opening >= calibration[side].opening * 0.75
        && Math.abs(obs[side].horizontal) <= 0.15);
    if (frame.filtered >= settings.away) {
      frame.raw = "away";
    } else if (frame.filtered > toward && downwardCue(obs, baseline)) {
      // Treat a sustained bilateral shift with lowered lids as a weaker
      // estimate. This can be disabled independently for comparison.
      frame.raw = "away";
      frame.reason = "downward_proxy";
      frame.support = "borderline";
      continue;
    } else if (downwardCue(obs, baseline)) {
      // Conflicting eye elevation and camera direction cannot establish a new look.
      frame.reason = "elevation_conflict";
      continue;
    } else if (narrow) {
      frame.reason = "narrow_eyes";
      continue;
    } else if (frame.filtered <= toward) {
      frame.raw = "toward";
    } else if (openPair && frame.filtered <= midpoint) {
      frame.raw = "toward";
      frame.reason = "open_pair";
      frame.support = "two_eyes";
      continue;
    } else if (both && Math.abs(frame.filtered - midpoint) >= settings.margin) {
      // Sustained, two-eye evidence can resolve the old indefinite dead band.
      frame.raw = frame.filtered < midpoint ? "toward" : "away";
      frame.support = "borderline";
      frame.reason = "binocular_margin";
      continue;
    } else {
      frame.reason = "angle_boundary";
      continue;
    }
    frame.support = both ? "two_eyes" : obs?.eyes ? "one_eye" : "direction";
    frame.reason = "eye_direction";
  }
  // A very short angular tie between matching readings has direction
  // evidence on both sides. Never cross an eye failure or timestamp gap.
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].reason !== "angle_boundary") continue;
    const before = frames[i - 1];
    let j = i;
    while (j < frames.length && frames[j].reason === "angle_boundary") j++;
    const after = frames[j];
    if (after && before.raw !== "uncertain" && before.raw === after.raw
        && after.time - before.time <= settings.maxTransitionGapMs) {
      for (let k = i; k < j; k++) {
        frames[k].raw = before.raw;
        frames[k].support = "borderline";
        frames[k].reason = "angle_consensus";
      }
    }
    i = j - 1;
  }
  confirmProfiles(frames, reference);
  // A disagreement about magnitude can still give a reliable category.
  // Keep the precise gaze vector missing. Require both estimates on the
  // same side, corroborated by head yaw, and normal temporal confirmation.
  for (const f of frames) {
    const o = f.obs;
    if (f.offset !== null || o?.passes !== "conflict" || o.reason !== "pass_conflict" ||
        o.head?.source !== "face_mesh" || f.raw !== "uncertain") continue;
    const turn = o.head.yaw_deg - reference.yaw;
    if (!Number.isFinite(turn) || Math.abs(turn) < settings.away) continue;
    const agree = [o.forward_direction, o.backward_direction].every(v =>
      v?.length === 2 && v.every(Number.isFinite) &&
      (v[0] - reference.yaw) * Math.sign(turn) >= settings.away);
    if (agree) Object.assign(f, {raw:"away", support:"head", reason:"turn_agreement"});
  }
  markBlinks(frames, calibration);
  return {frames, baseline};
}

// Require same-side support over time even if the face fit comes and goes.
// A retry already has agreement across two views, but still needs time support.
function confirmProfiles(frames, reference) {
  let side = 0;
  let through = 0;
  let start = 0;
  let support = 0;
  let count = 0;
  for (const [i, frame] of frames.entries()) {
    const {obs, time, end} = frame;
    const head = obs?.head;
    if (frame.offset !== null || obs?.reason === "subject_rejected") {
      side = 0;
      continue;
    }
    if (!head) continue;
    const turn = head.yaw_deg;
    const limit = head.source === "face_mesh" ? settings.meshProfile : settings.retryProfile;
    if (!Number.isFinite(turn) || Math.abs(turn) < limit || Math.abs(turn - reference.yaw) < limit) {
      side = 0;
      continue;
    }
    frame.reason = "profile_pending";
    if (side !== Math.sign(turn) || time - through > settings.profileGapMs) {
      start = i;
      side = Math.sign(turn);
      support = 0;
      count = 0;
    }
    through = Math.min(end, time + settings.profileGapMs);
    support += through - time;
    count++;
    if (count >= 3 && support >= settings.transitionMs) {
      for (let j = start; j <= i; j++) {
        const item = frames[j];
        item.raw = "away";
        item.inferred = !item.obs?.head;
        item.reason = item.inferred ? "profile_bridge" : "sustained_turn";
        item.support = item.inferred ? "inferred" : "head";
      }
      start = i + 1;
    }
  }
}

export function detectGaze(samples, durationMs, referenceId = "camera", observations = [], useDownward = true, allowRecovery = true) {
  const {frames, baseline} = evidence(samples, observations, durationMs, references[referenceId], useDownward);
  const spans = [];
  let kind = "uncertain";
  let spanStart = 0;
  let observedThrough = 0;
  let pending = null;
  let boundaryStart = null;

  function change(at, nextKind) {
    pending = null;
    boundaryStart = null;
    if (nextKind === kind) return;
    if (at > spanStart) spans.push({startMs: spanStart, endMs: at, kind});
    spanStart = at;
    kind = nextKind;
  }

  for (const frame of frames) {
    const {time, end, raw, reason} = frame;
    if (time >= durationMs) break;
    if (end <= time) continue;
    if (time > observedThrough) change(observedThrough, "uncertain");
    observedThrough = end;
    if (raw === "uncertain") {
      pending = null;
      if (reason === "angle_boundary" && kind !== "uncertain") {
        boundaryStart ??= time;
        if (end - boundaryStart <= settings.maxHoldMs) continue;
        change(boundaryStart, "uncertain");
      } else {
        change(time, "uncertain");
      }
      continue;
    }
    boundaryStart = null;
    if (raw === kind) {
      pending = null;
      continue;
    }
    if (pending?.kind !== raw) pending = {kind: raw, start: time, count: 0, strongMs: 0};
    pending.count++;
    if (frame.support !== "borderline") pending.strongMs += Math.min(100, end - time);
    if (pending.count >= 2 && (pending.strongMs >= settings.transitionMs
        || end - pending.start >= settings.borderlineMs)) {
      change(pending.start, raw);
    }
  }
  if (observedThrough < durationMs) change(observedThrough, "uncertain");
  if (spanStart < durationMs) spans.push({startMs: spanStart, endMs: durationMs, kind});

  let inferredMs = 0;
  const bySpan = new Map();
  for (const frame of frames) {
    const span = gazeAt(spans, frame.time);
    if (!bySpan.has(span)) bySpan.set(span, []);
    bySpan.get(span).push(frame);
    frame.kind = span?.kind ?? "uncertain";
    if (frame.inferred && frame.kind === "away") {
      const ms = Math.max(0, frame.end - frame.time);
      inferredMs += ms;
    }
    frame.decision = frame.kind === frame.raw ? frame.reason
      : frame.kind === "uncertain" ? "too_brief" : "temporal_hold";
  }

  trackMotion(frames, samples);
  const result = trackEngagement(spans, bySpan, settings.maxTransitionGapMs, allowRecovery);
  markDepartures(result.events, frames);
  const observableMs = spans.reduce((ms, s) => ms + (s.kind === "uncertain" ? 0 : s.endMs - s.startMs), 0);
  return {durationMs, spans, ...result, frames, inferredMs, baseline,
    observableMs: observableMs - inferredMs};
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
