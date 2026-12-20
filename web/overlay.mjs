import {gazeAt} from "./gaze.mjs";
import {gazeSummary} from "./gaze-summary.mjs";
import {totalMs} from "./clinical.mjs";
import {timecode} from "./metrics.mjs";
import {expressionLabels, expressionState, mouthOnlyMs, overallSmiles} from "./smiles.mjs";

// Whole-clip values are independent of the current playhead. A missing
// observation window must stay distinguishable from zero detections.
export function clipSummary(result) {
  const {towardMs, returns, validMs} = gazeSummary(result);
  const {smile, jointMs} = result.expressions;
  const overall=overallSmiles(result.expressions);
  const seconds = ms => ms > 0 && ms < 100 ? "<0.1 s" : (ms / 1000).toFixed(1) + " s";
  const rows=[
    ["clip", "Full clip", timecode(result.durationMs)],
    ["toward", result.cameraInSideView ? "Toward camera" : "Toward target", validMs ? seconds(towardMs) : "—"],
    ["returns", "Gaze returns", validMs ? String(returns) : "—"],
    ["disengagement", "Disengagements", validMs ? String(result.events.length) : "—"],
    ["smiles", "All smiles", overall.validMs ? overall.events.length + " · " + seconds(overall.durationMs) : "—"],
    ["mouth", "Mouth only", jointMs ? seconds(mouthOnlyMs(result.expressions)) : "—"],
    ["smiling", "Combined smiles", jointMs ? smile.length + " · " + seconds(totalMs(smile)) : "—"],
  ];
  const {expressions:e,limbs:a}=result;
  function count(kind,label,events,valid) {
    rows.push([kind,label,valid && events ? String(events.length) : "—"]);
  }
  if (e.smileReview || a) {
    count("candidate","Candidate signals",e.smileReview,e.reviewMs??jointMs);
    count("au12","Mouth pulls",e.au12,e.mouthMs);
    count("au6","Cheek raises",e.au6,e.cheekMs);
    count("reach","Reaches",a?.reach,a?.trackedMs);
    count("directed","Toward caregiver",a?.caregiverReach,a?.caregiverMs);
    count("gesture","Gestures",a?.gesture,a?.gestureMs??a?.trackedMs);
  }
  return rows;
}

// Half-open intervals shared by the player, both timeline lanes and MP4.
// Never carry a previous expression into an unmeasured timestamp.
export function frameAt(frames, ms) {
  let low = 0, high = frames?.length ?? 0;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (frames[mid].time <= ms) low = mid + 1;
    else high = mid;
  }
  const frame = frames?.[low - 1];
  return frame && ms < frame.end ? frame : null;
}

const gazeLabels = {
  toward: "Gaze toward target", away: "Gaze away", uncertain: "Gaze uncertain",
};
export function reviewLabels(result, ms) {
  const span = gazeAt(result.spans, ms);
  const gazeFrame = frameAt(result.frames, ms);
  const gaze = span && span.startMs <= ms && ms < span.endMs && !gazeFrame?.inferred
    ? span.kind : "uncertain";
  const smile = expressionState(frameAt(result.expressions?.frames, ms));
  const text=result.cameraInSideView && gaze!=="uncertain"
    ? (gaze==="toward" ? "Toward camera" : "Away from camera") : gazeLabels[gaze];
  const labels=[{kind:gaze, text}, {kind:smile, text:expressionLabels[smile]}];
  if (result.limbs) {
    const active=events=>events?.some(e=>e.startMs<=ms && ms<e.endMs &&
      !(e.gapStartMs<=ms && ms<e.gapEndMs));
    labels.push(active(result.limbs.caregiverReach)?{kind:"directed",text:"Toward caregiver?"}:
      active(result.limbs.reach)?{kind:"reach",text:"Possible reach"}:
      active(result.limbs.gesture)?{kind:"gesture",text:"Possible gesture"}:
      {kind:"neutral",text:"Arm event · —"});
  }
  return labels;
}
