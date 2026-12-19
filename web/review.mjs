// The player and both command-line replays share the same release and defaults.
import {detectGaze, settings} from "./gaze.mjs";
import {lookEvents,profileEndpoints} from "./engagement.mjs";
import {competingTargets,expressionPass} from "./scene-review.mjs";
import {markDisplayGaps} from "./stabilize.mjs";

export const version = "0.2.28";
export const defaults = Object.freeze({
  estimator: "geometry", recover: "all", stabilize: true, sideTurns: true,
  mesh: true, fit: true, confirmReturns: true, fusion: true, assist:true,
});

export function reviewGaze(track, durationMs, reference="camera", changes={}) {
  const options = {...defaults, ...changes};
  const {stabilize, recover, fusion, mesh, fit, estimator, sideTurns, confirmReturns, cameraIntervals} = options;
  // Both signed components feed one angular distance. The old one-axis
  // classifiers are deliberately inaccessible to current review settings.
  const scene=options.assist && reference==="camera" && !cameraIntervals?.length
    ? competingTargets(options.sceneRun,track,durationMs) : null;
  const result = detectGaze(track.gaze, durationMs, reference, track.observations,
    false, recover !== "none", false, fusion, mesh, {
      fit, estimator, sideTurns, confirmReturns, cameraIntervals, competing:scene,
      supportedGapsOnly: recover === "supported", enhancedMotion: true,
      spherical: true, stabilize, radiusMs: 100, fastConfirm: stabilize, hysteresis: stabilize,
    });
  if (stabilize) markDisplayGaps(result.spans,result.frames,settings.maxTransitionGapMs);
  result.lookEvents=lookEvents(result.intervals,result.spans,result.frames);
  if (reference==="camera" && stabilize && !cameraIntervals?.length)
    result.lookEvents=profileEndpoints(result.lookEvents,result.frames,settings.binocularCamera);
  // A side-view target estimate is separate from the fixed camera timeline.
  result.cameraInSideView=reference==="camera" && !cameraIntervals?.length &&
    options.sceneRun?.mode==="visible" && !!options.sceneRun?.autoFocus;
  result.sceneAssisted=scene!==null;
  result.expressionRun=result.sceneAssisted ? options.sceneRun :
    options.assist ? expressionPass(options.sceneRun,track,durationMs) : null;
  result.reviewVersion = version;
  return result;
}

// Keep the geometry voter and the unmodified model trial independent of
// assistance. Only the comparison needs a second geometry evaluation.
export function comparisonInput(result,track,reference,changes) {
  const {durationMs}=result;
  const {frames,spans,intervals}=result.sceneAssisted
    ? reviewGaze(track,durationMs,reference,{...changes,assist:false}) : result;
  return {durationMs,frames,spans,intervals,expressions:result.rawExpressions??result.expressions};
}

// Historical comparison routines still read older schemas. Omit those
// switches and synthetic directions from current review exports.
export function reviewColumns(headings, rows) {
  const obsolete = /^(?:downward_|simulated_down_|socket_down|partial_down_|lid_down$)|^(pitch_tie_active|lid_review_active|prior_lid_evidence|prior_partial_evidence|target_below)$/;
  const use = headings.map((key,i)=>obsolete.test(key) ? -1 : i).filter(i=>i>=0);
  if (use.length === headings.length) return [headings, rows];
  return [use.map(i=>headings[i]), rows.map(row=>use.map(i=>row[i]))];
}
