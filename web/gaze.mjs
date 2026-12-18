import {stabilize} from "./stabilize.mjs";
import {bridgeTurns, pairedAway} from "./turns.mjs";
import {reviewLids} from "./eyelids.mjs";
import {chooseDirection, cameraBias, removeBias, socketDescent} from "./directions.mjs";
import {calibrate, resolve} from "./fusion.mjs";
import {enhanceMotion, trackMotion, labelMotion, markDepartures, motionSettings} from "./motion.mjs";
import {markBlinks, trackEngagement, confirmReturns} from "./engagement.mjs";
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
  firmMs: 130, marginMs: 400, firmEyes: .70, firmHead: .75,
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

// The eyelid-relative gaze vector can disappear when looking down. Use a
// recent open-eye reference in eye-corner coordinates for a category only.
function recoverDownward(frames, baseline) {
  if (!baseline) return;
  const sides = ["right", "left"];
  let open = [], anchor = null, run = [], supported = 0, dipped = false;
  function reset() {
    run = [];
    supported = 0;
    dipped = false;
    anchor = null;
    open = [];
  }
  let previous = null;
  for (const f of frames) {
    const o = f.obs, h = o?.head;
    if (previous != null && (f.time - previous > 100 || f.time <= previous)) reset();
    previous = f.time;
    if (h?.source !== "face_mesh" || !Number.isFinite(h.pitch_deg) || !Number.isFinite(h.yaw_deg)
        || Math.abs(h.pitch_deg) >= 35 || Math.abs(h.yaw_deg) >= 30 ||
        ["head_conflict","conflict"].includes(o.passes) || o.reason === "subject_rejected" ||
        f.reason === "blink" || !sides.every(s => {
          const e = o[s];
          return ["ok","narrow"].includes(e?.status) && e.width_px >= 12 &&
            Number.isFinite(e.opening) && e.opening >= 0.015 &&
            Number.isFinite(e.iris_y) && Math.abs(e.iris_y) < 0.25;
        })) {
      reset();
      continue;
    }
    if (o.eyes?.eyes_used === 2 && sides.every(s => o[s].status === "ok" &&
        o[s].opening >= baseline[s].opening * 0.75)) {
      if (run.length) reset();
      open.push(f);
      while (open.length && f.time - open[0].time > 300) open.shift();
      if (open.length >= 3 && f.end - open[0].time >= 150) {
        anchor = {time:f.time, pitch:median(open.map(x=>x.obs.head.pitch_deg)),
          yaw:median(open.map(x=>x.obs.head.yaw_deg)),
          y:sides.map(s=>median(open.map(x=>x.obs[s].iris_y)))};
      }
      continue;
    }
    open = [];
    if (!anchor) continue;
    if ((!run.length && f.time-anchor.time > 300) || Math.abs(h.yaw_deg-anchor.yaw)>20) {
      reset();
      continue;
    }
    const shifted = sides.every((s,i) => o[s].opening <= baseline[s].opening * 0.7 &&
      o[s].iris_y - anchor.y[i] >= 0.02 && o[s].iris_y - baseline[s].y >= 0.03);
    if (!shifted) {
      if (run.length && f.time - run.at(-1).end > 100) reset();
      continue;
    }
    if (run.length && f.time - run.at(-1).end > 100) {
      reset();
      continue;
    }
    run.push(f);
    supported += Math.min(100, f.end - f.time);
    if (f.time-anchor.time <= 500 && anchor.pitch - h.pitch_deg >= 5) dipped = true;
    if (!dipped || supported < 450 || supported < (f.end-run[0].time)*0.8) continue;
    // Do not fill gaps or claim a measured pitch for a partially hidden iris.
    for (let j = run.length-1; j >= 0; j--) {
      const item = run[j];
      if (item.reason === "downward_sequence") break;
      Object.assign(item,{raw:"away", support:"borderline", reason:"downward_sequence"});
    }
  }
}

// A measured iris ellipse can remain visible even during partial lid closure.
function visiblePair(o, baseline) {
  return (o?.eyes?.eyes_used===2 || o?.candidateUsed) && ["left","right"].every(s=>{
    if (o[s]?.status!=="ok") return false;
    const v=o.fitActive ? o.mesh.lids?.[s]?.visible : undefined;
    return Number.isFinite(v) ? v>=.50 : o[s].opening >= (baseline?.[s].opening ?? .35)*.65;
  });
}

// A stable pair can confirm a weak return within the existing angular
// thresholds. No missing or outward sample can start a return.
function confirmStablePair(frames, samples) {
  let start=0;
  for (const [i,f] of frames.entries()) {
    const o=f.obs;
    if (!o?.fitActive || !o.mesh.gaze || !["left","right"].every(k=>o.mesh.lids?.[k]?.visible>=.35) || o.passes!=="both" ||
        !["toward","uncertain"].includes(f.raw) ||
        (f.raw==="uncertain" && f.reason!=="angle_boundary")) {
      start=i+1;
      continue;
    }
    if (i>start && f.time-frames[i-1].time>motionSettings.maxStepMs) start=i;
    while (start<i && f.end-frames[start].time>settings.borderlineMs) start++;
    const duration=f.end-frames[start].time;
    if (duration<settings.transitionMs || i-start<2) continue;
    const run=frames.slice(start,i+1);
    const supported=run.filter(item=>item.raw==="toward");
    const supportMs=supported.reduce((n,q)=>n+Math.min(100,q.end-q.time),0);
    if (run.filter(item=>visiblePair(item.obs)).length < run.length*.75) continue;
    if (supportMs<settings.transitionMs || supportMs<duration*.70) continue;
    const spread=[1,2].map(k=>{
      const values=samples.slice(start,i+1).map(row=>row[k]);
      return Math.max(...values)-Math.min(...values);
    });
    if (Math.hypot(...spread)>motionSettings.dispersionDeg) continue;
    for (const q of supported) {
      if (q.reason==="binocular_margin") {
        q.support="two_eyes";
        q.reason="visible_fixation";
      }
      q.steadyPair=true;
    }
  }
}

// Mark stable binocular windows separately from the broader toward state.
function focusIntervals(frames, samples, baseline) {
  const spans = [];
  let window = [];
  for (const [i,f] of frames.entries()) {
    const o = f.obs;
    if (f.kind !== "toward" || f.raw !== "toward" || !f.motion.gazeVector ||
        !visiblePair(o,baseline)) {
      window = [];
      continue;
    }
    if (window.length && f.time - frames[window.at(-1)].time > motionSettings.maxStepMs) window = [];
    window.push(i);
    while (window.length > 1 && f.time - frames[window[1]].time >= motionSettings.fixationMs) window.shift();
    const startMs = frames[window[0]].time;
    if (window.length < 3 || f.time-startMs < motionSettings.fixationMs) continue;
    const spread = [1,2].map(k => {
      const values = window.map(idx => samples[idx][k]);
      return Math.max(...values)-Math.min(...values);
    });
    if (Math.hypot(...spread) > motionSettings.dispersionDeg) continue;
    const endMs = Math.min(f.end, f.time + motionSettings.maxStepMs);
    if (spans.length && spans.at(-1).endMs >= startMs) spans.at(-1).endMs = endMs;
    else spans.push({startMs, endMs});
    for (const idx of window) frames[idx].focused = true;
  }
  return spans;
}

// A steady upward pitch can be ambiguous with a near-lens reference.
// Require stable angular evidence and centered irises in both open eyes.
// Leave the measured vector intact and label the classification as an estimate.
function resolvePitchTies(frames, samples, calibration) {
  if (!calibration) return;
  let window = [];
  for (const [i, f] of frames.entries()) {
    const o = f.obs;
    const [, yaw, pitch] = samples[i];
    const clean = o?.passes === "both" && o.eyes?.eyes_used === 2 &&
      o.head?.source === "face_mesh" && Math.abs(o.head.yaw_deg) <= 10 &&
      Math.hypot(o.forward_direction?.[0] - o.backward_direction?.[0],
        o.forward_direction?.[1] - o.backward_direction?.[1]) <= 3 &&
      Math.abs(yaw) <= 8 && pitch > settings.binocularCamera && pitch < settings.away &&
      f.filtered != null && f.filtered < settings.away &&
      ["angle_boundary","open_pair","binocular_margin"].includes(f.reason) &&
      ["left","right"].every(s => {
        const e = o[s];
        return e?.status === "ok" && e.opening >= calibration[s].opening * 0.75 &&
          e.width_px >= 12 && e.lid_error <= 0.025 && e.center_error <= 0.04 &&
          Math.abs(e.horizontal) <= 0.08 && Math.abs(e.vertical) <= 0.05 &&
          Math.abs(e.iris_y-calibration[s].y) < settings.minShift;
      });
    if (!clean || (window.length && (f.time <= frames[i-1].time || f.time-frames[i-1].time > 100))) window = [];
    if (!clean) continue;
    window.push(i);
    while (window.length > 1 && f.end - frames[window[1]].time >= settings.borderlineMs) window.shift();
    if (window.length < 4 || f.end - frames[window[0]].time < settings.borderlineMs) continue;
    const spread = [1,2].map(k => {
      const values = window.map(j => samples[j][k]);
      return Math.max(...values)-Math.min(...values);
    });
    if (Math.hypot(...spread) > 3) continue;
    for (const j of window) Object.assign(frames[j],
      {raw:"toward", reason:"pitch_tie", support:"borderline"});
  }
}

// A gradual bilateral descent can precede narrow lids without a head dip.
// Confirm the later evidence first, then trace back only through a continuous
// decline from a recent open pair. Times are presentation timestamps.
function gradualDescent(frames, baseline) {
  if (!baseline) return;
  const sides = ["left","right"];
  const eligible = f => {
    const o = f.obs;
    return f.reason !== "blink" && o?.head?.source === "face_mesh" &&
      Math.abs(o.head.yaw_deg) < 25 && Math.abs(o.head.pitch_deg) < 35 &&
      !["conflict","head_conflict"].includes(o.passes) && o.reason !== "subject_rejected" &&
      sides.every(s => {
        const e = o[s];
        return ["ok","narrow"].includes(e?.status) && e.width_px >= 12 &&
          e.lid_error <= 0.03 && e.center_error <= 0.05 && e.opening >= 0.035 &&
          Number.isFinite(e.iris_y) && Math.abs(e.iris_y) < 0.20;
      });
  };
  const low = f => sides.every(s => f.obs[s].opening <= baseline[s].opening*0.55 &&
    f.obs[s].iris_y - baseline[s].y >= settings.minShift);
  const contiguous = i => i > 0 && frames[i].time > frames[i-1].time &&
    frames[i].time-frames[i-1].time <= 100;
  for (let i=0; i<frames.length;) {
    if (!eligible(frames[i]) || !low(frames[i])) { i++; continue; }
    const start = i++;
    while (i<frames.length && contiguous(i) && eligible(frames[i]) && low(frames[i])) i++;
    const at = frames[start].time;
    const tail = frames.slice(start,i);
    if (tail.length < 5 || frames[i-1].time-at < 450 ||
        tail.some(f=>Math.abs(f.obs.head.yaw_deg-frames[start].obs.head.yaw_deg)>12) ||
        !sides.every(s=>median(tail.map(f=>f.obs[s].iris_y))-baseline[s].y >= 0.05)) continue;

    let first = start;
    while (contiguous(first) && at-frames[first-1].time <= 900 &&
           eligible(frames[first-1]) && frames[first-1].obs.passes === "both" &&
           Math.abs(frames[first-1].obs.head.yaw_deg-frames[start].obs.head.yaw_deg) <= 12) first--;
    // Require a high-quality open window followed by sustained narrowing.
    for (let j=first+3; j<start && at-frames[j].time >= 200; j++) {
      if (at-frames[j].time > 650) continue;
      const open = frames.slice(first,j).filter(f=>frames[j].time-f.time <= 250);
      if (open.length < 3 || frames[j].time-open[0].time < 150 ||
          !open.every(f=>f.raw === "toward" && f.obs.eyes?.eyes_used === 2)) continue;
      const slope = frames.slice(j,start);
      if (slope.some(f=>f.raw === "away" || f.obs.eyes?.eyes_used !== 2)) continue;
      const fits = sides.every(s=>{
        const aperture = median(open.map(f=>f.obs[s].opening));
        const y = median(open.map(f=>f.obs[s].iris_y));
        return aperture >= baseline[s].opening*0.8 &&
          frames[j].obs[s].opening <= aperture*0.92 && frames[j].obs[s].iris_y-y >= 0.01 &&
          slope.every(f=>f.obs[s].opening < aperture*0.98) &&
          median(slope.map(f=>f.obs[s].opening)) <= aperture*0.85 &&
          median(tail.map(f=>f.obs[s].iris_y))-y >= 0.045;
      });
      if (!fits) continue;
      for (let k=j; k<i; k++) Object.assign(frames[k],
        {raw:"away",support:"borderline",reason:"downward_gradual"});
      break;
    }
  }
}

function angularDistance(yaw,pitch,reference) {
  const r=Math.PI/180;
  const dot=Math.sin(pitch*r)*Math.sin(reference.pitch*r)+
    Math.cos(pitch*r)*Math.cos(reference.pitch*r)*Math.cos((yaw-reference.yaw)*r);
  return Math.acos(Math.max(-1,Math.min(1,dot)))/r;
}

function evidence(samples, observations, durationMs, reference, useDownward, usePitchTie, options, beforeFilter) {
  const frames = samples.map(([time, yaw, pitch], index) => {
    const measurement = observations[index];
    const obs = measurement?.timestamp_ms === time ? measurement : null;
    const end = Math.min(durationMs, samples[index + 1]?.[0] ?? durationMs, time + settings.maxHoldMs);
    const offset = Number.isFinite(yaw) && Number.isFinite(pitch)
      ? (options.spherical ? angularDistance(yaw,pitch,reference) : Math.hypot(yaw - reference.yaw, pitch - reference.pitch)) : null;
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
    const both = obs?.eyes?.eyes_used === 2 || obs?.candidateUsed === true;
    const toward = both && reference === references.camera ? settings.binocularCamera : settings.toward;
    const midpoint = (toward + settings.away) / 2;
    // Centered filters can erase a brief stable plateau between two turns.
    // Preserve a local median at the decision boundary only when adjacent,
    // well-tracked binocular measurements agree within the margin.
    if (options.stabilize && both && obs?.reliability?.eyes >= .80
        && obs.passes==="both" && reference===references.camera &&
        Math.abs(frame.filtered-midpoint)<settings.margin &&
        before?.offset!=null && after?.offset!=null &&
        time-before.time<=settings.medianRadiusMs && after.time-time<=settings.medianRadiusMs) {
      const nearby=beforeFilter.slice(i-1,i+2);
      if (nearby.every(row=>row.length===3) && [before,after].every(f=>
          f.obs?.eyes?.eyes_used===2 && f.obs?.passes==="both" && f.obs?.reliability?.eyes>=settings.firmEyes)) {
        const angles=nearby.map(([,x,y])=>angularDistance(x,y,reference)).sort((a,b)=>a-b);
        if (angles[2]-angles[0]<=settings.margin && Math.abs(angles[1]-frame.filtered)<settings.margin &&
            Math.abs(angles[1]-midpoint)>=settings.margin)
          frame.filtered=angles[1];
      }
    }
    const narrow = obs?.right && obs?.left &&
      ![obs.right, obs.left].some(eye => eye.status === "ok" && eye.opening >= settings.minOpen);
    // Wide, centered eyes can settle a small angular tie. Never infer a
    // camera look from head pose or lid opening alone.
    const openPair = calibration && both && obs.passes === "both" &&
      Math.abs(obs.head?.yaw_deg) <= settings.binocularCamera &&
      ["left", "right"].every(side => obs[side]?.status === "ok"
        && obs[side].opening >= calibration[side].opening * 0.75
        && Math.abs(obs[side].horizontal) <= 0.15);
    if (frame.filtered >= settings.away) {
      frame.raw = "away";
    } else if (baseline && frame.filtered > toward && downwardCue(obs, baseline)) {
      // Treat a sustained bilateral shift with lowered lids as a weaker
      // estimate. This can be disabled independently for comparison.
      frame.raw = "away";
      frame.reason = "downward_proxy";
      frame.support = "borderline";
      continue;
    } else if (baseline && downwardCue(obs, baseline)) {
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
  if (usePitchTie) resolvePitchTies(frames, samples, calibration);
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
  if (baseline) { // Historical comparison arms only.
    recoverDownward(frames, baseline);
    gradualDescent(frames, baseline);
  }
  return {frames, baseline, calibration};
}

// Require same-side support over time even if the face fit comes and goes.
// A retry already has agreement across two views, but still needs time support.
function confirmProfiles(frames, reference) {
  const incomplete = new Set();
  let side = 0;
  let through = 0;
  let start = 0;
  let support = 0;
  let count = 0;
  for (const [i, frame] of frames.entries()) {
    const {obs, time, end} = frame;
    const head = obs?.head;
    if (frame.offset !== null || obs?.reason === "subject_rejected" || obs?.reason === "head_conflict") {
      side = 0;
      continue;
    }
    if (!head) continue;
    const turn = head.yaw_deg;
    const limit = head.source === "face_mesh" ? settings.meshProfile : settings.retryProfile;
    // A moderate crop fit can locate the head without qualifying as an away
    // event. Keep the original minimum for every contributing crop view.
    const crop = head.source === "profile_retry" && obs.tracking?.crop;
    if (crop) {
      const valid = crop.status === "accepted" && Array.isArray(crop.yaws) &&
        crop.yaws.length >= 2 && crop.yaws.every(Number.isFinite);
      if (!valid || crop.yaws.some(y => Math.sign(turn)*y < limit)) {
        // A weaker, same-side fit used to be missing. It can remain inside a
        // short inferred gap, but cannot start, extend or confirm a turn.
        if (valid && side && crop.yaws.every(y => side*y >= settings.meshProfile &&
            side*(y - reference.yaw) >= settings.meshProfile)) incomplete.add(i);
        else side = 0;
        continue;
      }
    }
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
        item.inferred = !item.obs?.head || incomplete.has(j);
        item.reason = item.inferred ? "profile_bridge" : "sustained_turn";
        item.support = item.inferred ? "inferred" : "head";
      }
      start = i + 1;
    }
  }
}

export function detectGaze(samples, durationMs, referenceId = "camera", observations = [], useDownward = false, allowRecovery = true, usePitchTie = true, useFusion = true, useMesh = true, options = {}) {
  // A short 3D interpolation is for the overlay only. Keep it out of every
  // measurement, calibration, motion and event calculation, even with mesh off.
  observations = observations.map(o => {
    if (o?.reason === "subject_rejected" || o?.passes === "head_conflict") {
      return {...o, head:null, meshActive:false, fitActive:false,
        reason:o.reason === "subject_rejected" ? o.reason : "head_conflict",
        directionSource:"tracking_conflict"};
    }
    return o?.head?.source === "temporal_3d" ? {...o, temporalHead:o.head, head:null} : o;
  });
  // A conflicting reverse fit can leave a stale direction in the raw track.
  // Withhold it for every preset and preserve the original for inspection.
  samples = samples.map((row,i) => {
    const o = observations[i];
    return o?.timestamp_ms === row[0] && (o.temporalHead || o.directionSource === "tracking_conflict")
      ? [row[0]] : row;
  });
  // Preserve the original measurements for instant A/B review.
  let meshHeads=0, meshPairs=0, fittedHeads=0;
  let requested = ["adaptive","independent","geometry"].includes(options.estimator) ? options.estimator : "legacy";
  let candidates=0, conflicts=0, recoveredDirections=0;
  if (useMesh) {
    observations = observations.map((o,i)=>{
      const fitActive=Boolean(options.fit!==false && o?.fitted);
      const model=fitActive ? o.fitted : o?.mesh;
      if (!model || !o.head || o.timestamp_ms!==samples[i]?.[0] ||
          !model.head?.every(Number.isFinite) || model.head.length!==2) return o;
      meshHeads++;
      if (fitActive) fittedHeads++;
      return {...o,mesh:model,meshActive:true,fitActive,head:{...o.head,yaw_deg:model.head[0],pitch_deg:model.head[1]}};
    });
    if (!fittedHeads && requested==="geometry") requested="legacy";
    samples = samples.map((row,i)=>{
      const o=observations[i], pair=o?.mesh?.gaze;
      // Keep the model for pose, binocular visibility and descent. Do not
      // rotate the original direction toward either set of fitted eye rays.
      if (requested==="geometry" && options.fit!==false) {
        if (o?.passes==="conflict") return [row[0]];
        if (o?.meshActive && o.timestamp_ms===row[0]) {
          o.directionSource=row.length===3 ? "original" : "missing";
          if (pair?.length===2 && row.length===3) {
            o.modelDelta=Math.hypot(pair[0]-row[1],pair[1]-row[2]);
          }
        }
        return row;
      }
      if (o?.fitActive && requested!=="legacy") {
        const d=chooseDirection(row,o,requested);
        o.directionSource=d.source;
        o.modelDelta=d.delta;
        if (d.source==="model_conflict") conflicts++;
        if (d.weight!=null) {
          candidates++;
          meshPairs++;
          if (row.length!==3) recoveredDirections++;
          o.mesh={...o.mesh,...o.mesh.candidate};
          o.meshWeight=d.weight;
          o.meshAngles=d.row;
          o.candidateUsed=true;
        }
        return d.row;
      }
      if (!o?.meshActive || row.length!==3 || pair?.length!==2 || !pair.every(Number.isFinite)) return row;
      // Keep the 3D solution continuous as disagreement increases. Use half
      // the 12-degree cross-pass limit as a robust residual scale.
      const delta=Math.hypot(pair[0]-row[1],pair[1]-row[2]);
      const uncertainty=o.fitActive ? (o.mesh.sigma ?? 0)/6 : 0;
      const weight=1/(1+(delta/6)**2+(o.mesh.error/.045)**2+uncertainty**2);
      o.meshWeight=weight;
      o.meshAngles=[row[0],...pair.map((x,k)=>row[k+1]+weight*(x-row[k+1]))];
      meshPairs++;
      return o.meshAngles;
    });
  }
  const data = useFusion && referenceId === "camera" ? calibrate(samples, observations, useDownward) : null;
  if (data) samples = data.samples;
  const bias = referenceId==="camera" && fittedHeads ? cameraBias(samples,observations,options.cameraIntervals) : null;
  if (bias?.active) {
    samples=samples.map((row,i)=>removeBias(row,observations[i],bias.offset));
    if (data) data.samples=samples;
  }
  const beforeFilter=samples;
  if (options.stabilize) {
    const smooth=stabilize(samples,observations,options.radiusMs ?? 100);
    samples=smooth.samples;
    observations=smooth.observations;
    if (data) data.samples=samples;
  }
  const {frames, baseline, calibration} = evidence(samples, observations, durationMs, references[referenceId], useDownward, usePitchTie, options, beforeFilter);
  const fusion = data ? resolve(frames, data, useDownward, (settings.binocularCamera + settings.away)/2) : null;
  if (fittedHeads && referenceId==="camera") confirmStablePair(frames,samples);
  const socket = options.socketDown && fittedHeads && baseline ? socketDescent(frames, useFusion, options.partialDown ? baseline : null) : null;
  const lids=options.reviewLids && socket ? reviewLids(frames) : null;
  for (const [i,f] of frames.entries()) {
    if (f.obs?.directionSource==="model_conflict" && f.raw==="uncertain") f.reason="model_conflict";
    if (options.stabilize || options.spherical) {
      f.preFilter=beforeFilter[i];
      if (samples[i].length===3) f.fusedAngles=samples[i];
    } else if (bias?.active && samples[i].length===3) f.fusedAngles=samples[i];
  }
  const turns = options.sideTurns && fittedHeads && referenceId === "camera"
    ? bridgeTurns(frames, samples, settings) : null;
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
    const {time, end} = frame;
    if (time >= durationMs) break;
    if (end <= time) continue;
    if (time > observedThrough) change(observedThrough, "uncertain");
    observedThrough = end;
    // Never split an established look because of a brief raw fluctuation.
    if (lids && frame.restrictedStart && kind!=="toward") {
      frame.priorLidReason=frame.reason;
      Object.assign(frame,{reason:"lid_obscured",raw:"uncertain",support:"none"});
      lids.withheld++;
    }
    if (options.hysteresis && frame.support==="borderline" && frame.reason==="binocular_margin" &&
        frame.raw!==kind && kind!=="uncertain" && frame.filtered>settings.binocularCamera && frame.filtered<settings.away) {
      frame.transitionMargin=true;
    }
    const {raw,reason}=frame;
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
    if (pending?.kind !== raw) pending = {kind: raw, start: time, count: 0, strongMs: 0, inferredMs: 0};
    if (frame.transitionMargin) pending.margin=true;
    if (frame.inferred) {
      pending.inferredMs += end - time;
      pending.firmMs=pending.firmFrames=0;
      continue;
    }
    pending.count++;
    if (frame.support !== "borderline") pending.strongMs += Math.min(100, end - time);
    if (options.fastConfirm && frame.support==="two_eyes" && frame.obs?.reliability?.eyes>=settings.firmEyes &&
        frame.obs?.reliability?.head>=settings.firmHead && frame.obs?.passes==="both" &&
        (raw==="toward" ? frame.filtered<=16 : frame.filtered>=32)) {
      pending.firmMs=(pending.firmMs??0)+Math.min(70,end-time);
      pending.firmFrames=(pending.firmFrames??0)+1;
    } else pending.firmMs=pending.firmFrames=0;
    if (pending.count >= 2 && (pending.strongMs >= settings.transitionMs
        || (pending.firmFrames>=3 && pending.firmMs>=settings.firmMs)
        || end - pending.start - pending.inferredMs >= (pending.margin ? settings.marginMs : settings.borderlineMs))) {
      change(pending.start, raw);
    }
  }
  if (observedThrough < durationMs) change(observedThrough, "uncertain");
  if (spanStart < durationMs) spans.push({startMs: spanStart, endMs: durationMs, kind});

  if (options.competing?.length) {
    const corrected=challengeCamera(spans,options.competing);
    spans.length=0;
    for(const s of corrected) spans.push(s);
  }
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
    frame.decision = span?.sceneCuts?.some(s=>frame.time>=s.startMs && frame.time<s.endMs) ? "scene_target" : frame.kind === frame.raw ? frame.reason
      : frame.kind === "uncertain" ? "too_brief" : "temporal_hold";
  }

  if (lids) {
    for (const f of frames) {
      if (f.lidDown && f.kind!=="away") f.lidDown=false;
      if (f.lidDown) lids.down++;
    }
  }
  trackMotion(frames, samples);
  let focus = focusIntervals(frames, samples, calibration);
  labelMotion(frames,samples);
  const returnCheck=options.confirmReturns ?? (fittedHeads>0);
  const reviewed=returnCheck ? confirmReturns(spans,bySpan,Boolean(socket)) : {spans,bySpan,rejected:[]};
  if (reviewed.rejected.length) {
    focus=focus.filter(s=>gazeAt(reviewed.spans,s.startMs)?.kind==="toward");
    for (const f of frames) if (f.kind!=="toward" && f.focused) f.focused=false;
  }
  // The player can report a simultaneous eye and head reading even when
  // the sequence was too short to establish a departure on the timeline.
  if (referenceId === "camera") for (const [i,f] of frames.entries()) {
    if (f.kind === "uncertain" && f.decision === "too_brief" && f.raw === "away" &&
        f.reason === "eye_direction" && f.obs?.passes === "both" && f.motion.gazeVector) {
      const yaw = samples[i][1];
      const side = Math.sign(yaw);
      f.awayReading = Math.abs(yaw) >= settings.away && side*f.obs.head?.yaw_deg >= settings.away &&
        pairedAway(f.obs, side, settings.away);
    }
  }
  const gapPolicy = !allowRecovery ? "none" : options.supportedGapsOnly ? "supported" : "all";
  const result = trackEngagement(reviewed.spans, reviewed.bySpan, settings.maxTransitionGapMs,
    allowRecovery, gapPolicy==="supported");
  markDepartures(result.events, frames);
  if (options.enhancedMotion) enhanceMotion(frames);
  const observableMs = reviewed.spans.reduce((ms, s) => ms + (s.kind === "uncertain" ? 0 : s.endMs - s.startMs), 0);
  return {durationMs, stabilized:Boolean(options.stabilize), gapPolicy, meshHeads, meshPairs, fittedHeads, returnCheck, rejected:reviewed.rejected,
    estimator:fittedHeads ? requested : "legacy", candidatesUsed:candidates, conflicts, recoveredDirections,
    cameraBias:bias, socket, lids, turns, enhancedMotion:Boolean(options.enhancedMotion),
    fusion, pitchTieActive: Boolean(calibration && usePitchTie), spans:reviewed.spans, focus, ...result, frames, inferredMs, baseline,
    observableMs: observableMs - inferredMs};
}

// Rebuild continuous spans before return confirmation, timing and export.
export function challengeCamera(spans,cuts) {
  const out=[];
  function add(startMs,endMs,kind,cut=false) {
    if (startMs>=endMs) return;
    let last=out.at(-1);
    if (last?.kind===kind && last.endMs===startMs) last.endMs=endMs;
    else { last={startMs,endMs,kind}; out.push(last); }
    if (cut) (last.sceneCuts??=[]).push({startMs,endMs});
  }
  let i=0;
  for (const {startMs,endMs,kind} of spans) {
    let at=startMs;
    if (kind==="toward") {
      while (i<cuts.length && cuts[i].endMs<=at) i++;
      for (let j=i;j<cuts.length && cuts[j].startMs<endMs;j++) {
        const cut=cuts[j];
        add(at,Math.min(endMs,cut.startMs),kind);
        add(Math.max(at,cut.startMs),Math.min(endMs,cut.endMs),"away",true);
        at=Math.max(at,cut.endMs);
      }
    }
    add(at,endMs,kind);
  }
  return out;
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
